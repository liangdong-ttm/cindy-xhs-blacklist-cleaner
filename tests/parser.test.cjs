'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
} = require('../node/parser.cjs');

const SAMPLE_BLACKLIST_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
    <node index="0" text="黑名单" class="android.widget.TextView" bounds="[460,120][620,190]" />
    <node index="1" text="" class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,220][1080,2340]">
      <node index="0" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,220][1080,400]">
        <node index="0" text="" class="android.widget.ImageView" bounds="[40,250][160,370]" />
        <node index="1" text="测试正常用户A" class="android.widget.TextView" bounds="[190,275][600,340]" />
        <node index="2" text="移除" class="android.widget.TextView" clickable="true" bounds="[860,270][1040,350]" />
      </node>
      <node index="1" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,400][1080,580]">
        <node index="0" text="" class="android.widget.ImageView" bounds="[40,430][160,550]" />
        <node index="1" text="旧昵称已注销账号B" class="android.widget.TextView" bounds="[190,455][680,520]" />
        <node index="2" text="移除" class="android.widget.TextView" clickable="true" bounds="[860,450][1040,530]" />
      </node>
      <node index="2" text="" class="android.view.ViewGroup" bounds="[0,580][1080,680]">
        <node index="0" text="没有更多了" class="android.widget.TextView" bounds="[420,600][660,650]" />
      </node>
    </node>
  </node>
</hierarchy>`;

test('extractBlacklistRows parses rows, avatar tap points, and skips footer hints', () => {
  const parsed = parseUiXml(SAMPLE_BLACKLIST_XML);
  const info = extractBlacklistRows(parsed);

  assert.equal(info.isBlacklistPage, true);
  assert.equal(info.hasBlacklistHeader, true);
  assert.equal(info.rows.length, 2);

  const r0 = info.rows[0];
  assert.equal(r0.displayName, '测试正常用户A');
  assert.equal(r0.actionButton.label, '移除');
  assert.equal(r0.profileTapPoint.source, 'avatar');
  assert.ok(r0.profileTapPoint.x < r0.actionButton.bounds.left, 'avatar tap must not overlap action button');
});

test('analyzeProfileDetail confirms dual-signal deactivated account (single node Red ID)', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="小红书号：(null)" class="android.widget.TextView" bounds="[260,420][620,470]" />
      <node text="取消拉黑" class="android.widget.TextView" clickable="true" bounds="[720,600][1020,690]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml));
  assert.equal(res.pageType, 'profile_detail');
  assert.equal(res.verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(res.signals.nameDeactivated, true);
  assert.equal(res.signals.redIdNull, true);
  assert.equal(res.directUnblockButton.label, '取消拉黑');
});

test('analyzeProfileDetail confirms dual-signal when Red ID label and (null) are split across two nodes', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="小红书号：" class="android.widget.TextView" bounds="[260,420][440,470]" />
      <node text="(null)" class="android.widget.TextView" bounds="[445,420][560,470]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml));
  assert.equal(res.verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(res.signals.redIdNull, true);
});

test('analyzeProfileDetail blocks spoofed nickname "用户已注销" if real Red ID exists', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="小红书号：958172634" class="android.widget.TextView" bounds="[260,420][620,470]" />
      <node text="你已拉黑对方" class="android.widget.TextView" bounds="[200,900][800,960]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xml));
  assert.equal(res.verdict, 'ACTIVE');
  assert.equal(res.reason, 'spoofed_name_blocked_by_real_red_id');
  assert.equal(res.signals.hasRealRedId, true);
});

test('analyzeProfileDetail fails closed (SUSPECTED_REVIEW) when only one signal matches in strict mode', () => {
  const xmlNameOnly = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node text="用户已注销" class="android.widget.TextView" bounds="[260,340][560,410]" />
      <node text="你已拉黑对方" class="android.widget.TextView" bounds="[200,900][800,960]" />
    </node>
  </hierarchy>`;

  const res = analyzeProfileDetail(parseUiXml(xmlNameOnly), { strictDualSignal: true });
  assert.equal(res.verdict, 'SUSPECTED_REVIEW');
});

test('detectConfirmDialog distinguishes "取消拉黑" (confirm) from "取消" (cancel)', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node text="确定取消拉黑该用户吗？" class="android.widget.TextView" bounds="[180,1000][900,1080]" />
      <node text="取消" class="android.widget.Button" clickable="true" bounds="[160,1200][520,1320]" />
      <node text="取消拉黑" class="android.widget.Button" clickable="true" bounds="[560,1200][920,1320]" />
    </node>
  </hierarchy>`;

  const parsed = parseUiXml(xml);
  const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
  assert.equal(dialog.isDialog, true);
  assert.equal(dialog.confirmButton.label, '取消拉黑');
  assert.equal(dialog.cancelButton.label, '取消');
});

test('detectRiskControl triggers on captcha / rate-limit prompts', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8' ?>
  <hierarchy rotation="0">
    <node text="操作过于频繁，请稍后再试" class="android.widget.TextView" bounds="[100,900][980,1020]" />
  </hierarchy>`;
  const risk = detectRiskControl(parseUiXml(xml).nodes);
  assert.equal(risk.triggered, true);
  assert.match(risk.matchedText, /操作过于频繁/);
});
