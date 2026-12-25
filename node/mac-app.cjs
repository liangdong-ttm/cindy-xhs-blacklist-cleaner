'use strict';

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const SWIFT_SRC = path.join(__dirname, 'mac-app.swift');

const DEFAULT_DEACTIVATED_NAMES = [
  '用户已注销',
  '该账号已注销',
  '账号已注销',
  '该用户已注销',
  '用户不存在',
  'Account deactivated',
];

const RISK_PATTERNS = [
  /滑块验证/,
  /拖动滑块/,
  /安全验证/,
  /人机验证/,
  /请完成验证/,
  /操作过于频繁/,
  /操作频繁/,
  /请稍后再试/,
  /账号存在异常/,
  /账号异常/,
  /captcha/i,
];

const RED_ID_PREFIX_RE = /小红书号\s*[：:]\s*(.*)$/i;
const RED_ID_NULL_VALUE_RE = /^([(（]\s*null\s*[)）]|null|none|undefined|无|空|-+)$/i;
const RED_ID_NULL_ANY_RE = /[(（]\s*null\s*[)）]/i;

let compiledBinPath = null;
let compilePromise = null;

function runExec(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(err.message || `Command failed: ${cmd}`);
        e.stderr = stderr;
        e.stdout = stdout;
        reject(e);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function ensureMacAppBinary() {
  if (process.platform !== 'darwin') {
    const err = new Error('Mac 版小红书模式仅支持 macOS（Apple Silicon Mac 上安装的 App Store 小红书）。');
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  if (compiledBinPath && fs.existsSync(compiledBinPath)) {
    return compiledBinPath;
  }
  if (compilePromise) return compilePromise;

  compilePromise = (async () => {
    const src = fs.readFileSync(SWIFT_SRC, 'utf8');
    const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 12);
    const cacheDir = path.join(os.tmpdir(), 'cindy-xhs-mac-app-bin');
    fs.mkdirSync(cacheDir, { recursive: true });
    const binPath = path.join(cacheDir, `xhs-mac-app-${hash}`);
    if (fs.existsSync(binPath)) {
      compiledBinPath = binPath;
      return binPath;
    }
    try {
      await runExec('swiftc', ['-O', SWIFT_SRC, '-o', binPath], 45000);
      compiledBinPath = binPath;
      return binPath;
    } catch {
      compiledBinPath = null;
      return null;
    } finally {
      compilePromise = null;
    }
  })();

  return compilePromise;
}

function nodeText(n) {
  return String(n?.desc || n?.title || n?.text || n?.value || '').trim();
}

function isDeactivatedName(text, extraNames = []) {
  const s = String(text || '').trim();
  if (!s) return false;
  const all = [...DEFAULT_DEACTIVATED_NAMES, ...(extraNames || [])];
  return all.some((k) => s === k || s.includes(k));
}

function stableRowKey(displayName, dupIdx) {
  const norm = String(displayName || '').trim().toLowerCase();
  return crypto.createHash('sha1').update(`mac:${norm}#${dupIdx}`).digest('hex').slice(0, 12);
}

function detectMacRisk(nodes) {
  for (const n of nodes || []) {
    const t = nodeText(n);
    for (const re of RISK_PATTERNS) {
      if (re.test(t)) return { triggered: true, matchedText: t };
    }
  }
  return { triggered: false, matchedText: null };
}

function findBackButton(nodes) {
  const all = nodes || [];
  const btn = all.find(
    (n) =>
      n.role === 'AXButton' &&
      n.relCy <= 0.22 &&
      n.relCx <= 0.20 &&
      (/^(返回|navi back|back)$/i.test(nodeText(n)) || /back|返回/i.test(nodeText(n)))
  );
  if (!btn) return null;
  return {
    label: nodeText(btn) || '返回',
    absTap: { x: btn.absCx, y: btn.absCy },
    relTap: { x: btn.relCx, y: btn.relCy },
  };
}

/**
 * Parse Mac Xiaohongshu Blacklist page from AX nodes (100% window-size independent!).
 */
function parseMacBlacklistRows(nodes, options = {}) {
  const extraNames = options.deactivatedNames || [];
  const all = nodes || [];

  const header = all.find(
    (n) =>
      (n.role === 'AXHeading' || n.role === 'AXStaticText') &&
      n.relCy >= 0.02 &&
      n.relCy <= 0.18 &&
      /^(黑名单|黑名单管理|已拉黑|Blacklist)$/i.test(nodeText(n))
  );
  const isEmptyList = all.some((n) => /(暂无黑名单|还没有拉黑|黑名单为空|No blocked)/i.test(nodeText(n)));
  if (!header) {
    return { isBlacklistPage: false, hasBlacklistHeader: false, isEmptyList, rows: [] };
  }

  const headerBottom = Math.max(0.08, Number(header.relBottom || 0.10));
  const candidates = all
    .filter((n) => {
      if (n.role !== 'AXStaticText' && n.role !== 'AXButton' && n.role !== 'AXGenericElement') return false;
      const t = nodeText(n);
      if (!t) return false;
      if (/^(小红书|黑名单|黑名单管理|navi back|返回|暂无黑名单|还没有拉黑)$/i.test(t)) return false;
      if (n.relTop <= headerBottom + 0.005 || n.relCy >= 0.985) return false;
      // Ignore macOS traffic-light titlebar text
      if (n.relTop < 0.045) return false;
      return true;
    })
    .sort((a, b) => a.relCy - b.relCy);

  // Deduplicate overlapping nodes on the exact same row Y
  const deduped = [];
  for (const c of candidates) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.relCy - c.relCy) < 0.025) {
      // Keep the longer/text node
      if (nodeText(c).length > nodeText(prev).length) {
        deduped[deduped.length - 1] = c;
      }
      continue;
    }
    deduped.push(c);
  }

  const nameCounts = new Map();
  const rows = deduped.map((n, idx) => {
    const displayName = nodeText(n);
    const dup = nameCounts.get(displayName) || 0;
    nameCounts.set(displayName, dup + 1);
    const rowKey = stableRowKey(displayName, dup);
    const padY = 0.032;
    return {
      index: idx,
      rowKey,
      displayName,
      listLooksDeactivated: isDeactivatedName(displayName, extraNames),
      absTap: { x: n.absCx, y: n.absCy },
      relTap: { x: n.relCx, y: n.relCy },
      cropRel: [
        0.0,
        Math.max(0.06, n.relCy - padY),
        1.0,
        Math.min(0.99, n.relCy + padY),
      ],
    };
  });

  return {
    isBlacklistPage: true,
    hasBlacklistHeader: true,
    isEmptyList: isEmptyList || rows.length === 0,
    backButton: findBackButton(all),
    rows,
  };
}

/**
 * Parse Mac Xiaohongshu Profile Detail page from AX nodes.
 */
function parseMacProfileDetail(nodes, options = {}) {
  const extraNames = options.deactivatedNames || [];
  const strictDualSignal = options.strictDualSignal !== false;
  const all = nodes || [];

  if (parseMacBlacklistRows(all, options).hasBlacklistHeader) {
    return { pageType: 'blacklist_list', verdict: 'STILL_ON_LIST', signals: {} };
  }

  const topNodes = all.filter((n) => n.relCy >= 0.05 && n.relCy <= 0.58);
  let nameDeactivated = false;
  let matchedNameText = null;
  for (const n of topNodes) {
    const t = nodeText(n);
    if (isDeactivatedName(t, extraNames)) {
      nameDeactivated = true;
      matchedNameText = t;
      break;
    }
  }

  let redIdFound = false;
  let redIdNull = false;
  let redIdValue = null;
  let redIdRawText = null;

  for (const n of topNodes) {
    const t = nodeText(n);
    const m = t.match(RED_ID_PREFIX_RE);
    if (m) {
      redIdFound = true;
      redIdRawText = t;
      const val = String(m[1] || '').trim().replace(/[\s口◎回□▢▫○◯]+$/g, '').trim();
      redIdValue = val || null;
      if (val && (RED_ID_NULL_VALUE_RE.test(val) || RED_ID_NULL_ANY_RE.test(val))) {
        redIdNull = true;
      }
      break;
    }
  }
  if (!redIdFound) {
    const nullNode = topNodes.find((n) => RED_ID_NULL_ANY_RE.test(nodeText(n)));
    if (nullNode) {
      redIdFound = true;
      redIdNull = true;
      redIdValue = '(null)';
      redIdRawText = nodeText(nullNode);
    }
  }

  const hasRealRedId = Boolean(redIdFound && !redIdNull && redIdValue && /[0-9a-zA-Z]{4,}/.test(redIdValue));

  const msgNode = all.find(
    (n) => (n.role === 'AXButton' || n.role === 'AXStaticText') && /^(私信|发私信|发消息|Message)$/i.test(nodeText(n))
  );
  const messageButton = msgNode
    ? { label: nodeText(msgNode), absTap: { x: msgNode.absCx, y: msgNode.absCy }, relTap: { x: msgNode.relCx, y: msgNode.relCy } }
    : null;

  const directNode = all.find(
    (n) => (n.role === 'AXButton' || n.role === 'AXStaticText') && /^(解除拉黑|取消拉黑|移出黑名单|Unblock)$/i.test(nodeText(n))
  );
  const directUnblockButton = directNode
    ? { label: nodeText(directNode), absTap: { x: directNode.absCx, y: directNode.absCy }, relTap: { x: directNode.relCx, y: directNode.relCy } }
    : null;

  const isStillBlocked =
    Boolean(directUnblockButton) ||
    all.some((n) => /你已经拉黑对方|已拉黑对方/.test(nodeText(n)));

  const hasProfileCues =
    redIdFound ||
    nameDeactivated ||
    Boolean(messageButton) ||
    Boolean(directUnblockButton) ||
    all.some((n) => /(关注|粉丝|获赞与收藏|TA还没有发布笔记|IP属地)/.test(nodeText(n)));

  if (!hasProfileCues) {
    return { pageType: 'loading', verdict: 'LOADING', signals: {} };
  }

  let verdict = 'ACTIVE';
  let reason = 'normal_profile';
  if (nameDeactivated && redIdNull) {
    verdict = 'CONFIRMED_DEACTIVATED';
    reason = 'dual_signal_deactivated_name_and_null_red_id';
  } else if (nameDeactivated && hasRealRedId) {
    verdict = 'ACTIVE';
    reason = 'spoofed_name_blocked_by_real_red_id';
  } else if (nameDeactivated && !redIdFound) {
    verdict = strictDualSignal ? 'SUSPECTED_REVIEW' : 'CONFIRMED_DEACTIVATED';
    reason = strictDualSignal ? 'name_only_missing_red_id_signal' : 'deactivated_name_only';
  } else if (!nameDeactivated && redIdNull) {
    verdict = 'SUSPECTED_REVIEW';
    reason = 'null_red_id_without_deactivated_name';
  }

  const bottomBtn = msgNode || directNode;
  const headerCropRel = [0.0, 0.04, 1.0, bottomBtn ? Math.min(0.55, Number(bottomBtn.relBottom || 0.36) + 0.06) : 0.42];

  return {
    pageType: 'profile_detail',
    verdict,
    reason,
    signals: { nameDeactivated, matchedNameText, redIdFound, redIdNull, redIdValue, redIdRawText, hasRealRedId },
    messageButton,
    directUnblockButton,
    isStillBlocked,
    backButton: findBackButton(all),
    headerCropRel,
  };
}

function parseMacConfirmDialog(nodes) {
  const all = nodes || [];
  const cancelNode = all.find((n) => n.relCy >= 0.35 && /^(取消|Cancel)$/i.test(nodeText(n)));
  if (!cancelNode) return { isDialog: false, confirmButton: null, cancelButton: null };
  const confirmRe = /^(确定|确认|取消拉黑|解除拉黑|移除|确认解除|Confirm|Unblock)$/i;
  const sameRow = all.find(
    (n) => n !== cancelNode && Math.abs(n.relCy - cancelNode.relCy) <= 0.06 && confirmRe.test(nodeText(n))
  );
  const nearSheet = all.find(
    (n) =>
      n !== cancelNode &&
      n.relCy >= cancelNode.relCy - 0.14 &&
      n.relCy <= cancelNode.relCy + 0.06 &&
      confirmRe.test(nodeText(n))
  );
  const confirmNode = sameRow || nearSheet || null;
  if (!confirmNode) {
    return {
      isDialog: false,
      confirmButton: null,
      cancelButton: { label: nodeText(cancelNode), absTap: { x: cancelNode.absCx, y: cancelNode.absCy }, relTap: { x: cancelNode.relCx, y: cancelNode.relCy } },
    };
  }
  return {
    isDialog: true,
    confirmButton: { label: nodeText(confirmNode), absTap: { x: confirmNode.absCx, y: confirmNode.absCy }, relTap: { x: confirmNode.relCx, y: confirmNode.relCy } },
    cancelButton: { label: nodeText(cancelNode), absTap: { x: cancelNode.absCx, y: cancelNode.absCy }, relTap: { x: cancelNode.relCx, y: cancelNode.relCy } },
  };
}

function parseMacChatPage(nodes) {
  const all = nodes || [];
  const hasChatCue = all.some((n) => /(请友善发言|只能发送1条消息|打个招呼|发消息)/.test(nodeText(n)));
  const moreNode = all.find(
    (n) =>
      n.role === 'AXButton' &&
      (
        /icon message more|更多|聊天设置|chat.?more/i.test(nodeText(n)) ||
        (n.relCx >= 0.85 && n.relCy >= 0.04 && n.relCy <= 0.18)
      )
  );
  return {
    isChatPage: Boolean(hasChatCue || (moreNode && /icon message more/i.test(nodeText(moreNode)))),
    moreButton: moreNode
      ? { label: nodeText(moreNode) || '...', absTap: { x: moreNode.absCx, y: moreNode.absCy }, relTap: { x: moreNode.relCx, y: moreNode.relCy } }
      : null,
    backButton: findBackButton(all),
  };
}

function parseMacChatSettings(nodes) {
  const all = nodes || [];
  const switchNode = all.find(
    (n) =>
      (n.role === 'AXCheckBox' || n.role === 'AXSwitch') &&
      /加入黑名单|黑名单|Blacklist/i.test(nodeText(n))
  );
  const blacklistLabel = all.find((n) => /^(加入黑名单|移出黑名单|Add to Blacklist)$/i.test(nodeText(n)));
  const hasClearOrReport = all.some((n) => /^(清空聊天记录|举报)$/.test(nodeText(n)));
  const unblockedToastVisible = all.some((n) => /已解除拉黑|已移出黑名单|已取消拉黑/.test(nodeText(n)));

  if (!switchNode && (!blacklistLabel || !hasClearOrReport)) {
    return { isChatSettingsPage: false, unblockedToastVisible };
  }

  const switchChecked = switchNode
    ? (String(switchNode.value) === '1' || String(switchNode.value).toLowerCase() === 'true')
    : null;

  return {
    isChatSettingsPage: true,
    unblockedToastVisible,
    switchChecked,
    switchButton: switchNode
      ? {
          label: nodeText(switchNode) || '加入黑名单',
          absTap: { x: switchNode.absCx, y: switchNode.absCy },
          relTap: { x: switchNode.relCx, y: switchNode.relCy },
        }
      : {
          label: '加入黑名单',
          absTap: null,
          relTap: { x: 0.94, y: blacklistLabel.relCy },
        },
    backButton: findBackButton(all),
  };
}

/**
 * Self-healing page classifier for Mac Xiaohongshu:
 * Routes from any page (首页 / 我 / 侧边栏 / 设置 / 隐私设置 / 详情 / 私信) back to「黑名单」.
 */
function detectMacXiaohongshuPage(nodes, options = {}) {
  const all = nodes || [];
  const risk = detectMacRisk(all);
  if (risk.triggered) return { page: 'risk_control', risk };

  const listInfo = parseMacBlacklistRows(all, options);
  if (listInfo.isBlacklistPage) {
    return { page: 'blacklist_list', listInfo };
  }

  const findNode = (re, minY = 0, maxY = 1) =>
    all.find((n) => n.relCy >= minY && n.relCy <= maxY && re.test(nodeText(n)));

  // 1. Privacy settings ("隐私设置" header or "黑名单" row)
  const privacyHeader = findNode(/^(隐私设置|隐私|Privacy)$/i, 0.02, 0.18);
  const blacklistRow = findNode(/^(黑名单|黑名单管理|已拉黑用户|Blacklist)$/i, 0.14, 0.96);
  if (privacyHeader || blacklistRow) {
    if (blacklistRow) {
      return {
        page: 'privacy_settings',
        action: 'click',
        label: '点击「隐私设置 → 黑名单」',
        absTap: { x: blacklistRow.absCx, y: blacklistRow.absCy },
        relTap: { x: blacklistRow.relCx, y: blacklistRow.relCy },
      };
    }
    return { page: 'privacy_settings_need_scroll', action: 'scroll_down', label: '隐私设置页向下滚动查找「黑名单」' };
  }

  // 2. Settings page ("设置" header or "隐私设置" row)
  const settingsHeader = findNode(/^(设置|Settings)$/i, 0.02, 0.18);
  const privacyRow = findNode(/^(隐私设置|隐私|Privacy)$/i, 0.14, 0.96);
  if (settingsHeader || privacyRow) {
    if (privacyRow) {
      return {
        page: 'settings_page',
        action: 'click',
        label: '点击「设置 → 隐私设置」',
        absTap: { x: privacyRow.absCx, y: privacyRow.absCy },
        relTap: { x: privacyRow.relCx, y: privacyRow.relCy },
      };
    }
    return { page: 'settings_page_need_scroll', action: 'scroll_down', label: '设置页向下滚动查找「隐私设置」' };
  }

  // 3. Sidebar drawer with "设置"
  const sidebarSettings = findNode(/^(设置|Settings)$/i, 0.65, 0.98);
  const hasSidebarCues = all.some((n) => /(创作者中心|我的草稿|社区公约|帮助与客服|浏览记录|订单|钱包)/.test(nodeText(n)));
  if (sidebarSettings && hasSidebarCues) {
    return {
      page: 'me_sidebar',
      action: 'click',
      label: '点击侧边栏「设置」',
      absTap: { x: sidebarSettings.absCx, y: sidebarSettings.absCy },
      relTap: { x: sidebarSettings.relCx, y: sidebarSettings.relCy },
    };
  }

  // 4. Stray confirm dialog
  const dlg = parseMacConfirmDialog(all);
  if (dlg.isDialog && dlg.cancelButton) {
    return {
      page: 'confirm_dialog',
      action: 'click',
      label: '关闭弹窗（点击「取消」）',
      absTap: dlg.cancelButton.absTap,
      relTap: dlg.cancelButton.relTap,
    };
  }

  // 5. Chat settings / Chat page
  const chatSettings = parseMacChatSettings(all);
  if (chatSettings.isChatSettingsPage) {
    return { page: 'chat_settings', action: 'back', label: '从「聊天设置」返回', backButton: chatSettings.backButton };
  }
  const chatPage = parseMacChatPage(all);
  if (chatPage.isChatPage) {
    return { page: 'chat_page', action: 'back', label: '从「私信页」返回', backButton: chatPage.backButton };
  }

  // 6. Own "我" page (has 编辑资料 or 设置 button) vs main tab bar
  const editProfile = findNode(/^编辑资料$/, 0.15, 0.70);
  const meSettingsIcon = findNode(/^(设置|更多设置|菜单|sidebar|drawer)$/i, 0.04, 0.22);
  if (editProfile) {
    if (meSettingsIcon) {
      return {
        page: 'me_tab',
        action: 'click',
        label: '在「我」主页打开菜单/设置',
        absTap: { x: meSettingsIcon.absCx, y: meSettingsIcon.absCy },
        relTap: { x: meSettingsIcon.relCx, y: meSettingsIcon.relCy },
      };
    }
    return {
      page: 'me_tab',
      action: 'click_rel',
      label: '在「我」主页点击左上角菜单「☰」',
      relTap: { x: 0.04, y: 0.08 },
    };
  }

  const meTab = findNode(/^(我|Me)$/i, 0.75, 0.99);
  const homeTab = findNode(/^(首页|发现|Home)$/i, 0.04, 0.99);
  if (meTab && homeTab) {
    return {
      page: 'main_tab_other',
      action: 'click',
      label: '点击导航栏「我」',
      absTap: { x: meTab.absCx, y: meTab.absCy },
      relTap: { x: meTab.relCx, y: meTab.relCy },
    };
  }

  // 7. Other user's profile
  const prof = parseMacProfileDetail(all, options);
  if (prof.pageType === 'profile_detail') {
    return { page: 'profile_detail', action: 'back', label: '从「用户详情页」返回黑名单', backButton: prof.backButton };
  }

  return {
    page: 'unknown_subpage',
    action: 'back',
    label: '未知子页，点击返回按钮',
    backButton: findBackButton(all),
  };
}

function createMacAppClient() {
  let daemonProc = null;
  let daemonRl = null;
  let nextReqId = 1;
  const pending = new Map();
  let queue = Promise.resolve();

  function failAllPending(reason) {
    for (const [, p] of pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
  }

  async function ensureDaemon() {
    if (daemonProc && !daemonProc.killed && daemonProc.exitCode === null) {
      return daemonProc;
    }
    const bin = await ensureMacAppBinary();
    const cmd = bin || 'swift';
    const args = bin ? ['daemon'] : [SWIFT_SRC, 'daemon'];
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    daemonProc = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    daemonRl = readline.createInterface({ input: proc.stdout });
    daemonRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try { msg = JSON.parse(trimmed); } catch { return; }
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      entry.resolve(msg);
    });

    proc.on('exit', (code) => {
      if (daemonProc === proc) { daemonProc = null; daemonRl = null; }
      failAllPending(`Mac 小红书守护进程退出 (code=${code})${stderrBuf ? ': ' + stderrBuf.trim().slice(-200) : ''}`);
    });
    proc.on('error', (err) => {
      if (daemonProc === proc) { daemonProc = null; daemonRl = null; }
      failAllPending(err.message || String(err));
    });
    return proc;
  }

  function sendDaemonCmd(payload, timeoutMs = 15000) {
    const run = async () => {
      const proc = await ensureDaemon();
      const id = nextReqId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Mac 小红书命令超时 (${payload.cmd})`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      });
    };
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }

  function dispose() {
    if (daemonProc && !daemonProc.killed) {
      try { daemonProc.kill(); } catch {}
    }
    daemonProc = null;
    daemonRl = null;
  }

  return {
    async status() {
      return sendDaemonCmd({ cmd: 'status' }, 20000);
    },
    async inspect(opts = {}) {
      return sendDaemonCmd(
        {
          cmd: 'inspect',
          includeShot: opts.includeShot !== false,
          cropRel: opts.cropRel || undefined,
          markerRel: opts.markerRel || undefined,
          maxWidth: opts.maxWidth || 420,
          quality: opts.quality || 0.68,
        },
        20000
      );
    },
    async cropLast(opts = {}) {
      return sendDaemonCmd(
        {
          cmd: 'crop_last',
          cropRel: opts.cropRel || undefined,
          markerRel: opts.markerRel || undefined,
          maxWidth: opts.maxWidth || 380,
          quality: opts.quality || 0.68,
        },
        8000
      );
    },
    async focus() {
      return sendDaemonCmd({ cmd: 'focus' }, 10000);
    },
    async clickAbs(x, y) {
      return sendDaemonCmd({ cmd: 'click_abs', x: Number(x), y: Number(y) }, 10000);
    },
    async clickRel(relX, relY) {
      return sendDaemonCmd({ cmd: 'click_rel', relX: Number(relX), relY: Number(relY) }, 10000);
    },
    async scroll(deltaPerStep = -36, steps = 12) {
      return sendDaemonCmd({ cmd: 'scroll', delta: Math.round(deltaPerStep), steps: Math.round(steps) }, 10000);
    },
    dispose,
  };
}

module.exports = {
  createMacAppClient,
  detectMacRisk,
  parseMacBlacklistRows,
  parseMacProfileDetail,
  parseMacConfirmDialog,
  parseMacChatPage,
  parseMacChatSettings,
  detectMacXiaohongshuPage,
};
