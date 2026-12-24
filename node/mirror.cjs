'use strict';

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const SWIFT_SRC = path.join(__dirname, 'iphone-mirror.swift');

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
const RED_ID_NULL_VALUE_RE = /^(\(null\)|null|none|undefined|无|空|-+)$/i;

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

async function ensureMirrorBinary() {
  if (process.platform !== 'darwin') {
    const err = new Error('iPhone 镜像模式仅支持 macOS（需要 macOS 15+ 系统自带「iPhone 镜像」）。Windows/Linux 请使用 Android ADB 模式。');
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  if (compiledBinPath && fs.existsSync(compiledBinPath)) {
    return compiledBinPath;
  }
  if (compilePromise) return compilePromise;

  compilePromise = (async () => {
    const srcHash = crypto.createHash('sha1').update(fs.readFileSync(SWIFT_SRC)).digest('hex').slice(0, 10);
    const cacheDir = path.join(os.tmpdir(), 'xhs-blacklist-cleaner-bin');
    fs.mkdirSync(cacheDir, { recursive: true });
    const binPath = path.join(cacheDir, `iphone-mirror-${srcHash}`);
    if (fs.existsSync(binPath)) {
      compiledBinPath = binPath;
      return binPath;
    }
    try {
      await runExec('swiftc', ['-O', SWIFT_SRC, '-o', binPath], 60000);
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

/**
 * Strip minor Vision OCR trailing punctuation / emoji-artifact noise (e.g. "黑名单.", "YOYO.", "魔镜'", "小羊•")
 */
function cleanOcrLabel(text) {
  return String(text || '')
    .trim()
    .replace(/^[\s'"’‘`^~*•·.。,，]+/g, '')
    .replace(/[\s'"’‘`^~*•·.。,，]+$/g, '')
    .trim();
}

function stableRowKey(displayName, dupIdx) {
  // Normalize across stray punctuation/symbol jitter (e.g. "魔镜" vs "魔镜'" vs "魔镜🌴")
  const norm = cleanOcrLabel(displayName)
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase() || cleanOcrLabel(displayName);
  return crypto.createHash('sha1').update(`${norm}#${dupIdx}`).digest('hex').slice(0, 12);
}

function isDeactivatedName(text, extraNames = []) {
  const raw = String(text || '').trim();
  const cleaned = cleanOcrLabel(raw);
  if (!raw) return false;
  return [...DEFAULT_DEACTIVATED_NAMES, ...extraNames].some(
    (kw) =>
      raw === kw ||
      cleaned === kw ||
      raw.toLowerCase() === kw.toLowerCase() ||
      cleaned.toLowerCase() === kw.toLowerCase()
  );
}

function detectMirrorRisk(lines) {
  for (const l of lines || []) {
    const t = String(l.text || '');
    for (const re of RISK_PATTERNS) {
      if (re.test(t)) return { triggered: true, matchedText: t };
    }
  }
  return { triggered: false, matchedText: null };
}

function detectMirrorPaused(lines) {
  const all = lines || [];
  if (all.length === 0) {
    return { paused: true, reason: 'SCREEN_BLANK_OR_ASLEEP', matchedText: '画面为空/已息屏', resumeButton: null };
  }
  const pausedLine = all.find((l) => {
    const t = String(l.text || '').trim();
    return (
      /^(连接暂停|iPhone\s*正在使用中|无法连接到\s*iPhone|Connection Paused|iPhone in Use|轻点以解锁|使用触控\s*ID|输入密码)$/i.test(t) ||
      /(连接暂停|iPhone\s*正在使用中|Connection Paused|iPhone in Use|无法连接到)/i.test(t)
    );
  });
  if (pausedLine) {
    const resumeLine = all.find((l) => /^(继续|重新连接|重试|Resume|Try Again)$/i.test(cleanOcrLabel(l.text)));
    return {
      paused: true,
      reason: 'MIRROR_PAUSED_OVERLAY',
      matchedText: String(pausedLine.text || '').trim(),
      resumeButton: resumeLine ? { label: cleanOcrLabel(resumeLine.text), relTap: { x: resumeLine.relCx, y: resumeLine.relCy } } : null,
    };
  }
  return { paused: false, reason: null, matchedText: null, resumeButton: null };
}

/**
 * Parse Blacklist list rows from Vision OCR lines on iPhone Mirroring screen.
 */
function parseMirrorBlacklistRows(lines, options = {}) {
  const extraNames = options.extraDeactivatedKeywords || [];
  let hasBlacklistHeader = false;
  let headerRelBottom = 0.155;
  let isEmptyList = false;

  for (const l of lines || []) {
    const t = cleanOcrLabel(l.text);
    if (l.relCy < 0.18 && /^(黑名单|黑名单管理|已拉黑|Blocked|Blacklist)$/i.test(t)) {
      hasBlacklistHeader = true;
      if (l.relBottom > headerRelBottom) headerRelBottom = l.relBottom + 0.01;
    }
    if (/(暂无黑名单|还没有拉黑|暂无拉黑|黑名单为空|No blocked)/i.test(t)) {
      isEmptyList = true;
    }
  }

  const hasChatSettingsCue = (lines || []).some((l) => /^(加入黑名单|清空聊天记录)$/.test(cleanOcrLabel(l.text)));
  if (hasChatSettingsCue && !hasBlacklistHeader) {
    return { isBlacklistPage: false, hasBlacklistHeader: false, isEmptyList: false, rows: [] };
  }

  const bodyLines = (lines || []).filter(
    (l) =>
      l.relCy >= headerRelBottom &&
      l.relCy <= 0.94 &&
      l.text &&
      !/(没有更多|到底了|已经到底|加载中|共\s*\d+\s*(人|位)|黑名单上限)/i.test(l.text)
  );

  const grouped = [];
  for (const l of bodyLines) {
    const prev = grouped[grouped.length - 1];
    if (prev && Math.abs(l.relCy - prev.relCy) < 0.025) {
      prev.parts.push(l);
      prev.text = prev.parts.map((p) => p.text).join(' ').trim();
      prev.relTop = Math.min(prev.relTop, l.relTop);
      prev.relBottom = Math.max(prev.relBottom, l.relBottom);
      prev.relCy = (prev.relTop + prev.relBottom) / 2;
    } else {
      grouped.push({
        parts: [l],
        text: l.text.trim(),
        relLeft: l.relLeft,
        relTop: l.relTop,
        relRight: l.relRight,
        relBottom: l.relBottom,
        relCy: l.relCy,
      });
    }
  }

  const nameCounts = new Map();
  const rows = grouped.map((g, idx) => {
    const displayName = cleanOcrLabel(g.text) || g.text;
    const normKey = displayName.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase() || displayName;
    const dup = nameCounts.get(normKey) || 0;
    nameCounts.set(normKey, dup + 1);
    const rowKey = stableRowKey(displayName, dup);
    return {
      index: idx,
      rowKey,
      displayName,
      listLooksDeactivated: isDeactivatedName(displayName, extraNames),
      relTap: { x: Math.min(0.45, Math.max(0.22, (g.relLeft + g.relRight) / 2)), y: g.relCy },
      cropRel: [0.02, Math.max(0.14, g.relCy - 0.036), 0.98, Math.min(0.96, g.relCy + 0.036)],
    };
  });

  return {
    isBlacklistPage: hasBlacklistHeader || isEmptyList,
    hasBlacklistHeader,
    isEmptyList,
    rows,
  };
}

function parseMirrorProfileDetail(lines, options = {}) {
  const strictDualSignal = options.strictDualSignal !== false;
  const extraNames = options.extraDeactivatedKeywords || [];

  const risk = detectMirrorRisk(lines);
  if (risk.triggered) return { pageType: 'risk_control', verdict: 'HALT_RISK', risk, signals: {} };

  if (parseMirrorChatSettings(lines).isChatSettingsPage) {
    return { pageType: 'chat_settings', verdict: 'OTHER_PAGE', signals: {} };
  }
  if (parseMirrorChatPage(lines).isChatPage) {
    return { pageType: 'chat_page', verdict: 'OTHER_PAGE', signals: {} };
  }
  if (parseMirrorBlacklistRows(lines, options).hasBlacklistHeader) {
    return { pageType: 'blacklist_list', verdict: 'STILL_ON_LIST', signals: {} };
  }

  const topLines = (lines || []).filter((l) => l.relCy <= 0.62);
  if (topLines.length === 0) return { pageType: 'loading', verdict: 'LOADING', signals: {} };

  let nameDeactivated = false;
  let matchedNameText = null;
  for (const l of topLines) {
    if (isDeactivatedName(l.text, extraNames)) {
      nameDeactivated = true;
      matchedNameText = cleanOcrLabel(l.text) || l.text;
      break;
    }
  }

  let redIdFound = false;
  let redIdNull = false;
  let redIdValue = null;
  let redIdRawText = null;

  for (let i = 0; i < topLines.length; i++) {
    const l = topLines[i];
    const m = String(l.text || '').match(RED_ID_PREFIX_RE);
    if (m) {
      redIdFound = true;
      redIdRawText = l.text;
      const val = String(m[1] || '').trim();
      if (val) {
        redIdValue = val;
        if (RED_ID_NULL_VALUE_RE.test(val) || /\(null\)/i.test(val)) {
          redIdNull = true;
        }
      } else if (topLines[i + 1]) {
        const sib = topLines[i + 1];
        if (Math.abs(sib.relCy - l.relCy) < 0.03) {
          redIdValue = String(sib.text || '').trim();
          redIdRawText = `${l.text} ${sib.text}`;
          if (RED_ID_NULL_VALUE_RE.test(redIdValue)) redIdNull = true;
        }
      }
      break;
    }
  }

  if (!redIdFound) {
    const nullLine = topLines.find((l) => /\(null\)/i.test(l.text));
    if (nullLine) {
      redIdFound = true;
      redIdNull = true;
      redIdValue = '(null)';
      redIdRawText = nullLine.text;
    }
  }

  const hasRealRedId = Boolean(redIdFound && !redIdNull && redIdValue && /[0-9a-zA-Z]{4,}/.test(redIdValue));

  const msgLine = (lines || []).find((l) => /^(发私信|私信|发消息|Message)$/i.test(cleanOcrLabel(l.text)));
  const messageButton = msgLine ? { label: cleanOcrLabel(msgLine.text), relTap: { x: msgLine.relCx, y: msgLine.relCy } } : null;

  const hasProfileCues =
    redIdFound ||
    nameDeactivated ||
    Boolean(messageButton) ||
    (lines || []).some((l) => /(关注|粉丝|获赞|收藏|TA还没有发布笔记|IP[：:])/.test(l.text));

  if (!hasProfileCues) return { pageType: 'loading', verdict: 'LOADING', signals: {} };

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

  const headerCropRel = [0.0, 0.08, 1.0, msgLine ? Math.min(0.65, msgLine.relBottom + 0.06) : 0.48];

  return {
    pageType: 'profile_detail',
    verdict,
    reason,
    signals: { nameDeactivated, matchedNameText, redIdFound, redIdNull, redIdValue, redIdRawText, hasRealRedId },
    messageButton,
    headerCropRel,
  };
}

function parseMirrorChatPage(lines) {
  const hasChatCue = (lines || []).some((l) => /(请友善发言|只能发送1条消息|打个招呼|发消息)/.test(String(l.text || '')));
  return {
    isChatPage: hasChatCue,
    topRightMoreRel: { x: 0.925, y: 0.122 },
  };
}

function parseMirrorChatSettings(lines) {
  const blacklistLine = (lines || []).find((l) => /^(加入黑名单|移出黑名单|Add to Blacklist)$/i.test(cleanOcrLabel(l.text)));
  const hasClearOrReport = (lines || []).some((l) => /^(清空聊天记录|举报)$/.test(cleanOcrLabel(l.text)));
  const unblockedToastVisible = (lines || []).some((l) => /已解除拉黑|已移出黑名单|已取消拉黑/.test(String(l.text || '')));

  if (!blacklistLine || !hasClearOrReport) {
    return { isChatSettingsPage: false, unblockedToastVisible };
  }

  const switchRelY = blacklistLine.relCy;
  return {
    isChatSettingsPage: true,
    unblockedToastVisible,
    switchRelTap: { x: 0.87, y: switchRelY },
    switchSampleRel: [0.78, Math.max(0.05, switchRelY - 0.025), 0.95, Math.min(0.95, switchRelY + 0.025)],
  };
}

/**
 * Persistent Swift daemon client (keeps ScreenCaptureKit filter, Vision Neural Engine,
 * and last CGImage warm in RAM -> ~113ms capture+OCR, <5ms crop_last!).
 */
function createMirrorClient() {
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
    const bin = await ensureMirrorBinary();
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
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const id = msg.id;
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve(msg);
    });

    proc.on('exit', (code) => {
      if (daemonProc === proc) {
        daemonProc = null;
        daemonRl = null;
      }
      failAllPending(`iPhone 镜像后台进程退出 (code=${code})${stderrBuf ? ': ' + stderrBuf.trim().slice(-200) : ''}`);
    });

    proc.on('error', (err) => {
      if (daemonProc === proc) {
        daemonProc = null;
        daemonRl = null;
      }
      failAllPending(err.message || String(err));
    });

    return proc;
  }

  function sendDaemonCmd(payload, timeoutMs = 15000) {
    // Serialize calls cleanly on the single daemon stdin/stdout stream
    const run = async () => {
      const proc = await ensureDaemon();
      const id = nextReqId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`iPhone 镜像命令超时 (${payload.cmd})`));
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

  process.once('exit', dispose);

  return {
    async status() {
      return sendDaemonCmd({ cmd: 'status' }, 15000);
    },
    async capture(opts = {}) {
      return sendDaemonCmd(
        {
          cmd: 'capture',
          ocr: opts.ocr !== false,
          langCorr: Boolean(opts.langCorr),
          shot: Boolean(opts.includeShot),
          cropRel: opts.cropRel || null,
          markerRel: opts.markerRel || null,
          sampleRel: opts.sampleRel || null,
          maxWidth: opts.maxWidth || 380,
          quality: opts.quality || 0.64,
          scale: opts.scale || 2.0,
        },
        20000
      );
    },
    async cropLast(opts = {}) {
      return sendDaemonCmd(
        {
          cmd: 'crop_last',
          cropRel: opts.cropRel || null,
          markerRel: opts.markerRel || null,
          sampleRel: opts.sampleRel || null,
          maxWidth: opts.maxWidth || 380,
          quality: opts.quality || 0.64,
        },
        8000
      );
    },
    async waitChange(prevHash, opts = {}) {
      return sendDaemonCmd(
        {
          cmd: 'wait_change',
          prevHash: prevHash || '',
          timeoutMs: opts.timeoutMs || 2200,
          pollMs: opts.pollMs || 65,
          minDiff: opts.minDiff || 0.055,
        },
        (opts.timeoutMs || 2200) + 4000
      );
    },
    async focus() {
      return sendDaemonCmd({ cmd: 'focus' }, 10000);
    },
    async click(relX, relY) {
      return sendDaemonCmd({ cmd: 'click', relX: Number(relX), relY: Number(relY) }, 10000);
    },
    async scroll(deltaPerStep = -32, steps = 14) {
      return sendDaemonCmd({ cmd: 'scroll', delta: Math.round(deltaPerStep), steps: Math.round(steps) }, 10000);
    },
    async pressBack() {
      return this.click(0.075, 0.122);
    },
    dispose,
  };
}

module.exports = {
  createMirrorClient,
  cleanOcrLabel,
  detectMirrorRisk,
  detectMirrorPaused,
  parseMirrorBlacklistRows,
  parseMirrorProfileDetail,
  parseMirrorChatPage,
  parseMirrorChatSettings,
};
