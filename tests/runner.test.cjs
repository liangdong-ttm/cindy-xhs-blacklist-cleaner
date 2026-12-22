'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createRunner, sortReportItems } = require('../node/runner.cjs');

/**
 * Full 5-screen simulator matching the real Xiaohongshu Android recording:
 *   list (avatar+nickname only) -> profile (用户已注销 + 小红书号：(null) + 发私信)
 *   -> chat (请友善发言 + top-right 更多) -> chat_settings (加入黑名单 Switch ON -> OFF + 已解除拉黑)
 */
function createRealFlowMockDevice(users, opts = {}) {
  let state = 'list'; // 'list' | 'profile' | 'chat' | 'chat_settings' | 'risk'
  let scrollOffset = 0;
  let currentUser = null;
  let switchOn = true;
  let toastVisible = false;
  const unblockedIds = [];
  const tappedProfiles = [];
  const pageSize = 4;

  function visibleUsers() {
    return users.filter((u) => !u.removed).slice(scrollOffset, scrollOffset + pageSize);
  }

  function renderListXml() {
    const rows = visibleUsers();
    const rowsXml = rows
      .map((u, idx) => {
        const top = 220 + idx * 170;
        const bottom = top + 150;
        return `
          <node index="${idx}" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,${top}][1080,${bottom}]">
            <node index="0" text="" class="android.widget.ImageView" bounds="[40,${top + 20}][150,${bottom - 20}]" />
            <node index="1" text="${u.listName}" class="android.widget.TextView" bounds="[180,${top + 45}][700,${top + 105}]" />
          </node>`;
      })
      .join('\n');

    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
        <node text="黑名单" class="android.widget.TextView" bounds="[460,100][620,180]" />
        <node text="" class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,220][1080,2260]">
          ${rowsXml}
        </node>
      </node>
    </hierarchy>`;
  }

  function renderProfileXml(u) {
    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
        <node text="${u.profileName}" class="android.widget.TextView" bounds="[240,340][640,410]" />
        ${u.redIdLine ? `<node text="${u.redIdLine}" class="android.widget.TextView" bounds="[240,420][700,480]" />` : ''}
        <node text="0 关注" class="android.widget.TextView" bounds="[40,540][180,590]" />
        <node text="关注" class="android.widget.TextView" clickable="true" bounds="[40,630][480,720]" />
        <node text="发私信" class="android.widget.TextView" clickable="true" bounds="[500,630][920,720]" />
      </node>
    </hierarchy>`;
  }

  function renderChatXml(u) {
    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
        <node text="${u.profileName}" class="android.widget.TextView" bounds="[180,120][480,185]" />
        <node content-desc="更多" class="android.widget.ImageView" clickable="true" bounds="[940,110][1040,195]" />
        <node text="对方关注或回复你之前，只能发送1条消息" class="android.widget.TextView" bounds="[160,260][920,310]" />
        <node text="请友善发言..." class="android.widget.EditText" bounds="[140,2140][860,2240]" />
      </node>
    </hierarchy>`;
  }

  function renderChatSettingsXml(u) {
    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]">
        <node text="${u.profileName}" class="android.widget.TextView" bounds="[400,520][680,585]" />
        <node text="加入黑名单" class="android.widget.TextView" bounds="[60,780][340,850]" />
        <node class="android.widget.Switch" checkable="true" checked="${switchOn ? 'true' : 'false'}" clickable="true" bounds="[860,780][1020,850]" />
        <node text="举报" class="android.widget.TextView" bounds="[60,920][200,980]" />
        <node text="清空聊天记录" class="android.widget.TextView" bounds="[60,1080][340,1140]" />
        ${toastVisible ? '<node text="已解除拉黑" class="android.widget.TextView" bounds="[380,1120][700,1190]" />' : ''}
      </node>
    </hierarchy>`;
  }

  const adb = {
    async getForegroundApp() {
      return { packageName: 'com.xingin.xhs', activity: '.BlacklistActivity', isXhs: true };
    },
    async captureScreenshotDataUrl() {
      return 'data:image/jpeg;base64,MOCKSHOT';
    },
    async dumpUiXml() {
      if (state === 'risk') {
        return `<?xml version='1.0' encoding='UTF-8' ?><hierarchy><node text="请完成安全验证" bounds="[100,800][980,900]" /></hierarchy>`;
      }
      if (state === 'chat_settings' && currentUser) return renderChatSettingsXml(currentUser);
      if (state === 'chat' && currentUser) return renderChatXml(currentUser);
      if (state === 'profile' && currentUser) return renderProfileXml(currentUser);
      return renderListXml();
    },
    async tap(x, y) {
      if (state === 'list') {
        const rows = visibleUsers();
        for (let idx = 0; idx < rows.length; idx++) {
          const top = 220 + idx * 170;
          const bottom = top + 150;
          if (y >= top && y <= bottom) {
            currentUser = rows[idx];
            tappedProfiles.push(currentUser.id);
            switchOn = true;
            toastVisible = false;
            state = opts.triggerRiskOnId === currentUser.id ? 'risk' : 'profile';
            return;
          }
        }
      } else if (state === 'profile') {
        if (x >= 490 && x <= 930 && y >= 620 && y <= 730) {
          state = 'chat';
        }
      } else if (state === 'chat') {
        if (x >= 920 && y <= 210) {
          state = 'chat_settings';
        }
      } else if (state === 'chat_settings') {
        if (x >= 840 && y >= 760 && y <= 870 && switchOn && currentUser) {
          switchOn = false;
          toastVisible = true;
          currentUser.removed = true;
          unblockedIds.push(currentUser.id);
        }
      }
    },
    async swipe() {
      if (state === 'list') {
        const remaining = users.filter((u) => !u.removed).length;
        if (scrollOffset + pageSize < remaining) {
          scrollOffset = Math.min(remaining - pageSize, scrollOffset + 2);
        }
      }
    },
    async pressBack() {
      if (state === 'chat_settings') {
        state = 'chat';
        toastVisible = false;
      } else if (state === 'chat') {
        state = 'profile';
      } else if (state === 'profile') {
        currentUser = null;
        state = 'list';
      }
    },
  };

  return { adb, unblockedIds, tappedProfiles };
}

test('Phase 1 scan builds sorted report with screenshots (deactivated first) and unblocks nobody', async () => {
  const users = [
    { id: 'u1', listName: '绒绒大王', profileName: '绒绒大王', redIdLine: '小红书号：111222333' },
    { id: 'u2', listName: '用户已注销', profileName: '用户已注销', redIdLine: '小红书号：(null)' },
    { id: 'u3', listName: '伪装注销者', profileName: '用户已注销', redIdLine: '小红书号：999888777' },
    { id: 'u4', listName: '单信号异常', profileName: '用户已注销', redIdLine: '' },
  ];
  const mock = createRealFlowMockDevice(users);
  let tick = 1000;
  const runner = createRunner(mock.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });

  const job = await runner.runBatchSync({ mode: 'scan', scanScope: 'full', maxInspect: 20, captureScreenshots: true });
  assert.equal(job.status, 'completed');
  assert.equal(job.stats.checked, 4);
  assert.equal(job.stats.deactivated, 1);
  assert.equal(job.stats.unblocked, 0);
  assert.deepEqual(mock.unblockedIds, []);

  // Verify sorting puts CONFIRMED_DEACTIVATED first, SUSPECTED_REVIEW second, ACTIVE last
  assert.equal(job.items[0].verdict, 'CONFIRMED_DEACTIVATED');
  assert.equal(job.items[0].profileScreenshot, 'data:image/jpeg;base64,MOCKSHOT');
  assert.equal(job.items[1].verdict, 'SUSPECTED_REVIEW');
  assert.equal(job.items[2].verdict, 'ACTIVE');
});

test('Phase 2 delete_selected executes real 5-step IM switch flow ONLY on selected deactivated accounts', async () => {
  const users = [
    { id: 'u1', listName: '绒绒大王', profileName: '绒绒大王', redIdLine: '小红书号：111222333' },
    { id: 'u2', listName: '用户已注销', profileName: '用户已注销', redIdLine: '小红书号：(null)' },
    { id: 'u3', listName: '麻辣香菜', profileName: '麻辣香菜', redIdLine: '小红书号：777666555' },
  ];

  // Phase 1 fast_named scan: skips 绒绒大王 and 麻辣香菜 without tapping into their profiles!
  const mock1 = createRealFlowMockDevice(structuredClone(users));
  let tick = 1000;
  const r1 = createRunner(mock1.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });
  const scanJob = await r1.runBatchSync({ mode: 'scan', scanScope: 'fast_named', maxInspect: 20 });
  assert.deepEqual(mock1.tappedProfiles, ['u2']);
  const confirmed = scanJob.items.filter((it) => it.verdict === 'CONFIRMED_DEACTIVATED');
  assert.equal(confirmed.length, 1);

  // Phase 2 delete_selected: unblocks u2 via Profile -> 发私信 -> ... -> 加入黑名单 Switch OFF!
  const mock2 = createRealFlowMockDevice(structuredClone(users));
  const r2 = createRunner(mock2.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });
  const delJob = await r2.runBatchSync({
    mode: 'delete_selected',
    selectedRowKeys: confirmed.map((c) => c.rowKey),
    selectedDisplayNames: confirmed.map((c) => c.displayName),
    batchRemoveLimit: 10,
  });

  assert.equal(delJob.status, 'completed');
  assert.equal(delJob.stats.unblocked, 1);
  assert.deepEqual(mock2.unblockedIds, ['u2']);
  assert.equal(delJob.items[0].unblockMethod, 'im_chat_settings_switch');
});

test('risk control mid-run halts immediately with zero unblocks', async () => {
  const users = [{ id: 'u1', listName: '用户已注销', profileName: '用户已注销', redIdLine: '小红书号：(null)' }];
  const mock = createRealFlowMockDevice(users, { triggerRiskOnId: 'u1' });
  let tick = 1000;
  const runner = createRunner(mock.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });

  const job = await runner.runBatchSync({ mode: 'clean', scanScope: 'fast_named', maxInspect: 10 });
  assert.equal(job.status, 'stopped');
  assert.equal(job.stopReason, 'RISK_CONTROL_DETECTED');
  assert.deepEqual(mock.unblockedIds, []);
});

test('sortReportItems ranks deactivated ahead of review and active', () => {
  const sorted = sortReportItems([
    { orderIndex: 0, verdict: 'ACTIVE' },
    { orderIndex: 1, verdict: 'SUSPECTED_REVIEW' },
    { orderIndex: 2, verdict: 'CONFIRMED_DEACTIVATED' },
  ]);
  assert.deepEqual(sorted.map((x) => x.verdict), ['CONFIRMED_DEACTIVATED', 'SUSPECTED_REVIEW', 'ACTIVE']);
});

test('worker.cjs JSON-RPC stdio responds to adb/status and unknown method', async () => {
  const workerPath = path.resolve(__dirname, '../node/worker.cjs');
  const child = spawn(process.execPath, [workerPath], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses = [];
  let buf = '';
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker stdio timeout')), 8000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line));
        if (responses.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.on('error', reject);
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'adb/status', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'no/such/method', params: {} }) + '\n');

  await done;
  child.kill();

  const r1 = responses.find((r) => r.id === 1);
  const r2 = responses.find((r) => r.id === 2);
  assert.ok(r1 && r1.result && typeof r1.result.adb === 'object');
  assert.ok(r2 && r2.error && r2.error.code === -32601);
});
