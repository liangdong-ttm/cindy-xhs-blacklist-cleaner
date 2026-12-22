'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
  analyzeChatPage,
  analyzeChatSettingsPage,
} = require('../node/parser.cjs');
const { classifyAdbError } = require('../node/adb.cjs');

// Real-world Xiaohongshu blacklist layout from screen recording: avatar + nickname ONLY (no inline remove button)
const REAL_BLACKLIST_LIST_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
    <node index="0" text="黑名单" class="android.widget.TextView" bounds="[460,120][620,190]" />
    <node index="1" text="" class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,220][1080,2280]">
      <node index="0" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,220][1080,380]">
        <node index="0" text="" class="android.widget.ImageView" bounds="[40,245][150,355]" />
        <node index="1" text="绒绒大王" class="android.widget.TextView" bounds="[180,275][600,335]" />
      </node>
      <node index="1" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,380][1080,540]">
        <node index="0" text="" class="android.widget.ImageView" bounds="[40,405][150,515]" />
        <node index="1" text="用户已注销" class="android.widget.TextView" bounds="[180,435][600,495]" />
      </node>
      <node index="2" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,540][1080,700]">
        <node index="0" text="" class="android.widget.ImageView" bounds="[40,565][150,675]" />
        <node index="1" text="麻辣香菜" class="android.widget.TextView" bounds="[180,595][600,655]" />
      </node>
    </node>
  </node>
</hierarchy>`;

test('extractBlacklistRows handles real avatar+nickname rows without inline remove buttons', () => {
  const parsed = parseUiXml(REAL_BLACKLIST_LIST_XML);
  const info = extractBlacklistRows(parsed);

  assert.equal(info.isBlacklistPage, true);
  assert.equal(info.rows.length, 3);
  assert.equal(info.rows[0].displayName, '绒绒大王');
  assert.equal(info.rows[0].listLooksDeactivated, false);
  assert.equal(info.rows[1].displayName, '用户已注销');
  assert.equal(info.rows[1].listLooksDeactivated, true);
  assert.equal(info.rows[1].profileTapPoint.source, 'avatar');
});

test('analyzeProfileDetail confirms dual-signal deactivated account and finds 发私信 button', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="小红书号：(null)" class="android.widget.TextView" bounds="[260,420][620,470]" />
      <node text="0 关注" class="android.widget.TextView" bounds="[40,540][180,590]" />
      <node text="关注" class="android.widget.TextView" clickable="true" bounds="[40,630][480,720]" />
      <node text="发私信" class="android.widget.TextView" clickable="true" bounds="[500,630][920,720]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml));
  assert.equal(res.pageType, 'profile_detail');
  assert.equal(res.verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(res.signals.nameDeactivated, true);
  assert.equal(res.signals.redIdNull, true);
  assert.equal(res.messageButton.label, '发私信');
  assert.ok(res.headerCropRect.bottom > 700);
});

test('analyzeProfileDetail blocks spoofed nickname "用户已注销" when real Red ID exists', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="小红书号：958172634" class="android.widget.TextView" bounds="[260,420][620,470]" />
      <node text="发私信" class="android.widget.TextView" clickable="true" bounds="[500,630][920,720]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml));
  assert.equal(res.verdict, 'ACTIVE');
  assert.equal(res.reason, 'spoofed_name_blocked_by_real_red_id');
});

test('analyzeProfileDetail fails closed (SUSPECTED_REVIEW) when only one signal matches', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="TA还没有发布笔记哦" class="android.widget.TextView" bounds="[260,1100][760,1160]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml), { strictDualSignal: true });
  assert.equal(res.verdict, 'SUSPECTED_REVIEW');
});

test('analyzeChatPage detects private chat screen and top-right "..." menu', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[180,120][480,185]" />
      <node content-desc="更多" class="android.widget.ImageView" clickable="true" bounds="[940,110][1040,195]" />
      <node text="对方关注或回复你之前，只能发送1条消息" class="android.widget.TextView" bounds="[160,260][920,310]" />
      <node text="请友善发言..." class="android.widget.EditText" bounds="[140,2140][860,2240]" />
    </node>
  </hierarchy>`;

  const res = analyzeChatPage(parseUiXml(xml));
  assert.equal(res.isChatPage, true);
  assert.equal(res.topRightMoreButton.label, '更多');
});

test('analyzeChatSettingsPage locates "加入黑名单" switch and detects unblocked toast', () => {
  const xmlOn = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[400,520][680,585]" />
      <node text="加入黑名单" class="android.widget.TextView" bounds="[60,780][340,850]" />
      <node class="android.widget.Switch" checkable="true" checked="true" clickable="true" bounds="[860,780][1020,850]" />
      <node text="举报" class="android.widget.TextView" bounds="[60,920][200,980]" />
      <node text="清空聊天记录" class="android.widget.TextView" bounds="[60,1080][340,1140]" />
    </node>
  </hierarchy>`;

  const onRes = analyzeChatSettingsPage(parseUiXml(xmlOn));
  assert.equal(onRes.isChatSettingsPage, true);
  assert.equal(onRes.blacklistSwitch.checked, true);
  assert.equal(onRes.blacklistSwitch.source, 'node');

  const xmlOff = xmlOn
    .replace('checked="true"', 'checked="false"')
    .replace('</hierarchy>', '<node text="已解除拉黑" class="android.widget.TextView" bounds="[380,1120][700,1190]" /></hierarchy>');
  const offRes = analyzeChatSettingsPage(parseUiXml(xmlOff));
  assert.equal(offRes.blacklistSwitch.checked, false);
  assert.equal(offRes.unblockedToastVisible, true);
});

test('detectConfirmDialog distinguishes "取消拉黑" from "取消" and classifyAdbError detects INJECT_EVENTS', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="确定取消拉黑该用户吗？" bounds="[180,1000][900,1080]" />
    <node text="取消" clickable="true" bounds="[160,1200][520,1320]" />
    <node text="取消拉黑" clickable="true" bounds="[560,1200][920,1320]" />
  </hierarchy>`;
  const parsed = parseUiXml(xml);
  const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
  assert.equal(dialog.isDialog, true);
  assert.equal(dialog.confirmButton.label, '取消拉黑');
  assert.equal(dialog.cancelButton.label, '取消');

  const miuiErr = classifyAdbError(new Error('java.lang.SecurityException: Injecting input events requires INJECT_EVENTS'));
  assert.equal(miuiErr.code, 'ADB_INPUT_PERMISSION_DENIED');
  assert.match(miuiErr.message, /USB 调试（安全设置）/);

  const risk = detectRiskControl(parseUiXml('<hierarchy><node text="操作过于频繁，请稍后再试" bounds="[0,0][500,100]" /></hierarchy>').nodes);
  assert.equal(risk.triggered, true);
});
