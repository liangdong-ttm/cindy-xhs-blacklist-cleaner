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
const RED_ID_NULL_VALUE_RE = /^([(（]\s*null\s*[)）]|null|none|undefined|无|空|-+)$/i;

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
      checkable: attrs.checkable === 'true',
      checked: attrs.checked === 'true',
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
      height: maxBottom || 2340,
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
        return { triggered: true, matchedText: label, pattern: String(pattern) };
      }
    }
  }
  return { triggered: false, matchedText: null, pattern: null };
}

function detectConfirmDialog(nodes, screenSize) {
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2340;
  let confirmButton = null;
  let cancelButton = null;
  let dialogHintText = '';
  const dialogContextRe = /(确定|确认|解除拉黑|取消拉黑|移出黑名单|不再屏蔽|恢复正常|移除黑名单|Remove|Unblock)/i;

  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label || !node.bounds) continue;

    if (dialogContextRe.test(label) && label.length >= 4 && !CONFIRM_ACTION_RE.test(label)) {
      if (!dialogHintText) dialogHintText = label;
    }

    const inDialogZone = node.bounds.top >= sh * 0.2 && node.bounds.bottom <= sh;
    if (!inDialogZone) continue;

    if (CANCEL_ACTION_RE.test(label)) {
      if (!cancelButton || node.clickable) {
        cancelButton = { label, bounds: node.bounds, clickable: node.clickable };
      }
      continue;
    }

    if (CONFIRM_ACTION_RE.test(label)) {
      const isRowRightEdge = node.bounds.left > sw * 0.65 && node.bounds.height < sh * 0.08;
      if (!confirmButton || (!isRowRightEdge && node.clickable)) {
        confirmButton = { label, bounds: node.bounds, clickable: node.clickable, isRowRightEdge };
      }
    }
  }

  const isDialog = Boolean(confirmButton && (cancelButton || (dialogHintText && !confirmButton.isRowRightEdge)));
  return {
    isDialog,
    title: dialogHintText || null,
    confirmButton: isDialog ? confirmButton : null,
    cancelButton: isDialog ? cancelButton : null,
  };
}

function buildRowFingerprint(displayName, secondaryTexts, duplicateOrdinal) {
  const basis = [displayName || '', ...(secondaryTexts || [])]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('|');
  const suffix = duplicateOrdinal > 0 ? `#${duplicateOrdinal}` : '';
  const raw = (basis || 'unnamed') + suffix;
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

function isDeactivatedNameText(text, extraNames = []) {
  const t = String(text || '').trim();
  if (!t) return false;
  const list = [...DEFAULT_DEACTIVATED_NAMES, ...extraNames];
  return list.some((kw) => t === kw || t.toLowerCase() === kw.toLowerCase());
}

/**
 * Step 1: Parse the Blacklist list page (observed in real screen recording):
 * - Header: "黑名单"
 * - Rows: avatar + nickname ONLY (no inline remove button on modern Xiaohongshu!)
 * - Some deactivated rows display "用户已注销" right in the list, while others may show old nicknames.
 */
function extractBlacklistRows(parsed, options = {}) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2340;
  const extraNames = options.extraDeactivatedKeywords || [];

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

  // Ensure this isn't the Chat Settings page (which has "加入黑名单" + "清空聊天记录")
  const hasChatSettingsCue = nodes.some((n) => /^(清空聊天记录|加入黑名单)$/.test(getNodeLabel(n)));
  if (hasChatSettingsCue && !hasBlacklistHeader) {
    return {
      isBlacklistPage: false,
      hasBlacklistHeader: false,
      isEmptyList: false,
      headerBottom,
      listBounds: { left: 0, top: headerBottom, right: sw, bottom: sh },
      rows: [],
    };
  }

  const listContainers = nodes.filter(
    (n) =>
      n.bounds &&
      n.bounds.width >= sw * 0.7 &&
      n.bounds.height >= sh * 0.3 &&
      (n.scrollable || /RecyclerView|ListView/i.test(n.className))
  );
  listContainers.sort((a, b) => b.bounds.height * b.bounds.width - a.bounds.height * a.bounds.width);
  const primaryList = listContainers[0] || null;

  let candidateContainers = [];
  if (primaryList && primaryList.children.length > 0) {
    candidateContainers = primaryList.children.filter(
      (c) =>
        c.bounds &&
        c.bounds.width >= sw * 0.7 &&
        c.bounds.height >= sh * 0.04 &&
        c.bounds.height <= sh * 0.18 &&
        c.bounds.top >= headerBottom - 15 &&
        c.bounds.bottom <= sh * 0.99
    );
  }

  if (candidateContainers.length === 0) {
    candidateContainers = nodes.filter(
      (n) =>
        n.bounds &&
        n.bounds.width >= sw * 0.75 &&
        n.bounds.height >= sh * 0.042 &&
        n.bounds.height <= sh * 0.16 &&
        n.bounds.top >= headerBottom &&
        n.bounds.bottom <= sh * 0.98 &&
        n.children.length >= 1 &&
        !n.scrollable
    );
    candidateContainers.sort((a, b) => a.bounds.top - b.bounds.top || a.depth - b.depth);
    const deduped = [];
    for (const c of candidateContainers) {
      const overlaps = deduped.some(
        (prev) =>
          Math.min(prev.bounds.bottom, c.bounds.bottom) - Math.max(prev.bounds.top, c.bounds.top) >
          c.bounds.height * 0.5
      );
      if (!overlaps) deduped.push(c);
    }
    candidateContainers = deduped;
  }

  const rows = [];
  const nameCountsOnScreen = new Map();

  for (let i = 0; i < candidateContainers.length; i++) {
    const container = candidateContainers[i];
    const allDescendants = collectDescendants(container);
    const labeled = collectDescendantLabels(container);
    const allTexts = labeled.map((x) => x.label);
    if (allTexts.length === 0) continue;

    if (
      allTexts.length === 1 &&
      /(没有更多|到底了|已经到底|加载中|共\s*\d+\s*(人|位)|黑名单上限|No more)/i.test(allTexts[0])
    ) {
      continue;
    }

    // Optional legacy inline action button if a specific XHS version still shows one
    let actionButton = null;
    for (const item of labeled) {
      if (/^(移除|移出|取消拉黑|解除拉黑|Remove|Unblock)$/i.test(item.label) && item.node.bounds) {
        actionButton = { label: item.label, bounds: item.node.bounds };
        break;
      }
    }

    const nonButtonLabels = labeled.filter((item) => !actionButton || item.label !== actionButton.label);
    const displayName = nonButtonLabels[0]?.label || '';
    const secondaryTexts = nonButtonLabels.slice(1).map((x) => x.label);
    if (!displayName) continue;

    const avatarNode = allDescendants.find(
      (d) =>
        d !== container &&
        d.bounds &&
        /ImageView|DraweeView|Avatar/i.test(d.className) &&
        d.bounds.left < sw * 0.3 &&
        d.bounds.width >= 36 &&
        d.bounds.width <= sw * 0.25 &&
        d.bounds.height >= 36
    );

    let profileTapPoint;
    if (avatarNode && avatarNode.bounds) {
      profileTapPoint = { x: avatarNode.bounds.cx, y: avatarNode.bounds.cy, source: 'avatar' };
    } else if (nonButtonLabels[0]?.node?.bounds) {
      const nb = nonButtonLabels[0].node.bounds;
      profileTapPoint = { x: nb.cx, y: nb.cy, source: 'nickname' };
    } else {
      profileTapPoint = {
        x: Math.round(container.bounds.left + container.bounds.width * 0.35),
        y: container.bounds.cy,
        source: 'row-left',
      };
    }

    const dupCount = nameCountsOnScreen.get(displayName) || 0;
    nameCountsOnScreen.set(displayName, dupCount + 1);
    const rowKey = buildRowFingerprint(displayName, secondaryTexts, dupCount);

    rows.push({
      index: rows.length,
      rowKey,
      displayName,
      secondaryTexts,
      allTexts,
      listLooksDeactivated: isDeactivatedNameText(displayName, extraNames),
      bounds: container.bounds,
      profileTapPoint,
      actionButton,
    });
  }

  rows.sort((a, b) => a.bounds.top - b.bounds.top);
  rows.forEach((r, idx) => {
    r.index = idx;
  });

  const isBlacklistPage = hasBlacklistHeader || isEmptyList;

  return {
    isBlacklistPage,
    hasBlacklistHeader,
    isEmptyList,
    headerBottom,
    listBounds: primaryList ? primaryList.bounds : { left: 0, top: headerBottom, right: sw, bottom: sh },
    rows,
  };
}

/**
 * Step 2: Analyze User Profile Detail page (observed in real screen recording kf_02):
 * - Deactivated user shows:
 *   - Title: "用户已注销"
 *   - Red ID: "小红书号：(null)"
 *   - Stats: "0 关注", "0 粉丝", "0 获赞与收藏"
 *   - Action bar: "关注" | "发私信" | (add icon)
 * - IMPORTANT: Top-right "..." menu on deactivated profile ONLY shows "拉黑" (XHS bug!),
 *   so to unblock a deactivated user we MUST tap "发私信" -> Chat -> "..." -> toggle "加入黑名单" OFF!
 */
function analyzeProfileDetail(parsed, options = {}) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2340;
  const strictDualSignal = options.strictDualSignal !== false;
  const extraNames = options.extraDeactivatedKeywords || [];

  const risk = detectRiskControl(nodes);
  if (risk.triggered) {
    return { pageType: 'risk_control', verdict: 'HALT_RISK', risk, signals: {}, rawTopTexts: [] };
  }

  // Distinguish Blacklist list, Chat page, and Chat Settings page cleanly
  const listCheck = extractBlacklistRows(parsed, options);
  if (listCheck.hasBlacklistHeader && listCheck.rows.length > 0) {
    return { pageType: 'blacklist_list', verdict: 'STILL_ON_LIST', signals: {}, rawTopTexts: [] };
  }
  if (analyzeChatSettingsPage(parsed).isChatSettingsPage) {
    return { pageType: 'chat_settings', verdict: 'OTHER_PAGE', signals: {}, rawTopTexts: [] };
  }
  if (analyzeChatPage(parsed).isChatPage) {
    return { pageType: 'chat_page', verdict: 'OTHER_PAGE', signals: {}, rawTopTexts: [] };
  }

  const visibleLabels = [];
  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label || !node.bounds) continue;
    visibleLabels.push({ label, node, bounds: node.bounds });
  }

  const topLabels = visibleLabels.filter((item) => item.bounds.top <= sh * 0.62);
  const rawTopTexts = topLabels.map((x) => x.label).slice(0, 20);

  if (visibleLabels.length === 0) {
    return { pageType: 'loading', verdict: 'LOADING', signals: {}, rawTopTexts };
  }

  // Signal A: Deactivated name ("用户已注销")
  let nameDeactivated = false;
  let matchedNameText = null;
  for (const item of topLabels) {
    if (isDeactivatedNameText(item.label, extraNames)) {
      nameDeactivated = true;
      matchedNameText = item.label.trim();
      break;
    }
  }

  // Signal B: Red ID "(null)" ("小红书号：(null)" or split across 2 adjacent nodes)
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
        if (RED_ID_NULL_VALUE_RE.test(val)) redIdNull = true;
      } else {
        const sibling = topLabels.find(
          (other, idx) =>
            idx !== i &&
            Math.abs(other.bounds.cy - item.bounds.cy) <= Math.max(40, item.bounds.height) &&
            other.bounds.left >= item.bounds.left
        );
        if (sibling) {
          redIdValue = sibling.label.trim();
          redIdRawText = `${item.label} ${sibling.label}`.trim();
          if (RED_ID_NULL_VALUE_RE.test(redIdValue)) redIdNull = true;
        }
      }
      break;
    }
  }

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

  // Locate "发私信" button (key entry to Chat -> Chat Settings -> Blacklist switch!)
  let messageButton = null;
  for (const item of visibleLabels) {
    if (/^(发私信|私信|发消息|Message)$/i.test(item.label.trim())) {
      messageButton = { label: item.label.trim(), bounds: item.bounds };
      break;
    }
  }

  // Optional direct unblock button if present on non-bugged profiles
  let directUnblockButton = null;
  for (const item of visibleLabels) {
    if (/^(取消拉黑|解除拉黑|移出黑名单|移除黑名单|Unblock)$/i.test(item.label.trim())) {
      directUnblockButton = { label: item.label.trim(), bounds: item.bounds };
      break;
    }
  }

  // Compute header crop rect (top of screen down to action bar / notes tab) for crisp report evidence screenshot
  const headerBottomY = messageButton
    ? Math.min(sh, messageButton.bounds.bottom + 90)
    : Math.round(sh * 0.44);
  const headerCropRect = { left: 0, top: 0, right: sw, bottom: headerBottomY };

  const hasProfileCues =
    redIdFound ||
    nameDeactivated ||
    Boolean(messageButton) ||
    Boolean(directUnblockButton) ||
    visibleLabels.some((x) => /(关注|粉丝|获赞与收藏|TA还没有发布笔记|你已拉黑|已拉黑对方|由于对方设置)/.test(x.label));

  if (!hasProfileCues) {
    return {
      pageType: 'unknown_or_loading',
      verdict: 'LOADING',
      signals: { nameDeactivated, redIdFound, redIdNull, redIdValue, hasRealRedId },
      messageButton,
      directUnblockButton,
      headerCropRect,
      rawTopTexts,
    };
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
    messageButton,
    directUnblockButton,
    headerCropRect,
    rawTopTexts,
  };
}

/**
 * Step 3: Analyze Private Chat page (observed in real screen recording kf_05):
 * - Shows chat input ("请友善发言..." / EditText) or "打个招呼吧~" / "只能发送1条消息"
 * - Top-right "..." button opens Chat Settings page.
 */
function analyzeChatPage(parsed) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2340;

  let hasChatCue = false;
  let hasBottomInput = false;
  let topRightMoreButton = null;

  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (/(请友善发言|发消息|打个招呼|只能发送1条消息|发送消息)/.test(label)) {
      hasChatCue = true;
    }
    if (/EditText/i.test(node.className) && node.bounds && node.bounds.top > sh * 0.75) {
      hasBottomInput = true;
    }
    if (node.bounds && node.bounds.top < sh * 0.15 && node.bounds.right > sw * 0.8) {
      const desc = (node.contentDesc || '').trim();
      const text = (node.text || '').trim();
      const isMoreDesc = /更多|设置|聊天设置|菜单|more|setting/i.test(desc) || text === '...' || text === '···';
      if (isMoreDesc || (node.clickable && node.bounds.width <= sw * 0.18 && node.bounds.height <= sh * 0.1)) {
        if (!topRightMoreButton || isMoreDesc) {
          topRightMoreButton = { label: desc || text || 'more', bounds: node.bounds, exact: isMoreDesc };
        }
      }
    }
  }

  // Fallback tap coordinate for top-right "..." if icon node wasn't labeled clickable cleanly
  if ((hasChatCue || hasBottomInput) && !topRightMoreButton) {
    topRightMoreButton = {
      label: 'top_right_fallback',
      bounds: {
        left: Math.round(sw * 0.88),
        top: Math.round(sh * 0.06),
        right: Math.round(sw * 0.98),
        bottom: Math.round(sh * 0.12),
        cx: Math.round(sw * 0.93),
        cy: Math.round(sh * 0.09),
      },
      fallback: true,
    };
  }

  return {
    isChatPage: Boolean(hasChatCue || hasBottomInput),
    topRightMoreButton,
  };
}

/**
 * Step 4 & 5: Analyze Chat Settings page (observed in real screen recording kf_06 & tail_t10.0s):
 * - Contains row "加入黑名单" with a toggle switch on the right (RED/ON -> tap -> GREY/OFF + Toast "已解除拉黑")
 * - Also contains "举报" and "清空聊天记录"
 */
function analyzeChatSettingsPage(parsed) {
  const { nodes, screenSize } = parsed;
  const sw = screenSize.width || 1080;
  const sh = screenSize.height || 2340;

  let blacklistLabelNode = null;
  let hasClearChatLabel = false;
  let hasReportLabel = false;
  let unblockedToastVisible = false;

  for (const node of nodes) {
    const label = getNodeLabel(node);
    if (!label) continue;
    if (/^(加入黑名单|拉黑|移出黑名单|Add to Blacklist|Block)$/i.test(label) && node.bounds) {
      blacklistLabelNode = node;
    }
    if (/^清空聊天记录$/i.test(label)) hasClearChatLabel = true;
    if (/^举报$/i.test(label)) hasReportLabel = true;
    if (/已解除拉黑|已移出黑名单|已取消拉黑/.test(label)) unblockedToastVisible = true;
  }

  const isChatSettingsPage = Boolean(blacklistLabelNode && (hasClearChatLabel || hasReportLabel));
  if (!isChatSettingsPage) {
    return {
      isChatSettingsPage: false,
      blacklistSwitch: null,
      unblockedToastVisible,
    };
  }

  // Find the Switch / CheckBox / right-side clickable toggle aligned horizontally with "加入黑名单"
  const rowCy = blacklistLabelNode.bounds.cy;
  const rowTol = Math.max(70, blacklistLabelNode.bounds.height * 1.4);

  let switchNode = null;
  for (const node of nodes) {
    if (!node.bounds || node === blacklistLabelNode) continue;
    if (Math.abs(node.bounds.cy - rowCy) > rowTol) continue;
    if (node.bounds.left < sw * 0.65) continue;

    const isSwitchClass = /Switch|CheckBox|ToggleButton/i.test(node.className) || node.checkable;
    if (isSwitchClass) {
      switchNode = node;
      break;
    }
    if (node.clickable && node.bounds.width <= sw * 0.28 && node.bounds.height <= sh * 0.1) {
      switchNode = node;
    }
  }

  const blacklistSwitch = switchNode
    ? {
        className: switchNode.className,
        checkable: switchNode.checkable,
        checked: switchNode.checked,
        bounds: switchNode.bounds,
        source: 'node',
      }
    : {
        className: 'fallback',
        checkable: false,
        checked: null,
        bounds: {
          left: Math.round(sw * 0.8),
          top: Math.max(0, rowCy - 35),
          right: Math.round(sw * 0.94),
          bottom: Math.min(sh, rowCy + 35),
          cx: Math.round(sw * 0.87),
          cy: rowCy,
        },
        source: 'row-right-fallback',
      };

  return {
    isChatSettingsPage: true,
    blacklistLabelBounds: blacklistLabelNode.bounds,
    blacklistSwitch,
    unblockedToastVisible,
  };
}

module.exports = {
  DEFAULT_DEACTIVATED_NAMES,
  parseBounds,
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
  analyzeChatPage,
  analyzeChatSettingsPage,
};
