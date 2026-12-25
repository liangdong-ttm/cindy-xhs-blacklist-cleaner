'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
  const job = await runner.runBatchSync({ mode: 'precheck', scanScope: 'fast_named', maxInspect: 10 });
  assert.equal(job.status, 'completed');
  assert.equal(job.readOnlyPrecheck, true);
  assert.equal(job.stats.deactivated, 1);
  assert.equal(job.stats.unblocked, 0);
  assert.equal(switchToggled, false);
  assert.equal(job.items[0].verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(job.items[0].actionTaken, 'pending_review');
});
