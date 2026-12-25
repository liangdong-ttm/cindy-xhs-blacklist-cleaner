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

function contextRowKey(prevAnchor, displayName, slotOffset) {
  const p = String(prevAnchor || '^TOP').trim().toLowerCase();
  const n = String(displayName || '').trim().toLowerCase();
  return crypto.createHash('sha1').update(`ctx:${p}|${n}#${slotOffset}`).digest('hex').slice(0, 14);
}

function buildLocationHint(prevAnchor, nextAnchor, slotOffset) {
  const prevLabel = prevAnchor && prevAnchor !== '^TOP' ? `位于「${prevAnchor}」下方` : '位于列表顶部';
  if (slotOffset > 0) return `${prevLabel}第 ${slotOffset + 1} 条`;
  if (nextAnchor) return `${prevLabel} / 「${nextAnchor}」上方`;
  return prevLabel;
}

/**
 * Rolling multi-screen blacklist stitcher:
 * Stitches overlapping viewports across scrolls so identical display names (especially
 * multiple "用户已注销" accounts on different screens!) always get distinct, stable
 * context-anchored rowKeys based on their nearest non-deactivated neighbor in the full list.
 */
function createRollingBlacklistTracker() {
  const stream = []; // [{ displayName, listLooksDeactivated, rowKey, anchor, locationHint }]
  let lastResynced = false;
  let lastMeta = {
    matchMode: 'init',
    overlap: 0,
    earlierStart: -1,
    streamLen: 0,
    resynced: false,
  };

  function findTailOverlap(rows) {
    if (stream.length === 0 || rows.length === 0) return 0;
    const maxCheck = Math.min(stream.length, rows.length);
    for (let k = maxCheck; k >= 1; k--) {
      let ok = true;
      for (let i = 0; i < k; i++) {
        if (stream[stream.length - k + i].displayName !== rows[i].displayName) {
          ok = false;
          break;
        }
      }
      if (ok) return k;
    }
    return 0;
  }

  /**
   * Detect when Xiaohongshu refreshed / jumped the blacklist back to an earlier position
   * (e.g. back to Row #1 after returning from a profile detail or IM unblock!).
   * Returns the start index in `stream` where `rows` aligns, or -1 if this is a brand-new tail screen.
   */
  function findEarlierWindowStart(rows) {
    if (stream.length === 0 || rows.length === 0) return -1;
    // 1) Longest exact contiguous match of rows (length >= min(rows.length, 2)) anywhere earlier in stream
    const minMatch = Math.min(rows.length, 2);
    let bestStart = -1;
    let bestLen = 0;
    for (let start = 0; start <= stream.length - minMatch; start++) {
      let matched = 0;
      const limit = Math.min(rows.length, stream.length - start);
      for (let i = 0; i < limit; i++) {
        if (stream[start + i].displayName === rows[i].displayName) matched++;
        else break;
      }
      if (matched >= minMatch && matched > bestLen) {
        bestLen = matched;
        bestStart = start;
      }
    }
    if (bestStart >= 0) return bestStart;

    // 2) Tolerant match when 1 row was deleted inside the earlier window:
    //    >= 2 distinct normal (non-deactivated) rows appear in ascending order within a small window in stream.
    for (let i = 0; i < rows.length - 1; i++) {
      if (rows[i].listLooksDeactivated) continue;
      for (let sIdx = 0; sIdx < stream.length; sIdx++) {
        if (stream[sIdx].listLooksDeactivated || stream[sIdx].displayName !== rows[i].displayName) continue;
        // Check if another normal row within next 4 rows matches within next 6 stream entries
        for (let j = i + 1; j < Math.min(rows.length, i + 5); j++) {
          if (rows[j].listLooksDeactivated) continue;
          const rowGap = j - i;
          for (let sIdx2 = sIdx + rowGap; sIdx2 <= Math.min(stream.length - 1, sIdx + rowGap + 2); sIdx2++) {
            if (!stream[sIdx2].listLooksDeactivated && stream[sIdx2].displayName === rows[j].displayName) {
              return Math.max(0, sIdx - i);
            }
          }
        }
      }
    }

    // 3) Single-row top screen matching stream[0]
    if (rows.length === 1 && stream[0].displayName === rows[0].displayName) {
      return 0;
    }
    return -1;
  }

  function appendNewRow(row, rows, rowIdx) {
    // Key depends STRICTLY on immediate local neighbor context (never global stream repetition count!).
    // This makes rowKey 100% IDEMPOTENT across top-resets and scroll gaps — mathematically preventing
    // 1,500-row lists from ever exploding to 3,000 / 9,000!
    let prevAnchor = '^TOP';
    let slotOffset = 0;
    for (let j = stream.length - 1; j >= 0; j--) {
      const prev = stream[j];
      if (!prev.listLooksDeactivated) {
        prevAnchor = prev.displayName;
        break;
      }
      if (prev.displayName === row.displayName) {
        slotOffset++;
      }
    }
    if (!row.listLooksDeactivated && stream.length > 0 && stream[stream.length - 1].displayName === row.displayName) {
      // Only offset back-to-back identical active names right next to each other
      let run = 0;
      for (let j = stream.length - 1; j >= 0 && stream[j].displayName === row.displayName; j--) run++;
      slotOffset = run;
    }

    let nextAnchor = '';
    for (let k = rowIdx + 1; k < rows.length; k++) {
      if (!rows[k].listLooksDeactivated) {
        nextAnchor = rows[k].displayName;
        break;
      }
    }

    const rowKey = contextRowKey(prevAnchor, row.displayName, slotOffset);
    const anchor = {
      prevName: prevAnchor,
      nextName: nextAnchor,
      slotOffset,
      globalIndex: stream.length,
    };
    const locationHint = buildLocationHint(prevAnchor, nextAnchor, slotOffset);
    stream.push({
      displayName: row.displayName,
      listLooksDeactivated: Boolean(row.listLooksDeactivated),
      rowKey,
      anchor,
      locationHint,
    });
    return { ...row, rowKey, anchor, locationHint };
  }

  function resolveScreen(rawRows, opts = {}) {
    const rows = Array.isArray(rawRows) ? rawRows : [];
    const readOnly = Boolean(opts && opts.readOnly);
    const hadStream = stream.length > 0;
    lastResynced = false;

    // 1) Strong normal downward scroll overlap (k >= 2, or k === 1 on a 1-row screen)
    const tailOverlap = findTailOverlap(rows);
    if (tailOverlap >= 2 || (tailOverlap === 1 && rows.length === 1)) {
      const out = [];
      for (let i = 0; i < tailOverlap; i++) {
        const existing = stream[stream.length - tailOverlap + i];
        out.push({
          ...rows[i],
          rowKey: existing.rowKey,
          anchor: existing.anchor,
          locationHint: existing.locationHint,
        });
      }
      for (let i = tailOverlap; i < rows.length; i++) {
        out.push(readOnly ? { ...rows[i], rowKey: null, anchor: null, locationHint: '' } : appendNewRow(rows[i], rows, i));
      }
      lastMeta = { matchMode: 'tail', overlap: tailOverlap, earlierStart: Math.max(0, stream.length - tailOverlap), streamLen: stream.length, resynced: false };
      return out;
    }

    // 2) Top-refresh / jump-back detection BEFORE accepting weak k=1 tail overlap!
    const earlierStart = findEarlierWindowStart(rows);
    if (earlierStart >= 0) {
      lastResynced = earlierStart + rows.length < stream.length;
      const out = [];
      let cursor = earlierStart;
      let matchedCount = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        let matchedIdx = -1;
        for (let probe = cursor; probe < Math.min(stream.length, cursor + 3); probe++) {
          if (stream[probe].displayName === row.displayName) {
            matchedIdx = probe;
            break;
          }
        }
        if (matchedIdx >= 0) {
          matchedCount++;
          const existing = stream[matchedIdx];
          out.push({
            ...row,
            rowKey: existing.rowKey,
            anchor: existing.anchor,
            locationHint: existing.locationHint,
          });
          cursor = matchedIdx + 1;
        } else if (cursor >= stream.length) {
          out.push(readOnly ? { ...row, rowKey: null, anchor: null, locationHint: '' } : appendNewRow(row, rows, i));
          cursor = stream.length;
        } else {
          const prevNormal = out.slice().reverse().find((r) => !r.listLooksDeactivated)?.displayName || '^TOP';
          const rowKey = contextRowKey(prevNormal, row.displayName, 0);
          out.push({
            ...row,
            rowKey,
            anchor: { prevName: prevNormal, nextName: '', slotOffset: 0, globalIndex: cursor },
            locationHint: buildLocationHint(prevNormal, '', 0),
          });
        }
      }
      lastMeta = { matchMode: 'earlier_resync', overlap: matchedCount, earlierStart, streamLen: stream.length, resynced: lastResynced };
      return out;
    }

    if (readOnly) {
      lastMeta = { matchMode: 'unaligned', overlap: 0, earlierStart: -1, streamLen: stream.length, resynced: false };
      return rows.map((r) => ({ ...r, rowKey: null, anchor: null, locationHint: '' }));
    }

    // 2b) Fallback to weak k=1 tail overlap ONLY when no earlier window matched
    if (tailOverlap === 1) {
      const out = [];
      const existing = stream[stream.length - 1];
      out.push({
        ...rows[0],
        rowKey: existing.rowKey,
        anchor: existing.anchor,
        locationHint: existing.locationHint,
      });
      for (let i = 1; i < rows.length; i++) {
        out.push(appendNewRow(rows[i], rows, i));
      }
      lastMeta = { matchMode: 'tail_weak', overlap: 1, earlierStart: -1, streamLen: stream.length, resynced: false };
      return out;
    }

    // 3) First screen or scroll gap beyond previous tail
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      out.push(appendNewRow(rows[i], rows, i));
    }
    lastMeta = {
      matchMode: hadStream ? 'gap_new' : 'first',
      overlap: 0,
      earlierStart: -1,
      streamLen: stream.length,
      resynced: false,
    };
    return out;
  }

  function reset() {
    stream.length = 0;
    lastResynced = false;
    lastMeta = { matchMode: 'init', overlap: 0, earlierStart: -1, streamLen: 0, resynced: false };
  }

  return {
    resolveScreen,
    reset,
    wasResynced: () => lastResynced,
    getLastMatchMeta: () => ({ ...lastMeta }),
    getStreamLength: () => stream.length,
  };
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
  const isLoading = all.some((n) => /^(进行中|加载中|正在加载|努力加载中|In progress|Loading)\.{0,3}$/i.test(nodeText(n)));
  const isEndBanner = all.some((n) => /^(没有更多了|已经到底了|已加载全部|到底了|- THE END -|No more)\.{0,3}$/i.test(nodeText(n)));
  if (!header) {
    return { isBlacklistPage: false, hasBlacklistHeader: false, isEmptyList, isLoading, isEndBanner, rows: [] };
  }

  const headerBottom = Math.max(0.08, Number(header.relBottom || 0.10));
  const candidates = all
    .filter((n) => {
      if (n.role !== 'AXStaticText' && n.role !== 'AXButton' && n.role !== 'AXGenericElement') return false;
      const t = nodeText(n);
      if (!t) return false;
      // Ignore header, empty placeholders, iOS UIActivityIndicatorView ("进行中"), and footer end-of-list banners
      if (/^(小红书|黑名单|黑名单管理|navi back|返回|暂无黑名单|还没有拉黑|黑名单为空|进行中|加载中|正在加载|努力加载中|In progress|Loading|没有更多了|已经到底了|已加载全部|到底了|- THE END -)\.{0,3}$/i.test(t)) return false;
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

  const rows = deduped.map((n, idx) => {
    const displayName = nodeText(n);
    const listLooksDeactivated = isDeactivatedName(displayName, extraNames);
    // Compute intra-screen context anchor (further stitched across scrolls by RollingBlacklistTracker)
    let prevAnchor = '^TOP';
    let slotOffset = 0;
    for (let j = idx - 1; j >= 0; j--) {
      const prevName = nodeText(deduped[j]);
      if (!isDeactivatedName(prevName, extraNames)) {
        prevAnchor = prevName;
        break;
      }
      if (prevName === displayName) slotOffset++;
    }
    let nextAnchor = '';
    for (let k = idx + 1; k < deduped.length; k++) {
      const nextName = nodeText(deduped[k]);
      if (!isDeactivatedName(nextName, extraNames)) {
        nextAnchor = nextName;
        break;
      }
    }
    const rowKey = contextRowKey(prevAnchor, displayName, slotOffset);
    const padY = 0.032;
    return {
      index: idx,
      rowKey,
      displayName,
      listLooksDeactivated,
      anchor: { prevName: prevAnchor, nextName: nextAnchor, slotOffset },
      locationHint: buildLocationHint(prevAnchor, nextAnchor, slotOffset),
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
    isEmptyList,
    isLoading,
    isEndBanner,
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

  // Own profile ("我" tab) has "编辑资料" or bottom tab bar "标签页栏" — NEVER confuse with another user's profile!
  const isOwnMeTab = all.some(
    (n) => /^(编辑资料|标签页栏|去发布)$/.test(nodeText(n))
  );
  if (isOwnMeTab) {
    return { pageType: 'me_tab', verdict: 'OWN_PROFILE', signals: {} };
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

  // 6. Own "我" page (has 编辑资料 or direct "设置" button next to 编辑资料!)
  const editProfile = findNode(/^编辑资料$/, 0.12, 0.72);
  const directSettingsBtn = all.find(
    (n) => n.role === 'AXButton' && /^(设置|Settings)$/i.test(nodeText(n)) && n.relCy >= 0.12 && n.relCy <= 0.65
  );
  const menuBtn = all.find(
    (n) => n.role === 'AXButton' && /^(菜单|更多设置|sidebar|drawer)$/i.test(nodeText(n)) && n.relCy >= 0.04 && n.relCy <= 0.22
  );
  if (editProfile || (directSettingsBtn && menuBtn)) {
    if (directSettingsBtn) {
      return {
        page: 'me_tab',
        action: 'click',
        label: '在「我」主页直接点击「设置」按钮',
        absTap: { x: directSettingsBtn.absCx, y: directSettingsBtn.absCy },
        relTap: { x: directSettingsBtn.relCx, y: directSettingsBtn.relCy },
      };
    }
    if (menuBtn) {
      return {
        page: 'me_tab',
        action: 'click',
        label: '在「我」主页点击左上角「菜单」',
        absTap: { x: menuBtn.absCx, y: menuBtn.absCy },
        relTap: { x: menuBtn.relCx, y: menuBtn.relCy },
      };
    }
    return {
      page: 'me_tab',
      action: 'click_rel',
      label: '在「我」主页点击左上角菜单「☰」',
      relTap: { x: 0.035, y: 0.09 },
    };
  }

  // 6b. Any main tab (首页 / 市集 / 消息): Mac Xiaohongshu exposes [AXGroup] "标签页栏" + 4 unnamed AXButtons at relCy >= 0.90!
  // The rightmost button (max relCx >= 0.78) is ALWAYS the "我" tab!
  const tabBarGroup = findNode(/^(标签页栏|Tab Bar)$/i, 0.88, 1.0);
  const tabMinY = tabBarGroup ? Math.max(0.88, tabBarGroup.relTop - 0.01) : 0.92;
  const tabMaxY = tabBarGroup ? Math.min(1.0, tabBarGroup.relBottom + 0.01) : 1.0;
  const bottomTabButtons = all
    .filter(
      (n) =>
        n.role === 'AXButton' &&
        n.relCy >= tabMinY &&
        n.relCy <= tabMaxY &&
        n.absW >= 40 &&
        !/^(笔记|视频|广告)$/.test(nodeText(n))
    )
    .sort((a, b) => a.relCx - b.relCx);
  const meNamedTab = findNode(/^(我|Me)$/i, 0.75, 1.0);
  if (meNamedTab) {
    return {
      page: 'main_tab_other',
      action: 'click',
      label: '点击底部导航「我」',
      absTap: { x: meNamedTab.absCx, y: meNamedTab.absCy },
      relTap: { x: meNamedTab.relCx, y: meNamedTab.relCy },
    };
  }
  if (tabBarGroup || bottomTabButtons.length >= 3) {
    const rightmost = bottomTabButtons[bottomTabButtons.length - 1];
    if (rightmost && rightmost.relCx >= 0.72) {
      return {
        page: 'main_tab_other',
        action: 'click',
        label: '点击底部标签页栏最右侧「我」',
        absTap: { x: rightmost.absCx, y: rightmost.absCy },
        relTap: { x: rightmost.relCx, y: rightmost.relCy },
      };
    }
    return {
      page: 'main_tab_other',
      action: 'click_rel',
      label: '点击底部标签页栏最右侧「我」',
      relTap: { x: 0.90, y: 0.975 },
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

    // Split strictly on LF ('\n') instead of Node readline, because readline splits on U+2028/U+2029 inside user bios!
    let stdoutBuf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let nlIdx;
      while ((nlIdx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const entry = pending.get(msg.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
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

  function sendDaemonCmd(payload, timeoutMs = 15000, allowRetry = false) {
    const execOnce = async () => {
      const proc = await ensureDaemon();
      const id = nextReqId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          if (daemonProc === proc) {
            try { proc.kill('SIGKILL'); } catch {}
            daemonProc = null;
            daemonRl = null;
          }
          const err = new Error(`Mac 小红书命令超时 (${payload.cmd})`);
          err.code = 'DAEMON_TIMEOUT';
          reject(err);
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        proc.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
      });
    };
    const run = async () => {
      try {
        return await execOnce();
      } catch (err) {
        if (allowRetry && err && err.code === 'DAEMON_TIMEOUT') {
          return await execOnce();
        }
        throw err;
      }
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
      return sendDaemonCmd({ cmd: 'status' }, 20000, true);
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
        20000,
        true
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

const SANITIZED_UI_WHITELIST_RE =
  /^(黑名单|黑名单管理|已拉黑用户|Blacklist|隐私设置|隐私|Privacy|设置|Settings|我|Me|首页|发现|市集|消息|标签页栏|Tab Bar|编辑资料|菜单|更多|更多设置|返回|navi back|关闭|取消|确认|确定|私信|发私信|发消息|Message|关注|已关注|互相关注|解除拉黑|取消拉黑|移出黑名单|Unblock|加入黑名单|清空聊天记录|举报|聊天设置|icon message more|用户已注销|账号已注销|已注销|小红书号[：:]\s*\(?null\)?|登录|手机号登录|一键登录|青少年模式|我知道了|暂不更新|稍后再说|立即更新|笔记|视频|去发布)$/i;

/**
 * Produce a privacy-safe snapshot of interactive/header AX controls for GitHub Issue diagnostics.
 * Keeps ONLY whitelisted system UI labels; all user nicknames/content are replaced with "<redacted>".
 */
function sanitizeAxControls(nodes, maxCount = 40) {
  const allowedRoles = new Set(['AXButton', 'AXHeading', 'AXGroup', 'AXCheckBox', 'AXSwitch', 'AXSheet', 'AXDialog']);
  const out = [];
  for (const n of nodes || []) {
    if (!n || !allowedRoles.has(n.role)) continue;
    if (typeof n.relCy === 'number' && (n.relCy < -0.05 || n.relCy > 1.05)) continue;
    const raw = nodeText(n);
    const label = !raw
      ? ''
      : SANITIZED_UI_WHITELIST_RE.test(raw)
      ? raw
      : `<redacted len=${raw.length}>`;
    if (!label && n.role === 'AXGroup') continue;
    out.push({
      role: n.role,
      label,
      value: n.role === 'AXCheckBox' || n.role === 'AXSwitch' ? String(n.value ?? '') : undefined,
      relCx: typeof n.relCx === 'number' ? Number(n.relCx.toFixed(3)) : null,
      relCy: typeof n.relCy === 'number' ? Number(n.relCy.toFixed(3)) : null,
      relW: typeof n.relLeft === 'number' && typeof n.relRight === 'number' ? Number((n.relRight - n.relLeft).toFixed(3)) : null,
    });
    if (out.length >= maxCount) break;
  }
  return out;
}

module.exports = {
  createMacAppClient,
  createRollingBlacklistTracker,
  contextRowKey,
  sanitizeAxControls,
  detectMacRisk,
  parseMacBlacklistRows,
  parseMacProfileDetail,
  parseMacConfirmDialog,
  parseMacChatPage,
  parseMacChatSettings,
  detectMacXiaohongshuPage,
};
