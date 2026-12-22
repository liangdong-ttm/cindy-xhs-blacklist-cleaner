'use strict';

const crypto = require('node:crypto');

const DEFAULT_DEACTIVATED_NAMES = [
  '用户已注销',
  '该账号已注销',
  '账号已注销',
  '该用户已注销',
  '用户不存在',
  'Account deactivated',
];

const DEFAULT_ACTION_LABELS = [
  '取消拉黑',
  '解除拉黑',
  '移出黑名单',
  '移除黑名单',
  '移除',
  '移出',
  '已拉黑',
  'Unblock',
  'Remove',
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
  /点击验证/,
  /captcha/i,
  /security verification/i,
];

const BLACKLIST_HEADER_RE = /^(黑名单|黑名单管理|已拉黑|Blocked|Blacklist|Blocked Users)$/i;
const BLACKLIST_EMPTY_RE = /(暂无黑名单|还没有拉黑|暂无拉黑|黑名单为空|还没有屏蔽|No blocked)/i;

const CONFIRM_ACTION_RE = /^(取消拉黑|解除拉黑|移出黑名单|移除黑名单|确认移除|确认移出|确认解除|移除|移出|确定|确认|Remove|Unblock|Confirm|OK)$/i;
const CANCEL_ACTION_RE = /^(取消|暂不|不了|保留|算了|关闭|Cancel|No)$/i;

const RED_ID_PREFIX_RE = /小红书号\s*[：:]\s*(.*)$/i;
const RED_ID_NULL_VALUE_RE = /^(\(null\)|null|none|undefined|无|空|-+)$/i;

function decodeXmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseBounds(boundsStr) {
  const m = String(boundsStr || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
  if (!m) return null;
  const left = Number(m[1]);
  const top = Number(m[2]);
  const right = Number(m[3]);
  const bottom = Number(m[4]);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return {
    left,
    top,
    right,
    bottom,
    width,
    height,
    cx: Math.round((left + right) / 2),
    cy: Math.round((top + bottom) / 2),
  };
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

/**
 * Pure zero-dependency uiautomator XML parser.
 * Returns { root, nodes, screenSize }.
 */
function parseUiXml(xml) {
  const text = String(xml || '');
  const root = { tag: 'root', depth: -1, attrs: {}, children: [], parent: null };
  const stack = [root];
  const nodes = [];
  let maxRight = 0;
  let maxBottom = 0;

  const tagRe = /<(\/?)node\b([^>]*?)(\/?)>/g;
  let match;
  let idCounter = 0;
  while ((match = tagRe.exec(text)) !== null) {
    const isClosing = match[1] === '/';
    const attrText = match[2];
    const isSelfClosing = match[3] === '/';

    if (isClosing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const attrs = parseAttributes(attrText);
    const bounds = parseBounds(attrs.bounds);
    if (bounds) {
      if (bounds.right > maxRight) maxRight = bounds.right;
      if (bounds.bottom > maxBottom) maxBottom = bounds.bottom;
    }

    const parent = stack[stack.length - 1];
    const node = {
      uid: idCounter++,
      depth: parent.depth + 1,
      className: attrs.class || '',
      resourceId: attrs['resource-id'] || '',
      text: (attrs.text || '').trim(),
      contentDesc: (attrs['content-desc'] || '').trim(),
      clickable: attrs.clickable === 'true',
      scrollable: attrs.scrollable === 'true',
      enabled: attrs.enabled !== 'false',
      bounds,
      attrs,
      parent,
      children: [],
    };
    parent.children.push(node);
    nodes.push(node);

    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return {
    root,
    nodes,
    screenSize: {
      width: maxRight || 1080,
      height: maxBottom || 2400,
    },
  };
}

function getNodeLabel(node) {
  return node.text || node.contentDesc || '';
}

function collectDescendantLabels(node, out = []) {
  const label = getNodeLabel(node);
  if (label) out.push({ label, node });
  for (const child of node.children) {
    collectDescendantLabels(child, out);
  }
  return out;
}

function collectDescendants(node, out = []) {
  out.push(node);
  for (const child of node.children) {
    collectDescendants(child, out);
  }
  return out;
}

function detectRiskControl(nodes) {
  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label) continue;
    for (const pattern of RISK_PATTERNS) {
      if (pattern.test(label)) {
        return {
          triggered: true,
          matchedText: label,
          pattern: String(pattern),
        };
      }
    }
  }
  return { triggered: false, matchedText: null, pattern: null };
}

function detectConfirmDialog(nodes, screenSize) {
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2400;

  let confirmButton = null;
  let cancelButton = null;
  let dialogHintText = '';

  // Look for dialog / popup context keywords
  const dialogContextRe = /(确定|确认|解除拉黑|取消拉黑|移出黑名单|不再屏蔽|恢复正常|移除黑名单|Remove|Unblock)/i;

  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label || !node.bounds) continue;

    if (dialogContextRe.test(label) && label.length >= 4 && !CONFIRM_ACTION_RE.test(label)) {
      if (!dialogHintText) dialogHintText = label;
    }

    // Modal action buttons typically sit in the middle/bottom half (not header bar)
    const inDialogZone = node.bounds.top >= sh * 0.25 && node.bounds.bottom <= sh * 0.96;
    if (!inDialogZone) continue;

    // Check CANCEL first ONLY for exact cancel words (never matching "取消拉黑"!)
    if (CANCEL_ACTION_RE.test(label)) {
      if (!cancelButton || node.clickable) {
        cancelButton = { label, bounds: node.bounds, clickable: node.clickable };
      }
      continue;
    }

    // Check CONFIRM action words ("取消拉黑", "解除拉黑", "移除", "确定", etc.)
    if (CONFIRM_ACTION_RE.test(label)) {
      // Avoid confusing a full list-row button when no cancel button exists
      const isRowRightEdge = node.bounds.left > sw * 0.65 && node.bounds.height < sh * 0.08;
      if (!confirmButton || (!isRowRightEdge && node.clickable)) {
        confirmButton = { label, bounds: node.bounds, clickable: node.clickable, isRowRightEdge };
      }
    }
  }

  // A true confirmation modal normally has BOTH a confirm button AND a cancel button (or clear dialog prompt text)
  const isDialog = Boolean(confirmButton && (cancelButton || (dialogHintText && !confirmButton.isRowRightEdge)));

  return {
    isDialog,
    title: dialogHintText || null,
    confirmButton: isDialog ? confirmButton : null,
    cancelButton: isDialog ? cancelButton : null,
  };
}

function buildActionMatcher(extraActionLabels = []) {
  const labels = [...DEFAULT_ACTION_LABELS, ...extraActionLabels]
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  return (text) => {
    const t = String(text || '').trim();
    if (!t) return false;
    return labels.some((kw) => t === kw || t.toLowerCase() === kw.toLowerCase());
  };
}

function buildRowFingerprint(displayName, secondaryTexts, indexHint) {
  const basis = [displayName || '', ...(secondaryTexts || [])]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('|');
  if (!basis) {
    return `unnamed:${indexHint}`;
  }
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 12);
}

/**
 * Extract user rows on the Blacklist list screen.
 * Important: In Xiaohongshu App, the blacklist list does NOT show whether a user is deactivated;
 * we must identify each row's avatar/profile tap zone AND its right-side unblock button.
 */
function extractBlacklistRows(parsed, options = {}) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2400;
  const isActionLabel = buildActionMatcher(options.extraActionLabels);

  let hasBlacklistHeader = false;
  let headerBottom = Math.round(sh * 0.08);
  let isEmptyList = false;

  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label || !node.bounds) continue;
    if (node.bounds.top < sh * 0.16 && BLACKLIST_HEADER_RE.test(label)) {
      hasBlacklistHeader = true;
      if (node.bounds.bottom > headerBottom) headerBottom = node.bounds.bottom;
    }
    if (BLACKLIST_EMPTY_RE.test(label)) {
      isEmptyList = true;
    }
  }

  // Locate primary scrollable list container if present
  const listContainers = nodes.filter(
    (n) =>
      n.bounds &&
      n.bounds.width >= sw * 0.7 &&
      n.bounds.height >= sh * 0.3 &&
      (n.scrollable || /RecyclerView|ListView/i.test(n.className))
  );
  // Pick the deepest / largest main list container
  listContainers.sort((a, b) => b.bounds.height * b.bounds.width - a.bounds.height * a.bounds.width);
  const primaryList = listContainers[0] || null;

  let candidateContainers = [];
  if (primaryList && primaryList.children.length > 0) {
    candidateContainers = primaryList.children.filter(
      (c) =>
        c.bounds &&
        c.bounds.width >= sw * 0.7 &&
        c.bounds.height >= sh * 0.04 &&
        c.bounds.height <= sh * 0.24 &&
        c.bounds.top >= headerBottom - 10 &&
        c.bounds.bottom <= sh * 0.99
    );
  }

  // Fallback: if RecyclerView wasn't marked scrollable or hierarchy differs, infer rows by geometry
  if (candidateContainers.length === 0) {
    candidateContainers = nodes.filter(
      (n) =>
        n.bounds &&
        n.bounds.width >= sw * 0.75 &&
        n.bounds.height >= sh * 0.045 &&
        n.bounds.height <= sh * 0.18 &&
        n.bounds.top >= headerBottom &&
        n.bounds.bottom <= sh * 0.98 &&
        n.children.length >= 2 &&
        !n.scrollable
    );
    // Keep only non-overlapping outermost row candidates
    candidateContainers.sort((a, b) => a.bounds.top - b.bounds.top || a.depth - b.depth);
    const deduped = [];
    for (const c of candidateContainers) {
      const overlaps = deduped.some(
        (prev) => Math.min(prev.bounds.bottom, c.bounds.bottom) - Math.max(prev.bounds.top, c.bounds.top) > c.bounds.height * 0.5
      );
      if (!overlaps) deduped.push(c);
    }
    candidateContainers = deduped;
  }

  const rows = [];
  for (let i = 0; i < candidateContainers.length; i++) {
    const container = candidateContainers[i];
    const allDescendants = collectDescendants(container);
    const labeled = collectDescendantLabels(container);

    // Filter out footer hints like "没有更多了" / "共 X 人"
    const allTexts = labeled.map((x) => x.label);
    if (allTexts.length === 0) continue;
    if (
      allTexts.length === 1 &&
      /(没有更多|到底了|已经到底|加载中|共\s*\d+\s*(人|位)|黑名单上限|No more)/i.test(allTexts[0])
    ) {
      continue;
    }

    // Find right-side action button (移除 / 取消拉黑 / 解除拉黑 ...)
    let actionButton = null;
    for (const item of labeled) {
      if (isActionLabel(item.label) && item.node.bounds) {
        actionButton = {
          label: item.label,
          bounds: item.node.bounds,
        };
        break;
      }
    }

    // Separate user texts from action button text
    const nonButtonLabels = labeled.filter(
      (item) => !actionButton || item.node !== allDescendants.find((d) => d.bounds === actionButton.bounds) && !isActionLabel(item.label)
    );
    const displayName = nonButtonLabels[0]?.label || '';
    const secondaryTexts = nonButtonLabels.slice(1).map((x) => x.label);
    if (!displayName && !actionButton) continue;

    // Locate avatar / profile tap target (left side of row, safely away from action button!)
    const avatarNode = allDescendants.find(
      (d) =>
        d !== container &&
        d.bounds &&
        /ImageView|DraweeView|Avatar/i.test(d.className) &&
        d.bounds.left < sw * 0.3 &&
        d.bounds.width >= 40 &&
        d.bounds.width <= sw * 0.25 &&
        d.bounds.height >= 40
    );

    let profileTapPoint;
    if (avatarNode && avatarNode.bounds) {
      profileTapPoint = { x: avatarNode.bounds.cx, y: avatarNode.bounds.cy, source: 'avatar' };
    } else if (nonButtonLabels[0]?.node?.bounds) {
      const nb = nonButtonLabels[0].node.bounds;
      profileTapPoint = { x: nb.cx, y: nb.cy, source: 'nickname' };
    } else {
      const safeRight = actionButton ? actionButton.bounds.left - 24 : container.bounds.right - 24;
      profileTapPoint = {
        x: Math.round((container.bounds.left + Math.max(container.bounds.left + 80, safeRight)) / 2),
        y: container.bounds.cy,
        source: 'row-left',
      };
    }

    const rowKey = buildRowFingerprint(displayName, secondaryTexts, i);

    rows.push({
      index: rows.length,
      rowKey,
      displayName,
      secondaryTexts,
      allTexts,
      bounds: container.bounds,
      profileTapPoint,
      actionButton,
    });
  }

  // Sort top-to-bottom
  rows.sort((a, b) => a.bounds.top - b.bounds.top);
  rows.forEach((r, idx) => {
    r.index = idx;
  });

  const looksLikeBlacklistPage =
    hasBlacklistHeader ||
    isEmptyList ||
    rows.some((r) => Boolean(r.actionButton));

  return {
    isBlacklistPage: looksLikeBlacklistPage,
    hasBlacklistHeader,
    isEmptyList,
    headerBottom,
    listBounds: primaryList ? primaryList.bounds : { left: 0, top: headerBottom, right: sw, bottom: sh },
    rows,
  };
}

/**
 * Analyze a user's profile detail page after tapping their avatar/row in the blacklist.
 *
 * Confirmed real-world deactivated state from user screenshot:
 *   - Title text: "用户已注销"
 *   - Red ID text: "小红书号：(null)"
 *
 * Accuracy-first policy (strictDualSignal = true by default):
 *   - CONFIRMED_DEACTIVATED: BOTH deactivated name AND null Red ID matched.
 *   - SUSPECTED_REVIEW: only ONE signal matched (Fail-Closed, never auto-unblocked).
 *   - ACTIVE: normal profile or real Red ID present (protects against spoofed nicknames!).
 */
function analyzeProfileDetail(parsed, options = {}) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2400;
  const strictDualSignal = options.strictDualSignal !== false;

  const extraNames = (options.extraDeactivatedKeywords || [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const deactivatedNames = [...DEFAULT_DEACTIVATED_NAMES, ...extraNames];

  const risk = detectRiskControl(nodes);
  if (risk.triggered) {
    return {
      pageType: 'risk_control',
      verdict: 'HALT_RISK',
      risk,
      signals: {},
      rawTopTexts: [],
    };
  }

  // Check if we are still on the blacklist list (tap didn't navigate yet)
  const listCheck = extractBlacklistRows(parsed, options);
  if (listCheck.hasBlacklistHeader && listCheck.rows.length > 0) {
    return {
      pageType: 'blacklist_list',
      verdict: 'STILL_ON_LIST',
      signals: {},
      rawTopTexts: [],
    };
  }

  const visibleLabels = [];
  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label || !node.bounds) continue;
    visibleLabels.push({ label, node, bounds: node.bounds });
  }

  // Filter top profile header area (top 60% of screen)
  const topLabels = visibleLabels.filter((item) => item.bounds.top <= sh * 0.62);
  const rawTopTexts = topLabels.map((x) => x.label).slice(0, 20);

  if (visibleLabels.length === 0) {
    return {
      pageType: 'loading',
      verdict: 'LOADING',
      signals: {},
      rawTopTexts,
    };
  }

  // Signal A: Exact/strong deactivated account name ("用户已注销", etc.)
  let nameDeactivated = false;
  let matchedNameText = null;
  for (const item of topLabels) {
    const t = item.label.trim();
    const hit = deactivatedNames.some((kw) => t === kw || t.toLowerCase() === kw.toLowerCase());
    if (hit) {
      nameDeactivated = true;
      matchedNameText = t;
      break;
    }
  }

  // Signal B: Red ID is "(null)" / null ("小红书号：(null)") OR split across two adjacent nodes
  let redIdFound = false;
  let redIdNull = false;
  let redIdValue = null;
  let redIdRawText = null;

  for (let i = 0; i < topLabels.length; i++) {
    const item = topLabels[i];
    const m = item.label.match(RED_ID_PREFIX_RE);
    if (m) {
      redIdFound = true;
      redIdRawText = item.label;
      const val = (m[1] || '').trim();
      if (val) {
        redIdValue = val;
        if (RED_ID_NULL_VALUE_RE.test(val)) {
          redIdNull = true;
        }
      } else {
        // Check adjacent node on roughly the same horizontal line (split TextView: "小红书号：" + "(null)")
        const sibling = topLabels.find(
          (other, idx) =>
            idx !== i &&
            Math.abs(other.bounds.cy - item.bounds.cy) <= Math.max(40, item.bounds.height) &&
            other.bounds.left >= item.bounds.left
        );
        if (sibling) {
          redIdValue = sibling.label.trim();
          redIdRawText = `${item.label} ${sibling.label}`.trim();
          if (RED_ID_NULL_VALUE_RE.test(redIdValue)) {
            redIdNull = true;
          }
        }
      }
      break;
    }
  }

  // Also check standalone "(null)" in header if prefix text was omitted/iconized
  if (!redIdFound) {
    const standaloneNull = topLabels.find((item) => /^\(null\)$/i.test(item.label.trim()));
    if (standaloneNull) {
      redIdFound = true;
      redIdNull = true;
      redIdValue = standaloneNull.label.trim();
      redIdRawText = standaloneNull.label.trim();
    }
  }

  const hasRealRedId = Boolean(redIdFound && !redIdNull && redIdValue && /[0-9a-zA-Z]{4,}/.test(redIdValue));

  // Detect profile-level unblock button if directly visible on detail page
  let directUnblockButton = null;
  for (const item of visibleLabels) {
    if (/^(取消拉黑|解除拉黑|移出黑名单|移除黑名单|Unblock)$/i.test(item.label.trim())) {
      directUnblockButton = {
        label: item.label.trim(),
        bounds: item.bounds,
      };
      break;
    }
  }

  // Detect top-right more/menu button (for optional fallback)
  let topRightMenuButton = null;
  for (const node of nodes) {
    if (!node.bounds) continue;
    const desc = (node.contentDesc || '').trim();
    const inTopRight = node.bounds.top < sh * 0.14 && node.bounds.right > sw * 0.8;
    if (inTopRight && (/更多|菜单|设置|more|menu/i.test(desc) || (node.clickable && node.bounds.width <= sw * 0.16))) {
      topRightMenuButton = {
        label: desc || 'more',
        bounds: node.bounds,
      };
      if (/更多|菜单|more/i.test(desc)) break;
    }
  }

  // Determine profile presence (so we don't mistake a loading/blank screen for an active user)
  const hasProfileCues =
    redIdFound ||
    nameDeactivated ||
    Boolean(directUnblockButton) ||
    visibleLabels.some((x) => /(关注|粉丝|获赞与收藏|你已拉黑|已拉黑对方|由于对方设置|笔记|收藏|赞过)/.test(x.label));

  if (!hasProfileCues) {
    return {
      pageType: 'unknown_or_loading',
      verdict: 'LOADING',
      signals: { nameDeactivated, redIdFound, redIdNull, redIdValue, hasRealRedId },
      directUnblockButton,
      topRightMenuButton,
      rawTopTexts,
    };
  }

  let verdict = 'ACTIVE';
  let reason = 'normal_profile';

  if (nameDeactivated && redIdNull) {
    verdict = 'CONFIRMED_DEACTIVATED';
    reason = 'dual_signal_deactivated_name_and_null_red_id';
  } else if (nameDeactivated && hasRealRedId) {
    // Crucial anti-spoof safeguard: user renamed themselves "用户已注销" but still has a real Red ID!
    verdict = 'ACTIVE';
    reason = 'spoofed_name_blocked_by_real_red_id';
  } else if (nameDeactivated && !redIdFound) {
    verdict = strictDualSignal ? 'SUSPECTED_REVIEW' : 'CONFIRMED_DEACTIVATED';
    reason = strictDualSignal ? 'name_only_missing_red_id_signal' : 'deactivated_name_only';
  } else if (!nameDeactivated && redIdNull) {
    verdict = 'SUSPECTED_REVIEW';
    reason = 'null_red_id_without_deactivated_name';
  }

  return {
    pageType: 'profile_detail',
    verdict,
    reason,
    signals: {
      nameDeactivated,
      matchedNameText,
      redIdFound,
      redIdNull,
      redIdValue,
      redIdRawText,
      hasRealRedId,
    },
    directUnblockButton,
    topRightMenuButton,
    rawTopTexts,
  };
}

module.exports = {
  DEFAULT_DEACTIVATED_NAMES,
  DEFAULT_ACTION_LABELS,
  parseBounds,
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
};
