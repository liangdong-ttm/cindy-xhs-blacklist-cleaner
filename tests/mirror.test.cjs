'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseMirrorBlacklistRows,
  parseMirrorProfileDetail,
  parseMirrorConfirmDialog,
  detectXiaohongshuPage,
  parseMirrorChatPage,
  parseMirrorChatSettings,
} = require('../node/mirror.cjs');
const { createMirrorRunner } = require('../node/mirror-runner.cjs');

function line(text, x, y, w = 0.25, h = 0.035) {
  return {
    text,
    relLeft: x,
    relTop: y,
    relRight: x + w,
    relBottom: y + h,
    relCx: x + w / 2,
    relCy: y + h / 2,
    confidence: 0.99,
  };
}

test('parseMirrorBlacklistRows identifies blacklist header (including trailing OCR dot) and rows', () => {
  const lines = [
    line('22:08', 0.1, 0.03, 0.1, 0.025),
    line('黑名单.', 0.42, 0.105, 0.16, 0.03),
    line('用户已注销·', 0.22, 0.18, 0.28, 0.03),
    line('魔镜.', 0.22, 0.27, 0.12, 0.03),
    line('小红书普通用户', 0.22, 0.36, 0.32, 0.03),
  ];

  const parsed = parseMirrorBlacklistRows(lines);
  assert.equal(parsed.isBlacklistPage, true);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0].displayName, '用户已注销');
  assert.equal(parsed.rows[0].listLooksDeactivated, true);
  assert.equal(parsed.rows[1].displayName, '魔镜');
  assert.equal(parsed.rows[1].listLooksDeactivated, false);
  assert.ok(parsed.rows[0].relTap.x > 0.2 && parsed.rows[0].relTap.y > 0.15);
  assert.equal(parsed.rows[0].cropRel.length, 4);
});

test('parseMirrorProfileDetail enforces strict dual-signal and blocks spoofed nicknames', () => {
  // 1. Real deactivated user: BOTH 用户已注销 AND 小红书号：(null)
  const realDeactivated = parseMirrorProfileDetail([
    line('用户已注销', 0.26, 0.18, 0.28, 0.035),
    line('小红书号：(null)', 0.26, 0.225, 0.35, 0.028),
    line('发私信', 0.68, 0.31, 0.16, 0.035),
    line('已拉黑，无法查看对方内容', 0.2, 0.55, 0.55, 0.03),
  ]);
  assert.equal(realDeactivated.pageType, 'profile_detail');
  assert.equal(realDeactivated.verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(realDeactivated.signals.nameDeactivated, true);
  assert.equal(realDeactivated.signals.redIdNull, true);
  assert.ok(realDeactivated.messageButton?.relTap);

  // 2. Spoofed active user: nickname = 用户已注销, but has real Red ID
  const spoofed = parseMirrorProfileDetail([
    line('用户已注销', 0.26, 0.18, 0.28, 0.035),
    line('小红书号：95271234', 0.26, 0.225, 0.35, 0.028),
    line('发私信', 0.68, 0.31, 0.16, 0.035),
  ]);
  assert.equal(spoofed.verdict, 'ACTIVE');
  assert.equal(spoofed.reason, 'spoofed_name_blocked_by_real_red_id');

  // 3. Single-signal missing Red ID line -> fail closed SUSPECTED_REVIEW
  const ambiguous = parseMirrorProfileDetail([
    line('用户已注销', 0.26, 0.18, 0.28, 0.035),
    line('发私信', 0.68, 0.31, 0.16, 0.035),
    line('已拉黑', 0.2, 0.55, 0.3, 0.03),
  ]);
  assert.equal(ambiguous.verdict, 'SUSPECTED_REVIEW');

  // 4. Normal active user
  const active = parseMirrorProfileDetail([
    line('魔镜', 0.26, 0.18, 0.14, 0.035),
    line('小红书号：Mojingdeshijie', 0.26, 0.225, 0.44, 0.028),
    line('发私信', 0.68, 0.31, 0.16, 0.035),
  ]);
  assert.equal(active.verdict, 'ACTIVE');
  assert.equal(active.signals.redIdValue, 'Mojingdeshijie');
});

test('parseMirrorChatPage and parseMirrorChatSettings locate IM switch controls', () => {
  const chat = parseMirrorChatPage([
    line('用户已注销', 0.36, 0.105, 0.28, 0.03),
    line('请友善发言，对方未回复前只能发送1条消息', 0.15, 0.78, 0.7, 0.03),
    line('发消息...', 0.12, 0.90, 0.3, 0.03),
  ]);
  assert.equal(chat.isChatPage, true);
  assert.ok(chat.topRightMoreRel.x > 0.85 && chat.topRightMoreRel.y < 0.16);

  const settings = parseMirrorChatSettings([
    line('聊天设置', 0.4, 0.105, 0.2, 0.03),
    line('加入黑名单', 0.08, 0.42, 0.28, 0.032),
    line('举报', 0.08, 0.50, 0.14, 0.032),
    line('清空聊天记录', 0.08, 0.58, 0.3, 0.032),
    line('已解除拉黑', 0.35, 0.48, 0.28, 0.03),
  ]);
  assert.equal(settings.isChatSettingsPage, true);
  assert.equal(settings.unblockedToastVisible, true);
  assert.ok(settings.switchRelTap.x > 0.8 && Math.abs(settings.switchRelTap.y - 0.436) < 0.03);
});

test('createMirrorRunner executes scan report (sorted deactivated first) then 5-step delete_selected', async () => {
  let screen = 'blacklist';
  let currentUser = null;
  let switchIsRedOn = true;
  let removedUsers = new Set();

  const users = [
    { name: '魔镜', y: 0.20, redId: 'Mojingdeshijie', profileName: '魔镜' },
    { name: '用户已注销', y: 0.30, redId: '(null)', profileName: '用户已注销' },
  ];

  const mockClient = {
    async focus() {
      return { ok: true };
    },
    async capture(opts = {}) {
      let lines = [];
      let colorSample = null;
      if (screen === 'blacklist') {
        lines = [
          line('黑名单', 0.42, 0.105, 0.16, 0.03),
          ...users
            .filter((u) => !removedUsers.has(u.name))
            .map((u) => line(u.name, 0.22, u.y, 0.26, 0.03)),
        ];
      } else if (screen === 'profile') {
        lines = [
          line(currentUser.profileName, 0.26, 0.18, 0.28, 0.035),
          line(`小红书号：${currentUser.redId}`, 0.26, 0.225, 0.36, 0.028),
          line('发私信', 0.68, 0.31, 0.16, 0.035),
        ];
      } else if (screen === 'chat') {
        lines = [
          line(currentUser.profileName, 0.36, 0.105, 0.28, 0.03),
          line('只能发送1条消息', 0.2, 0.78, 0.4, 0.03),
        ];
      } else if (screen === 'chat_settings') {
        lines = [
          line('聊天设置', 0.4, 0.105, 0.2, 0.03),
          line('加入黑名单', 0.08, 0.42, 0.28, 0.032),
          line('举报', 0.08, 0.50, 0.14, 0.032),
          ...(switchIsRedOn ? [] : [line('已解除拉黑', 0.36, 0.52, 0.26, 0.03)]),
        ];
        if (opts.sampleRel) {
          colorSample = { ok: true, isRedOn: switchIsRedOn, redRatio: switchIsRedOn ? 0.42 : 0.0 };
        }
      }
      return {
        ok: true,
        window: { id: 3052, owner: 'iPhone镜像', width: 346, height: 760 },
        imageWidth: 692,
        imageHeight: 1520,
        lines,
        colorSample,
        screenshotDataUrl: opts.includeShot ? 'data:image/jpeg;base64,AAAA' : null,
      };
    },
    async click(relX, relY) {
      if (screen === 'blacklist') {
        const hit = users
          .filter((u) => !removedUsers.has(u.name))
          .find((u) => Math.abs(relY - (u.y + 0.015)) < 0.05);
        if (hit) {
          currentUser = hit;
          screen = 'profile';
        }
      } else if (screen === 'profile' && relX > 0.6 && relY > 0.28 && relY < 0.38) {
        screen = 'chat';
      } else if (screen === 'chat' && relX > 0.85 && relY < 0.16) {
        screen = 'chat_settings';
      } else if (screen === 'chat_settings' && relX > 0.8 && Math.abs(relY - 0.436) < 0.05) {
        switchIsRedOn = false;
        removedUsers.add(currentUser.name);
      }
      return { ok: true };
    },
    async pressBack() {
      if (screen === 'chat_settings') screen = 'chat';
      else if (screen === 'chat') screen = 'profile';
      else if (screen === 'profile') screen = 'blacklist';
      return { ok: true };
    },
    async scroll() {
      return { ok: true };
    },
  };

  const runner = createMirrorRunner(mockClient, {
    sleep: async () => {},
    rng: () => 0.5,
  });

  // Phase 1: Full scan (read-only)
  const scanJob = await runner.runBatchSync({
    mode: 'scan',
    scanScope: 'full',
    captureScreenshots: true,
    maxInspect: 10,
    maxScrolls: 3,
  });

  assert.equal(scanJob.status, 'completed');
  assert.equal(scanJob.stats.checked, 2);
  assert.equal(scanJob.stats.deactivated, 1);
  assert.equal(scanJob.stats.active, 1);
  assert.equal(scanJob.stats.unblocked, 0);
  assert.equal(removedUsers.size, 0);
  // Confirmed deactivated must be sorted first!
  assert.equal(scanJob.items[0].verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(scanJob.items[0].displayName, '用户已注销');
  assert.ok(scanJob.items[0].listScreenshot);
  assert.ok(scanJob.items[0].profileScreenshot);
  assert.ok(scanJob.items[0].proofShots.length >= 2);
  assert.ok(scanJob.auditFrames.length >= 3);
  assert.ok(scanJob.liveFrame?.imageDataUrl);
  assert.equal(scanJob.items[1].verdict, 'ACTIVE');
  assert.ok(scanJob.items[1].profileScreenshot);

  // Phase 2: Delete only the user-selected deactivated account
  const target = scanJob.items[0];
  const delJob = await runner.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: [target.rowKey],
    selectedDisplayNames: [target.displayName],
    captureScreenshots: true,
    maxInspect: 10,
    batchRemoveLimit: 10,
    maxScrolls: 3,
  });

  assert.equal(delJob.status, 'completed');
  assert.equal(delJob.stats.unblocked, 1);
  assert.equal(removedUsers.has('用户已注销'), true);
  assert.equal(removedUsers.has('魔镜'), false);
  const unblockedItem = delJob.items.find((i) => i.actionTaken === 'unblocked');
  assert.ok(unblockedItem);
  assert.equal(unblockedItem.unblockMethod, 'iphone_mirror_im_switch');
  const stages = unblockedItem.proofShots.map((p) => p.stage);
  assert.ok(stages.includes('tap_row'));
  assert.ok(stages.includes('profile_verified'));
  assert.ok(stages.includes('tap_message'));
  assert.ok(stages.includes('tap_chat_more'));
  assert.ok(stages.includes('unblock_before'));
  assert.ok(stages.includes('unblock_after'));
});

test('createMirrorRunner stops immediately on risk control captcha', async () => {
  const mockClient = {
    async focus() { return { ok: true }; },
    async capture() {
      return {
        ok: true,
        lines: [line('请拖动滑块完成安全验证', 0.2, 0.45, 0.6, 0.04)],
      };
    },
    async click() { return { ok: true }; },
    async pressBack() { return { ok: true }; },
    async scroll() { return { ok: true }; },
  };
  const runner = createMirrorRunner(mockClient, { sleep: async () => {} });
  const job = await runner.runBatchSync({ mode: 'scan', maxInspect: 5 });
  assert.equal(job.status, 'stopped');
  assert.equal(job.stopReason, 'RISK_CONTROL_DETECTED');
});

test('createMirrorRunner detects iPhone Mirroring paused overlay and auto-resume fallback cleanly', async () => {
  let clickCount = 0;
  const mockClient = {
    async focus() { return { ok: true }; },
    async click() { clickCount++; return { ok: true }; },
    async capture() {
      return {
        ok: true,
        window: { id: 3052, owner: 'iPhone镜像', width: 346, height: 760 },
        imageWidth: 346,
        imageHeight: 760,
        lines: [line('连接暂停', 0.35, 0.52, 0.3, 0.03), line('继续', 0.4, 0.62, 0.2, 0.03)],
      };
    },
  };
  const runner = createMirrorRunner(mockClient, { sleep: async () => {} });
  const insp = await runner.inspectScreen({});
  assert.equal(insp.detectedPage, 'mirror_paused');
  assert.equal(insp.blacklist.rowCount, 0);

  const job = await runner.runBatchSync({ mode: 'scan', maxInspect: 5 });
  assert.equal(clickCount, 1); // Tried clicking "继续" once
  assert.equal(job.status, 'stopped');
  assert.equal(job.stopReason, 'MIRROR_PAUSED');
});

test('stableRowKey deduplicates OCR emoji/apostrophe jitter (e.g. 魔镜 vs 魔镜\')', () => {
  const a = parseMirrorBlacklistRows([line('黑名单', 0.42, 0.11, 0.16, 0.03), line('魔镜', 0.22, 0.18, 0.12, 0.03)]);
  const b = parseMirrorBlacklistRows([line('黑名单.', 0.42, 0.11, 0.16, 0.03), line("魔镜'", 0.22, 0.18, 0.12, 0.03)]);
  assert.equal(a.rows[0].displayName, '魔镜');
  assert.equal(b.rows[0].displayName, '魔镜');
  assert.equal(a.rows[0].rowKey, b.rows[0].rowKey);
});

test('detectXiaohongshuPage & createMirrorRunner auto-recover from Home -> Me -> Sidebar -> Settings -> Privacy -> Blacklist', async () => {
  assert.equal(
    detectXiaohongshuPage([line('首页', 0.08, 0.92, 0.1, 0.03), line('我', 0.85, 0.92, 0.08, 0.03)]).page,
    'main_tab_other'
  );
  assert.equal(
    detectXiaohongshuPage([line('创作者中心', 0.2, 0.2, 0.25, 0.03), line('设置', 0.55, 0.91, 0.1, 0.03)]).page,
    'me_sidebar'
  );
  assert.equal(
    detectXiaohongshuPage([line('设置', 0.45, 0.11, 0.1, 0.03), line('隐私设置', 0.2, 0.42, 0.2, 0.03)]).page,
    'settings_page'
  );
  assert.equal(
    detectXiaohongshuPage([line('隐私设置', 0.42, 0.11, 0.16, 0.03), line('黑名单', 0.2, 0.52, 0.15, 0.03)]).page,
    'privacy_settings'
  );

  let screen = 'main_tab_other';
  const visitedPages = [];
  const mockClient = {
    async focus() { return { ok: true }; },
    async capture() {
      visitedPages.push(screen);
      if (screen === 'main_tab_other') {
        return { ok: true, frameHash: 'h_home', lines: [line('首页', 0.08, 0.92, 0.1, 0.03), line('我', 0.85, 0.92, 0.08, 0.03)] };
      }
      if (screen === 'me_tab') {
        return { ok: true, frameHash: 'h_me', lines: [line('编辑资料', 0.35, 0.4, 0.2, 0.03), line('首页', 0.08, 0.92, 0.1, 0.03), line('我', 0.85, 0.92, 0.08, 0.03)] };
      }
      if (screen === 'me_sidebar') {
        return { ok: true, frameHash: 'h_side', lines: [line('创作者中心', 0.2, 0.2, 0.25, 0.03), line('设置', 0.55, 0.91, 0.1, 0.03)] };
      }
      if (screen === 'settings_page') {
        return { ok: true, frameHash: 'h_set', lines: [line('设置', 0.45, 0.11, 0.1, 0.03), line('隐私设置', 0.2, 0.42, 0.2, 0.03)] };
      }
      if (screen === 'privacy_settings') {
        return { ok: true, frameHash: 'h_priv', lines: [line('隐私设置', 0.42, 0.11, 0.16, 0.03), line('黑名单', 0.2, 0.52, 0.15, 0.03)] };
      }
      return { ok: true, frameHash: 'h_bl', lines: [line('黑名单', 0.44, 0.11, 0.12, 0.03), line('暂无黑名单', 0.35, 0.45, 0.3, 0.03)] };
    },
    async cropLast() { return { ok: true, screenshotDataUrl: 'data:image/jpeg;base64,QQ==' }; },
    async waitChange() { return { ok: true, changed: true }; },
    async click() {
      if (screen === 'main_tab_other') screen = 'me_tab';
      else if (screen === 'me_tab') screen = 'me_sidebar';
      else if (screen === 'me_sidebar') screen = 'settings_page';
      else if (screen === 'settings_page') screen = 'privacy_settings';
      else if (screen === 'privacy_settings') screen = 'blacklist_list';
      return { ok: true };
    },
    async pressBack() { return { ok: true }; },
    async scroll() { return { ok: true }; },
  };

  const runner = createMirrorRunner(mockClient, { sleep: async () => {} });
  const job = await runner.runBatchSync({ mode: 'scan', maxInspect: 5 });
  assert.equal(job.status, 'completed');
  assert.equal(job.stopReason, 'EMPTY_OR_END_OF_LIST');
  assert.ok(visitedPages.includes('main_tab_other'));
  assert.ok(visitedPages.includes('me_tab'));
  assert.ok(visitedPages.includes('me_sidebar'));
  assert.ok(visitedPages.includes('settings_page'));
  assert.ok(visitedPages.includes('privacy_settings'));
  assert.ok(visitedPages.includes('blacklist_list'));
  assert.ok((job.auditFrames || []).filter((f) => f.stage === 'nav_recover').length >= 5);
});

test('real video OCR regression: full-width （null） with copy-icon glyphs confirms deactivated & dynamic chat top-right Y', () => {
  for (const rawRedId of ['小红书号：（null）口', '小红书号：（null）◎', '小红书号：（null）回', '小红书号：(null)']) {
    const prof = parseMirrorProfileDetail([
      line('用户已注销', 0.25, 0.145, 0.22, 0.03),
      line(rawRedId, 0.25, 0.18, 0.25, 0.025),
      line('关注', 0.15, 0.275, 0.18, 0.03),
      line('发私信', 0.58, 0.275, 0.18, 0.03),
    ]);
    assert.equal(prof.verdict, 'CONFIRMED_DEACTIVATED', `Failed for ${rawRedId}`);
    assert.equal(prof.signals.redIdNull, true);
    assert.equal(prof.messageButton?.label, '发私信');
    assert.equal(prof.directUnblockButton, null);
  }

  const chat = parseMirrorChatPage([
    line('<', 0.04, 0.075, 0.04, 0.03),
    line('用户已注销', 0.2, 0.075, 0.18, 0.03),
    line('对方关注或回复你之前，只能发送1条消息', 0.15, 0.14, 0.7, 0.025),
    line('请友善发言..', 0.1, 0.915, 0.2, 0.03),
  ]);
  assert.equal(chat.isChatPage, true);
  assert.ok(chat.topRightMoreRel.y >= 0.08 && chat.topRightMoreRel.y <= 0.10);
});

test('parseMirrorConfirmDialog matches same-row button and ignores modal title text above', () => {
  const dlg = parseMirrorConfirmDialog([
    line('解除拉黑', 0.15, 0.43, 0.2, 0.03), // dimmed background profile button
    line('将“魔镜”解除拉黑', 0.3, 0.67, 0.4, 0.03), // modal title
    line('取消', 0.26, 0.725, 0.12, 0.03),
    line('取消拉黑', 0.58, 0.725, 0.16, 0.03),
  ]);
  assert.equal(dlg.isDialog, true);
  assert.equal(dlg.confirmButton?.label, '取消拉黑');
  assert.ok(Math.abs(dlg.confirmButton.relTap.y - 0.74) < 0.02);
});
