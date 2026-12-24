'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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
      // Fallback to interpreted swift if swiftc unavailable
      compiledBinPath = null;
      return null;
    } finally {
      compilePromise = null;
    }
  })();

  return compilePromise;
}

async function invokeMirrorHelper(args, timeoutMs = 20000) {
  const bin = await ensureMirrorBinary();
  const cmd = bin || 'swift';
  const fullArgs = bin ? args : [SWIFT_SRC, ...args];
  const { stdout } = await runExec(cmd, fullArgs, timeoutMs);
  const trimmed = String(stdout || '').trim();
  const lastLine = trimmed.split(/\r?\n/).filter(Boolean).pop() || '{}';
  return JSON.parse(lastLine);
}

function isDeactivatedName(text, extraNames = []) {
  const t = String(text || '').trim();
  if (!t) return false;
  return [...DEFAULT_DEACTIVATED_NAMES, ...extraNames].some(
    (kw) => t === kw || t.toLowerCase() === kw.toLowerCase()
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
  const texts = (lines || []).map((l) => String(l.text || '').trim()).filter(Boolean);
  const pausedLine = texts.find((t) =>
    /^(连接暂停|iPhone\s*正在使用中|无法连接到\s*iPhone|Connection Paused|iPhone in Use)$/i.test(t) ||
    /(连接暂停|iPhone\s*正在使用中|Connection Paused|iPhone in Use)/i.test(t)
  );
  if (pausedLine) {
    return { paused: true, matchedText: pausedLine };
  }
  return { paused: false, matchedText: null };
}

/**
 * Parse Blacklist list rows from Vision OCR lines on iPhone Mirroring screen.
 * Observed geometry on iPhone Mirroring (346x760):
 * - Status bar: relY < 0.095
 * - Header "黑名单": relY ~ 0.11..0.145
 * - User rows: relY 0.16..0.95, nickname starts around relX 0.18..0.85
 */
function parseMirrorBlacklistRows(lines, options = {}) {
  const extraNames = options.extraDeactivatedKeywords || [];
  let hasBlacklistHeader = false;
  let headerRelBottom = 0.155;
  let isEmptyList = false;

  for (const l of lines || []) {
    const t = String(l.text || '').trim();
    if (l.relCy < 0.18 && /^(黑名单|黑名单管理|已拉黑|Blocked|Blacklist)$/i.test(t)) {
      hasBlacklistHeader = true;
      if (l.relBottom > headerRelBottom) headerRelBottom = l.relBottom + 0.01;
    }
    if (/(暂无黑名单|还没有拉黑|暂无拉黑|黑名单为空|No blocked)/i.test(t)) {
      isEmptyList = true;
    }
  }

  const hasChatSettingsCue = (lines || []).some((l) => /^(加入黑名单|清空聊天记录)$/.test(String(l.text || '').trim()));
  if (hasChatSettingsCue && !hasBlacklistHeader) {
    return { isBlacklistPage: false, hasBlacklistHeader: false, isEmptyList: false, rows: [] };
  }

  // Group OCR lines inside the list body (below header, above home indicator) into horizontal rows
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
    const displayName = g.text;
    const dup = nameCounts.get(displayName) || 0;
    nameCounts.set(displayName, dup + 1);
    const rowKey = crypto.createHash('sha1').update(`${displayName}#${dup}`).digest('hex').slice(0, 12);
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
      matchedNameText = l.text;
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
      const val = (m[1] || '').trim().replace(/\s*[a□口]$/i, '').trim();
      if (val) {
        redIdValue = val;
        if (RED_ID_NULL_VALUE_RE.test(val) || /\(null\)/i.test(l.text)) {
          redIdNull = true;
        }
      } else {
        const sib = topLines.find((o, idx) => idx !== i && Math.abs(o.relCy - l.relCy) < 0.025 && o.relLeft >= l.relLeft);
        if (sib) {
          redIdValue = sib.text.trim();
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

  const msgLine = (lines || []).find((l) => /^(发私信|私信|发消息|Message)$/i.test(String(l.text || '').trim()));
  const messageButton = msgLine ? { label: msgLine.text, relTap: { x: msgLine.relCx, y: msgLine.relCy } } : null;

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
  const blacklistLine = (lines || []).find((l) => /^(加入黑名单|移出黑名单|Add to Blacklist)$/i.test(String(l.text || '').trim()));
  const hasClearOrReport = (lines || []).some((l) => /^(清空聊天记录|举报)$/.test(String(l.text || '').trim()));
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

function createMirrorClient() {
  return {
    async status() {
      return invokeMirrorHelper(['status'], 15000);
    },
    async capture(opts = {}) {
      const args = ['capture'];
      if (opts.includeShot) args.push('--shot');
      if (opts.cropRel) args.push('--crop', opts.cropRel.map((n) => n.toFixed(4)).join(','));
      if (opts.sampleRel) args.push('--sample', opts.sampleRel.map((n) => n.toFixed(4)).join(','));
      if (opts.maxWidth) args.push('--max-width', String(opts.maxWidth));
      return invokeMirrorHelper(args, 20000);
    },
    async focus() {
      return invokeMirrorHelper(['focus'], 10000);
    },
    async click(relX, relY) {
      return invokeMirrorHelper(['click', Number(relX).toFixed(4), Number(relY).toFixed(4)], 10000);
    },
    async scroll(deltaPerStep = -30, steps = 14) {
      return invokeMirrorHelper(['scroll', String(Math.round(deltaPerStep)), String(Math.round(steps))], 10000);
    },
    async pressBack() {
      // Proven top-left iOS back arrow coordinate on iPhone Mirroring window
      return this.click(0.075, 0.122);
    },
  };
}

module.exports = {
  createMirrorClient,
  detectMirrorRisk,
  detectMirrorPaused,
  parseMirrorBlacklistRows,
  parseMirrorProfileDetail,
  parseMirrorChatPage,
  parseMirrorChatSettings,
};
