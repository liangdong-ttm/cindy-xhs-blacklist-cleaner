'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  sanitizeAxControls,
  parseMacBlacklistRows,
  parseMacProfileDetail,
  parseMacChatPage,
  parseMacChatSettings,
  detectMacXiaohongshuPage,
} = require('../node/mac-app.cjs');
const { createMacAppRunner } = require('../node/mac-app-runner.cjs');

function ax(role, desc, relX, relY, relW = 0.2, relH = 0.03, value = '') {
  return {
    role,
    title: '',
    value,
    desc,
    text: desc,
    absX: 1000 + relX * 700,
    absY: 200 + relY * 800,
    absW: relW * 700,
    absH: relH * 800,
    absCx: 1000 + (relX + relW / 2) * 700,
    absCy: 200 + (relY + relH / 2) * 800,
    relLeft: relX,
    relTop: relY,
    relRight: relX + relW,
    relBottom: relY + relH,
    relCx: relX + relW / 2,
    relCy: relY + relH / 2,
  };
}

test('parseMacBlacklistRows reads exact AX list rows regardless of window size', () => {
  const nodes = [
    ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
    ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
    ax('AXStaticText', '小米汽车｜上海大宁国际店', 0.08, 0.14, 0.3, 0.02),
    ax('AXStaticText', '用户已注销', 0.08, 0.22, 0.15, 0.02),
  ];
  const parsed = parseMacBlacklistRows(nodes);
  assert.equal(parsed.isBlacklistPage, true);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].displayName, '小米汽车｜上海大宁国际店');
  assert.equal(parsed.rows[0].listLooksDeactivated, false);
  assert.equal(parsed.rows[1].displayName, '用户已注销');
  assert.equal(parsed.rows[1].listLooksDeactivated, true);
});

test('parseMacProfileDetail confirms dual signal and locates 私信 button', () => {
  const nodes = [
    ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
    ax('AXButton', '用户已注销', 0.12, 0.14, 0.12, 0.03),
    ax('AXGenericElement', '小红书号：(null)', 0.12, 0.18, 0.12, 0.02),
    ax('AXButton', '关注', 0.80, 0.24, 0.08, 0.03),
    ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
  ];
  const prof = parseMacProfileDetail(nodes);
  assert.equal(prof.pageType, 'profile_detail');
  assert.equal(prof.verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(prof.signals.redIdNull, true);
  assert.equal(prof.messageButton?.label, '私信');
  assert.equal(prof.directUnblockButton, null);
});

test('parseMacChatPage and parseMacChatSettings detect icon message more & AXCheckBox value 1 -> 0', () => {
  const chat = parseMacChatPage([
    ax('AXButton', 'navi back', 0.02, 0.07, 0.04, 0.03),
    ax('AXButton', 'icon message more', 0.92, 0.07, 0.05, 0.04),
    ax('AXStaticText', '对方关注或回复你之前，只能发送1条消息', 0.05, 0.12, 0.9, 0.04),
  ]);
  assert.equal(chat.isChatPage, true);
  assert.equal(chat.moreButton?.label, 'icon message more');

  const csOn = parseMacChatSettings([
    ax('AXStaticText', '加入黑名单', 0.05, 0.30, 0.6, 0.04),
    ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, '1'),
    ax('AXStaticText', '清空聊天记录', 0.05, 0.42, 0.6, 0.04),
  ]);
  assert.equal(csOn.isChatSettingsPage, true);
  assert.equal(csOn.switchChecked, true);

  const csOff = parseMacChatSettings([
    ax('AXStaticText', '加入黑名单', 0.05, 0.30, 0.6, 0.04),
    ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, '0'),
    ax('AXStaticText', '清空聊天记录', 0.05, 0.42, 0.6, 0.04),
  ]);
  assert.equal(csOff.isChatSettingsPage, true);
  assert.equal(csOff.switchChecked, false);
});

test('createMacAppRunner precheck mode strictly extracts deactivated data with ZERO unblocks & auto-navigates from Privacy Settings', async () => {
  let screen = 'privacy';
  let switchToggled = false;

  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'privacy') {
        return {
          ok: true,
          backend: 'ax+sck',
          axMs: 4,
          captureMs: 20,
          nodes: [
            ax('AXStaticText', '隐私设置', 0.45, 0.07, 0.1, 0.02),
            ax('AXGenericElement', '黑名单', 0.05, 0.42, 0.9, 0.05),
          ],
          screenshotDataUrl: 'data:image/jpeg;base64,AA==',
        };
      }
      if (screen === 'blacklist') {
        return {
          ok: true,
          backend: 'ax+sck',
          axMs: 5,
          captureMs: 22,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
            ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
            ax('AXStaticText', '普通账号', 0.08, 0.15, 0.2, 0.02),
            ax('AXStaticText', '用户已注销', 0.08, 0.25, 0.2, 0.02),
          ],
          screenshotDataUrl: 'data:image/jpeg;base64,AA==',
        };
      }
      return {
        ok: true,
        backend: 'ax+sck',
        axMs: 5,
        captureMs: 22,
        nodes: [
          ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
          ax('AXButton', '用户已注销', 0.12, 0.14, 0.15, 0.03),
          ax('AXGenericElement', '小红书号：(null)', 0.12, 0.18, 0.2, 0.02),
          ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
        ],
        screenshotDataUrl: 'data:image/jpeg;base64,AA==',
      };
    },
    async clickAbs(x, y) {
      if (screen === 'privacy') { screen = 'blacklist'; return { ok: true }; }
      if (screen === 'blacklist') { screen = 'profile'; return { ok: true }; }
      if (screen === 'profile' && x < 1060) { screen = 'blacklist'; return { ok: true }; }
      switchToggled = true;
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll() { return { ok: true }; },
  };

  assert.equal(
    detectMacXiaohongshuPage([ax('AXStaticText', '隐私设置', 0.45, 0.07, 0.1, 0.02), ax('AXGenericElement', '黑名单', 0.05, 0.42, 0.9, 0.05)]).page,
    'privacy_settings'
  );

  const runner = createMacAppRunner(mockClient, { sleep: async () => {} });
  const job = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', maxInspect: 10, verifyProfilesInPrecheck: true });
  assert.equal(job.status, 'completed');
  assert.equal(job.readOnlyPrecheck, true);
  assert.equal(job.stats.deactivated, 1);
  assert.equal(job.stats.unblocked, 0);
  assert.equal(switchToggled, false);
  assert.equal(job.items[0].verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(job.items[0].actionTaken, 'pending_review');
});

test('Issue #1: parseMacProfileDetail never misclassifies own Me page, and runner auto-navigates Home -> Me -> Settings -> Privacy -> Blacklist', async () => {
  const meNodes = [
    ax('AXButton', '菜单', 0.02, 0.08, 0.03, 0.03),
    ax('AXStaticText', '测试本人账号', 0.14, 0.14, 0.2, 0.03),
    ax('AXGenericElement', '小红书号：99887766', 0.14, 0.18, 0.2, 0.02),
    ax('AXButton', '编辑资料', 0.82, 0.30, 0.10, 0.03),
    ax('AXButton', '设置', 0.94, 0.30, 0.04, 0.03),
    ax('AXGroup', '标签页栏', 0.0, 0.95, 1.0, 0.05),
    ax('AXButton', '', 0.05, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.25, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.65, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.85, 0.95, 0.10, 0.04),
  ];
  const profCheck = parseMacProfileDetail(meNodes);
  assert.equal(profCheck.pageType, 'me_tab');
  assert.equal(profCheck.verdict, 'OWN_PROFILE');

  const homeNodes = [
    ax('AXStaticText', '发现', 0.44, 0.06, 0.08, 0.03),
    ax('AXStaticText', '推荐笔记标题', 0.10, 0.20, 0.30, 0.03),
    ax('AXGroup', '标签页栏', 0.0, 0.95, 1.0, 0.05),
    ax('AXButton', '', 0.05, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.25, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.65, 0.95, 0.10, 0.04),
    ax('AXButton', '', 0.85, 0.95, 0.10, 0.04),
  ];
  const homeDet = detectMacXiaohongshuPage(homeNodes);
  assert.equal(homeDet.page, 'main_tab_other');
  assert.equal(homeDet.action, 'click');
  assert.ok(homeDet.relTap.x > 0.85);

  const meDet = detectMacXiaohongshuPage(meNodes);
  assert.equal(meDet.page, 'me_tab');
  assert.equal(meDet.action, 'click');
  assert.match(meDet.label, /设置/);

  let screen = 'home';
  const trace = [];
  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'home') return { ok: true, nodes: homeNodes };
      if (screen === 'me') return { ok: true, nodes: meNodes };
      if (screen === 'settings') {
        return {
          ok: true,
          nodes: [
            ax('AXStaticText', '设置', 0.46, 0.06, 0.08, 0.02),
            ax('AXButton', '隐私设置', 0.05, 0.32, 0.9, 0.05),
          ],
        };
      }
      if (screen === 'privacy') {
        return {
          ok: true,
          nodes: [
            ax('AXStaticText', '隐私设置', 0.45, 0.06, 0.10, 0.02),
            ax('AXGenericElement', '黑名单', 0.05, 0.42, 0.9, 0.05),
          ],
        };
      }
      return {
        ok: true,
        nodes: [
          ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
          ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
          ax('AXStaticText', '正常用户A', 0.08, 0.15, 0.2, 0.02),
        ],
      };
    },
    async clickAbs(x, y) {
      trace.push({ from: screen, x: Math.round(x), y: Math.round(y) });
      if (screen === 'home' && x > 1550 && y > 900) screen = 'me';
      else if (screen === 'me' && x > 1600 && y > 400 && y < 500) screen = 'settings';
      else if (screen === 'settings') screen = 'privacy';
      else if (screen === 'privacy') screen = 'blacklist';
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll() { return { ok: true }; },
  };

  const runner = createMacAppRunner(mockClient, { sleep: async () => {} });
  const job = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', maxInspect: 5 });
  assert.equal(job.status, 'completed');
  assert.equal(job.stopReason, 'END_OF_LIST');
  assert.deepEqual(trace.map((t) => t.from), ['home', 'me', 'settings', 'privacy']);
  assert.equal(job.stats.listedTotal, 1);
});

test('Issue #2 + Comment: cross-screen duplicate 用户已注销 get distinct context rowKeys, bottom-start delete_selected auto-rewinds to top, unblocks only selected, and reports SELECTED_TARGET_NOT_FOUND', async () => {
  // Backing list with 3 distinct deactivated accounts across multiple screens (including 2 consecutive under 正常乙)
  const listData = [
    { id: 'u1', name: '正常甲', deactivated: false },
    { id: 'd1', name: '用户已注销', deactivated: true },
    { id: 'u2', name: '正常中转1', deactivated: false },
    { id: 'u3', name: '正常中转2', deactivated: false },
    { id: 'u4', name: '正常乙', deactivated: false },
    { id: 'd2', name: '用户已注销', deactivated: true },
    { id: 'd3', name: '用户已注销', deactivated: true },
    { id: 'u5', name: '正常丙', deactivated: false },
    { id: 'u6', name: '正常丁', deactivated: false },
  ];

  const removedIds = new Set();
  const pageSize = 4;
  let viewportStart = 0;
  let screen = 'blacklist';
  let activeUser = null;
  let switchOn = true;

  function visibleList() {
    const alive = listData.filter((u) => !removedIds.has(u.id));
    const maxStart = Math.max(0, alive.length - pageSize);
    viewportStart = Math.max(0, Math.min(viewportStart, maxStart));
    return alive.slice(viewportStart, viewportStart + pageSize);
  }

  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'blacklist') {
        const rows = visibleList();
        const nodes = [
          ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
          ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
          ...rows.map((u, i) => ax('AXStaticText', u.name, 0.08, 0.16 + i * 0.15, 0.25, 0.03)),
        ];
        return { ok: true, nodes };
      }
      if (screen === 'profile') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', activeUser.name, 0.12, 0.14, 0.15, 0.03),
            ax('AXGenericElement', activeUser.deactivated ? '小红书号：(null)' : '小红书号：123456', 0.12, 0.18, 0.2, 0.02),
            ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
          ],
        };
      }
      if (screen === 'chat') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', 'icon message more', 0.92, 0.06, 0.05, 0.04),
            ax('AXStaticText', '只能发送1条消息', 0.05, 0.12, 0.8, 0.03),
          ],
        };
      }
      return {
        ok: true,
        nodes: [
          ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
          ax('AXStaticText', '加入黑名单', 0.05, 0.30, 0.6, 0.04),
          ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, switchOn ? '1' : '0'),
          ax('AXStaticText', '清空聊天记录', 0.05, 0.42, 0.6, 0.04),
        ],
      };
    },
    async clickAbs(x, y) {
      if (screen === 'blacklist') {
        const relY = (y - 200) / 800;
        const rows = visibleList();
        const idx = rows.findIndex((_, i) => Math.abs(relY - (0.16 + i * 0.15 + 0.015)) < 0.05);
        if (idx >= 0) {
          activeUser = rows[idx];
          switchOn = true;
          screen = 'profile';
        }
      } else if (screen === 'profile') {
        if (x < 1080) screen = 'blacklist';
        else screen = 'chat';
      } else if (screen === 'chat') {
        if (x < 1080) screen = 'profile';
        else screen = 'chat_settings';
      } else if (screen === 'chat_settings') {
        if (x < 1080) screen = 'chat';
        else {
          switchOn = false;
          removedIds.add(activeUser.id);
        }
      }
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll(lines) {
      if (lines < 0) viewportStart += 2;
      else if (lines > 0) viewportStart = Math.max(0, viewportStart - 4);
      return { ok: true };
    },
  };

  const runner = createMacAppRunner(mockClient, { sleep: async () => {}, rng: () => 0.1 });

  // 1) Precheck across all screens -> Phase 1 finds 3 DISTINCT rowKeys for d1, d2, d3, and Phase 2 confirms all 3 via dual-signal!
  const preJob = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', maxInspect: 20 });
  assert.equal(preJob.status, 'completed');
  assert.equal(preJob.stats.deactivated, 3);
  assert.equal(preJob.stats.checked, 3);
  assert.equal(preJob.stats.unblocked, 0);
  const deactItems = preJob.items.filter((it) => it.verdict === 'CONFIRMED_DEACTIVATED');
  assert.equal(deactItems.length, 3);
  const uniqueKeys = new Set(deactItems.map((it) => it.rowKey));
  assert.equal(uniqueKeys.size, 3);
  assert.match(deactItems[0].locationHint, /位于「正常甲」下方/);
  assert.match(deactItems[1].locationHint, /位于「正常乙」下方/);
  assert.match(deactItems[2].locationHint, /位于「正常乙」下方第 2 条/);

  // Simulate user scrolled to the BOTTOM of the list (just like real colleague's Issue #2!)
  viewportStart = 3;
  assert.ok(viewportStart > 0);

  // 2) Select ONLY d1 (top of list) while viewport is STILL at bottom -> must auto-rewind to top and unblock ONLY d1!
  const targetD1 = deactItems[0];
  const delOneJob = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: [targetD1.rowKey],
    selectedItems: [{ rowKey: targetD1.rowKey, displayName: targetD1.displayName, anchor: targetD1.anchor }],
    batchRemoveLimit: 5,
  });
  assert.equal(delOneJob.status, 'completed');
  assert.equal(delOneJob.stopReason, 'ALL_SELECTED_DELETED');
  assert.equal(delOneJob.stats.unblocked, 1);
  assert.equal(removedIds.has('d1'), true);
  assert.equal(removedIds.has('d2'), false);
  assert.equal(removedIds.has('d3'), false);

  // 3) Select BOTH consecutive d2 & d3 under 正常乙 -> must unblock both safely!
  const targetD2 = deactItems[1];
  const targetD3 = deactItems[2];
  const delPairJob = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: [targetD2.rowKey, targetD3.rowKey],
    selectedItems: [
      { rowKey: targetD2.rowKey, displayName: targetD2.displayName, anchor: targetD2.anchor },
      { rowKey: targetD3.rowKey, displayName: targetD3.displayName, anchor: targetD3.anchor },
    ],
    batchRemoveLimit: 5,
  });
  assert.equal(delPairJob.status, 'completed');
  assert.equal(delPairJob.stopReason, 'ALL_SELECTED_DELETED');
  assert.equal(delPairJob.stats.unblocked, 2);
  assert.equal(removedIds.has('d2'), true);
  assert.equal(removedIds.has('d3'), true);

  // 4) Nonexistent selectedRowKey -> must NOT silently return END_OF_LIST with 0 listed; must report SELECTED_TARGET_NOT_FOUND
  const missJob = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: ['nonexistent_anchor_key'],
    batchRemoveLimit: 5,
  });
  assert.equal(missJob.status, 'stopped');
  assert.equal(missJob.stopReason, 'SELECTED_TARGET_NOT_FOUND');
  assert.ok(missJob.stats.listedTotal > 0);
  assert.equal(missJob.stats.unblocked, 0);
});

test('v1.8.0: sanitizeAxControls redacts private user nicknames while keeping whitelisted UI controls', () => {
  const nodes = [
    ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
    ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
    ax('AXButton', '张小红私密好友昵称', 0.08, 0.16, 0.3, 0.03),
    ax('AXButton', '设置', 0.94, 0.30, 0.04, 0.03),
    ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, '1'),
    ax('AXStaticText', '普通隐私文案不应出现', 0.08, 0.50, 0.4, 0.03),
  ];
  const sanitized = sanitizeAxControls(nodes);
  assert.equal(sanitized.some((c) => c.label === '黑名单'), true);
  assert.equal(sanitized.some((c) => c.label === '设置'), true);
  assert.equal(sanitized.some((c) => c.label === '加入黑名单' && c.value === '1'), true);
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('张小红'), false);
  assert.equal(serialized.includes('普通隐私'), false);
  assert.equal(sanitized.some((c) => c.label === '<redacted len=9>'), true);
});

test('v1.8.0: navigateToBlacklist stops quickly on stalled unknown page and unblock halts on TARGET_STALLED_OR_CAPTCHA', async () => {
  // 1) Stuck on unknown modal/login page -> stops quickly after 2 unchanged checks instead of clicking 10 times
  let navClicks = 0;
  const stuckClient = {
    async focus() { return { ok: true }; },
    async inspect() {
      return { ok: true, nodes: [ax('AXStaticText', '请先登录小红书', 0.2, 0.4, 0.6, 0.05)] };
    },
    async clickAbs() { navClicks++; return { ok: true }; },
    async clickRel() { navClicks++; return { ok: true }; },
    async scroll() { return { ok: true }; },
  };
  const stuckRunner = createMacAppRunner(stuckClient, { sleep: async () => {} });
  const stuckJob = await stuckRunner.runBatchSync({ mode: 'precheck', captureScreenshots: false });
  assert.equal(stuckJob.status, 'stopped');
  assert.equal(stuckJob.stopReason, 'NOT_ON_BLACKLIST_PAGE');
  assert.ok(navClicks <= 3);

  // 2) Single target unblock hanging past targetTimeoutMs -> halts with TARGET_STALLED_OR_CAPTCHA
  let screen = 'blacklist';
  const hangingClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'blacklist') {
        return {
          ok: true,
          nodes: [
            ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
            ax('AXStaticText', '用户已注销', 0.08, 0.16, 0.2, 0.03),
          ],
        };
      }
      return {
        ok: true,
        nodes: [
          ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
          ax('AXButton', '用户已注销', 0.12, 0.14, 0.15, 0.03),
          ax('AXGenericElement', '小红书号：(null)', 0.12, 0.18, 0.2, 0.02),
          ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
        ],
      };
    },
    async clickAbs(x) {
      if (screen === 'blacklist') {
        screen = 'profile';
        return { ok: true };
      }
      // Simulate silent visual slider captcha / hang when clicking 私信
      if (x > 1500) {
        await new Promise((r) => setTimeout(r, 6000));
      }
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll() { return { ok: true }; },
  };
  const hangRunner = createMacAppRunner(hangingClient, { sleep: async () => {} });
  const hangJob = await hangRunner.runBatchSync({
    mode: 'clean',
    scanScope: 'fast_named',
    batchRemoveLimit: 5,
    targetTimeoutMs: 5000,
    captureScreenshots: false,
  });
  assert.equal(hangJob.status, 'stopped');
  assert.equal(hangJob.stopReason, 'TARGET_STALLED_OR_CAPTCHA');
  assert.equal(hangJob.stats.unblocked, 0);
});

test('v1.8.0: forced top-reset on EVERY return from profile/unblock NEVER loops infinitely, NEVER double-counts, and finishes all 12 rows accurately', async () => {
  const listData = [
    { id: 'u1', name: '邻居A', deactivated: false },
    { id: 'u2', name: '邻居B', deactivated: false },
    { id: 'd1', name: '用户已注销', deactivated: true },
    { id: 'u3', name: '邻居C', deactivated: false },
    { id: 'u4', name: '邻居D', deactivated: false },
    { id: 'u5', name: '邻居E', deactivated: false },
    { id: 'd2', name: '用户已注销', deactivated: true },
    { id: 'u6', name: '邻居F', deactivated: false },
    { id: 'u7', name: '邻居G', deactivated: false },
    { id: 'u8', name: '邻居H', deactivated: false },
    { id: 'd3', name: '用户已注销', deactivated: true },
    { id: 'u9', name: '邻居I', deactivated: false },
  ];
  const removed = new Set();
  const pageSize = 4;
  let viewportStart = 0;
  let screen = 'blacklist';
  let activeUser = null;
  let switchOn = true;

  function visible() {
    const alive = listData.filter((u) => !removed.has(u.id));
    const maxStart = Math.max(0, alive.length - pageSize);
    viewportStart = Math.max(0, Math.min(viewportStart, maxStart));
    return alive.slice(viewportStart, viewportStart + pageSize);
  }

  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'blacklist') {
        const rows = visible();
        return {
          ok: true,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
            ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
            ...rows.map((u, i) => ax('AXStaticText', u.name, 0.08, 0.16 + i * 0.15, 0.25, 0.03)),
          ],
        };
      }
      if (screen === 'profile') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', activeUser.name, 0.12, 0.14, 0.15, 0.03),
            ax('AXGenericElement', activeUser.deactivated ? '小红书号：(null)' : '小红书号：112233', 0.12, 0.18, 0.2, 0.02),
            ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
          ],
        };
      }
      if (screen === 'chat') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', 'icon message more', 0.92, 0.06, 0.05, 0.04),
            ax('AXStaticText', '只能发送1条消息', 0.05, 0.12, 0.8, 0.03),
          ],
        };
      }
      return {
        ok: true,
        nodes: [
          ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
          ax('AXStaticText', '加入黑名单', 0.05, 0.30, 0.6, 0.04),
          ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, switchOn ? '1' : '0'),
          ax('AXStaticText', '清空聊天记录', 0.05, 0.42, 0.6, 0.04),
        ],
      };
    },
    async clickAbs(x, y) {
      if (screen === 'blacklist') {
        const relY = (y - 200) / 800;
        const rows = visible();
        const idx = rows.findIndex((_, i) => Math.abs(relY - (0.16 + i * 0.15 + 0.015)) < 0.05);
        if (idx >= 0) {
          activeUser = rows[idx];
          switchOn = true;
          screen = 'profile';
        }
      } else if (screen === 'profile') {
        if (x < 1080) {
          // SIMULATE XIAOHONGSHU FORCE-REFRESHING BACK TO ROW #1 ON EVERY RETURN!
          screen = 'blacklist';
          viewportStart = 0;
        } else {
          screen = 'chat';
        }
      } else if (screen === 'chat') {
        if (x < 1080) screen = 'profile';
        else screen = 'chat_settings';
      } else if (screen === 'chat_settings') {
        if (x < 1080) screen = 'chat';
        else {
          switchOn = false;
          removed.add(activeUser.id);
        }
      }
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll(delta) {
      if (delta < 0) viewportStart += delta <= -50 ? 3 : 2;
      else viewportStart = Math.max(0, viewportStart - 4);
      return { ok: true };
    },
  };

  const runner = createMacAppRunner(mockClient, { sleep: async () => {}, rng: () => 0.2 });

  // 1) Precheck WITH verifyProfilesInPrecheck: true under forced top-reset after EVERY profile view:
  //    Must find ALL 3 deactivated accounts, NEVER stop early, NEVER double-count (listedTotal === 12 exactly!)
  const preJob = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', maxInspect: 50, verifyProfilesInPrecheck: true, captureScreenshots: false });
  assert.equal(preJob.status, 'completed');
  assert.equal(preJob.stopReason, 'END_OF_LIST');
  assert.equal(preJob.stats.listedTotal, 12);
  assert.equal(preJob.stats.deactivated, 3);
  assert.equal(preJob.stats.unblocked, 0);
  const deact = preJob.items.filter((i) => i.verdict === 'CONFIRMED_DEACTIVATED');
  assert.equal(deact.length, 3);
  assert.equal(new Set(deact.map((i) => i.rowKey)).size, 3);

  // 2) Targeted delete of d2 & d3 while STILL force-resetting to row #0 on every return:
  const delJob = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: [deact[1].rowKey, deact[2].rowKey],
    selectedItems: [
      { rowKey: deact[1].rowKey, displayName: deact[1].displayName, anchor: deact[1].anchor },
      { rowKey: deact[2].rowKey, displayName: deact[2].displayName, anchor: deact[2].anchor },
    ],
    batchRemoveLimit: 5,
    captureScreenshots: false,
  });
  assert.equal(delJob.status, 'completed');
  assert.equal(delJob.stopReason, 'ALL_SELECTED_DELETED');
  assert.equal(delJob.stats.unblocked, 2);
  assert.equal(removed.has('d1'), false);
  assert.equal(removed.has('d2'), true);
  assert.equal(removed.has('d3'), true);
});

test('v1.9.0: single-pass precheck breaks 10-row Page 1 floor, handles duplicate active names, never clicks profiles, and delete_selected blocks spoofed 用户已注销', async () => {
  // Real-world Mac Xiaohongshu simulation:
  // - Initial page only loads 10 rows; normal scroll(-32) cannot break Page 1 floor; strong pull-up(-68) unlocks remaining rows!
  // - Contains duplicate active nickname "狮子座杨桑", 2 consecutive real "用户已注销", and 1 SPOOFED "用户已注销" with real Red ID!
  const fullData = [
    { id: '1', name: '用户01', deactivated: false },
    { id: '2', name: '狮子座杨桑', deactivated: false },
    { id: '3', name: '用户03', deactivated: false },
    { id: '4', name: '用户04', deactivated: false },
    { id: '5', name: '狮子座杨桑', deactivated: false },
    { id: '6', name: '用户06', deactivated: false },
    { id: '7', name: '用户07', deactivated: false },
    { id: '8', name: '用户08', deactivated: false },
    { id: '9', name: '用户09', deactivated: false },
    { id: '10', name: '用户10', deactivated: false },
    { id: '11', name: 'SeraphWings', deactivated: false },
    { id: 'd1', name: '用户已注销', deactivated: true },
    { id: 'd2', name: '用户已注销', deactivated: true },
    { id: '14', name: '明日精选', deactivated: false },
    { id: 'spoof', name: '用户已注销', deactivated: false, redId: '99887766' },
    { id: '16', name: '结尾用户', deactivated: false },
  ];

  const removed = new Set();
  let page2Loaded = false;
  let viewportStart = 0;
  let screen = 'blacklist';
  let activeUser = null;
  let switchOn = true;
  let profileClicks = 0;

  function visible() {
    const alive = fullData.filter((u) => !removed.has(u.id));
    if (!page2Loaded) return alive.slice(0, 10);
    const pageSize = 10;
    const maxStart = Math.max(0, alive.length - pageSize);
    viewportStart = Math.max(0, Math.min(viewportStart, maxStart));
    return alive.slice(viewportStart, viewportStart + pageSize);
  }

  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (screen === 'blacklist') {
        const rows = visible();
        return {
          ok: true,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.05, 0.04),
            ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
            ...rows.map((u, i) => ax('AXStaticText', u.name, 0.08, 0.14 + i * 0.07, 0.25, 0.025)),
          ],
        };
      }
      if (screen === 'profile') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', '返回', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', activeUser.name, 0.12, 0.14, 0.15, 0.03),
            ax('AXGenericElement', activeUser.deactivated ? '小红书号：(null)' : `小红书号：${activeUser.redId || '123456'}`, 0.12, 0.18, 0.25, 0.02),
            ax('AXButton', '私信', 0.90, 0.24, 0.06, 0.03),
          ],
        };
      }
      if (screen === 'chat') {
        return {
          ok: true,
          nodes: [
            ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
            ax('AXButton', 'icon message more', 0.92, 0.06, 0.05, 0.04),
            ax('AXStaticText', '只能发送1条消息', 0.05, 0.12, 0.8, 0.03),
          ],
        };
      }
      return {
        ok: true,
        nodes: [
          ax('AXButton', 'navi back', 0.02, 0.06, 0.04, 0.03),
          ax('AXStaticText', '加入黑名单', 0.05, 0.30, 0.6, 0.04),
          ax('AXCheckBox', '加入黑名单', 0.92, 0.31, 0.04, 0.02, switchOn ? '1' : '0'),
          ax('AXStaticText', '清空聊天记录', 0.05, 0.42, 0.6, 0.04),
        ],
      };
    },
    async clickAbs(x, y) {
      if (screen === 'blacklist') {
        const relY = (y - 200) / 800;
        const rows = visible();
        const idx = rows.findIndex((_, i) => Math.abs(relY - (0.14 + i * 0.07 + 0.0125)) < 0.035);
        if (idx >= 0) {
          profileClicks++;
          activeUser = rows[idx];
          switchOn = true;
          screen = 'profile';
        }
      } else if (screen === 'profile') {
        if (x < 1080) {
          // Force full Mac Xiaohongshu Page 1 reset!
          screen = 'blacklist';
          page2Loaded = false;
          viewportStart = 0;
        } else {
          screen = 'chat';
        }
      } else if (screen === 'chat') {
        if (x < 1080) screen = 'profile';
        else screen = 'chat_settings';
      } else if (screen === 'chat_settings') {
        if (x < 1080) screen = 'chat';
        else {
          switchOn = false;
          removed.add(activeUser.id);
        }
      }
      return { ok: true };
    },
    async clickRel() { return { ok: true }; },
    async scroll(delta) {
      if (!page2Loaded) {
        if (delta <= -60) {
          page2Loaded = true;
          viewportStart = 4;
        }
        return { ok: true };
      }
      if (delta < 0) viewportStart += 5;
      else viewportStart = Math.max(0, viewportStart - 6);
      return { ok: true };
    },
  };

  const runner = createMacAppRunner(mockClient, { sleep: async () => {}, rng: () => 0.1 });

  // 1) Explicit list-only fallback (verifyProfilesInPrecheck: false): 0 profile clicks, breaks 10-row Page 1 floor, exact 16 unique rows, 3 distinct candidates!
  const preListOnly = await runner.runBatchSync({
    mode: 'precheck',
    scanScope: 'fast_named',
    verifyProfilesInPrecheck: false,
    captureScreenshots: false,
  });
  assert.equal(preListOnly.status, 'completed');
  assert.equal(preListOnly.stopReason, 'END_OF_LIST');
  assert.equal(profileClicks, 0);
  assert.equal(preListOnly.stats.listedTotal, 16);
  assert.equal(preListOnly.stats.deactivated, 3);
  const listOnlyCands = preListOnly.items.filter((i) => i.verdict === 'CANDIDATE_DEACTIVATED');
  assert.equal(listOnlyCands.length, 3);
  assert.equal(new Set(listOnlyCands.map((i) => i.rowKey)).size, 3);

  // 1b) Default v1.11.0 two-phase precheck (verifyProfilesInPrecheck default ON):
  //     Phase 1 scans all 16 unique rows; Phase 2 clicks into all 3 candidates to verify dual-signal!
  //     d1 & d2 -> CONFIRMED_DEACTIVATED, spoof -> caught & blocked as ACTIVE right in precheck, listedTotal stays exact 16, 0 unblocks!
  viewportStart = 0;
  page2Loaded = false;
  const pre = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', captureScreenshots: false });
  assert.equal(pre.status, 'completed');
  assert.equal(pre.stopReason, 'END_OF_LIST');
  assert.equal(profileClicks, 3);
  assert.equal(pre.stats.listedTotal, 16);
  assert.equal(pre.stats.checked, 3);
  assert.equal(pre.stats.deactivated, 2);
  assert.equal(pre.stats.unblocked, 0);
  const confirmed = pre.items.filter((i) => i.verdict === 'CONFIRMED_DEACTIVATED');
  const spoofed = pre.items.filter((i) => i.reason === 'spoofed_name_blocked_by_real_red_id');
  assert.equal(confirmed.length, 2);
  assert.equal(spoofed.length, 1);

  // 1c) Standalone HTML end-of-run report generation includes stats, confirmed items, and spoofed notice
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { saveAuditReportHtml } = require('../node/report-html.cjs');
  const tmpReportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-report-test-'));
  const savedReport = saveAuditReportHtml(pre, { driver: 'mac_app', pluginVersion: '1.11.0', outputDir: tmpReportDir });
  assert.ok(fs.existsSync(savedReport.filePath));
  const htmlContent = fs.readFileSync(savedReport.filePath, 'utf8');
  assert.ok(htmlContent.includes('小红书黑名单核对报告'));
  assert.ok(htmlContent.includes('已确认注销'));
  assert.ok(htmlContent.includes('已拦截改名伪装'));
  assert.ok(htmlContent.includes('完整黑名单提取清单（共 16 人'));
  fs.rmSync(tmpReportDir, { recursive: true, force: true });

  const cands = listOnlyCands;

  // 2) Select BOTH real d1 AND spoofed "用户已注销" (with Page 1 reset on every Back!):
  //    d1 MUST be unblocked, spoof MUST be blocked as ACTIVE (never unblocked!), listedTotal MUST stay <= 16!
  const del = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: [cands[0].rowKey, cands[2].rowKey],
    selectedItems: [
      { rowKey: cands[0].rowKey, displayName: cands[0].displayName, anchor: cands[0].anchor },
      { rowKey: cands[2].rowKey, displayName: cands[2].displayName, anchor: cands[2].anchor },
    ],
    batchRemoveLimit: 5,
    captureScreenshots: false,
  });
  assert.equal(del.status, 'completed');
  assert.equal(del.stopReason, 'ALL_SELECTED_DELETED');
  assert.equal(del.stats.unblocked, 1);
  assert.equal(removed.has('d1'), true);
  assert.equal(removed.has('d2'), false);
  assert.equal(removed.has('spoof'), false);
  assert.ok(del.stats.listedTotal <= 16);
});

test('v1.10.0: dynamic loading spinner extends wait without false END_OF_LIST, gap_new auto-shrinks stride, and JSONL debug trace is written', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-dbg-test-'));
  let phase = 0; // 0: screen1, 1: loading spinner (2 polls), 2: screen2 (jumped gap -> triggers GAP_DETECTED), 3: end banner
  let spinnerPolls = 0;
  const scrollDeltas = [];

  const mockClient = {
    async focus() { return { ok: true }; },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,AA==' }; },
    async inspect() {
      if (phase === 0) {
        return {
          ok: true,
          nodes: [
            ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
            ax('AXStaticText', '用户A1', 0.08, 0.16, 0.2, 0.025),
            ax('AXStaticText', '用户A2', 0.08, 0.24, 0.2, 0.025),
          ],
        };
      }
      if (phase === 1) {
        spinnerPolls++;
        if (spinnerPolls >= 2) {
          phase = 2; // Server page finally arrives on 2nd spinner poll!
        } else {
          return {
            ok: true,
            nodes: [
              ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
              ax('AXStaticText', '用户A1', 0.08, 0.16, 0.2, 0.025),
              ax('AXStaticText', '用户A2', 0.08, 0.24, 0.2, 0.025),
              ax('AXStaticText', '进行中', 0.45, 0.85, 0.1, 0.025),
            ],
          };
        }
      }
      return {
        ok: true,
        nodes: [
          ax('AXHeading', '黑名单', 0.45, 0.07, 0.1, 0.02),
          ax('AXStaticText', '用户B1', 0.08, 0.16, 0.2, 0.025),
          ax('AXStaticText', '用户已注销', 0.08, 0.24, 0.2, 0.025),
          ax('AXStaticText', '没有更多了', 0.42, 0.88, 0.2, 0.025),
        ],
      };
    },
    async clickAbs() { return { ok: true }; },
    async clickRel() { return { ok: true }; },
    async scroll(delta) {
      scrollDeltas.push(delta);
      if (phase === 0) phase = 1;
      return { ok: true };
    },
  };

  try {
    const runner = createMacAppRunner(mockClient, { sleep: async () => {}, debugLogDir: tmpDir });
    const job = await runner.runBatchSync({
      mode: 'precheck',
      scanScope: 'fast_named',
      verifyProfilesInPrecheck: false,
      captureScreenshots: false,
    });

    assert.equal(job.status, 'completed');
    assert.equal(job.stopReason, 'END_OF_LIST');
    assert.equal(job.stats.listedTotal, 4);
    assert.equal(job.stats.deactivated, 1);
    assert.ok(job.debugSummary);
    assert.ok(job.debugSummary.spinnerHits >= 1);
    assert.equal(job.debugSummary.overlapZeroGaps, 1);
    assert.equal(job.debugSummary.endBannerSeen, true);
    assert.equal(job.debugSummary.currentScrollDelta, -28); // auto-shrunk from -32 to -28!
    assert.ok(job.debugSummary.anomalies.some((a) => a.code === 'GAP_DETECTED'));
    assert.ok(job.debugSummary.tailTrace.length >= 2);
    assert.ok(job.debugLogPath && fs.existsSync(job.debugLogPath));
    const lines = fs.readFileSync(job.debugLogPath, 'utf8').trim().split('\n');
    assert.ok(lines.length >= 3);
    assert.equal(JSON.parse(lines[0]).event, 'job_start');
    assert.equal(JSON.parse(lines[lines.length - 1]).event, 'job_end');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
