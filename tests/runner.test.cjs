'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createRunner } = require('../node/runner.cjs');

function createMockDevice(users, opts = {}) {
  let state = 'list'; // 'list' | 'profile' | 'dialog' | 'risk'
  let scrollOffset = 0;
  let currentUser = null;
  let pendingRemoveUser = null;
  let foregroundPkg = 'com.xingin.xhs';
  const unblockedIds = [];
  const tappedProfiles = [];
  const pageSize = 3;

  function visibleUsers() {
    return users.filter((u) => !u.removed).slice(scrollOffset, scrollOffset + pageSize);
  }

  function renderListXml() {
    const rows = visibleUsers();
    const rowsXml = rows
      .map((u, idx) => {
        const top = 220 + idx * 180;
        const bottom = top + 160;
        return `
          <node index="${idx}" text="" class="android.view.ViewGroup" clickable="true" bounds="[0,${top}][1080,${bottom}]">
            <node index="0" text="" class="android.widget.ImageView" bounds="[40,${top + 20}][160,${bottom - 20}]" />
            <node index="1" text="${u.listName}" class="android.widget.TextView" bounds="[190,${top + 40}][700,${top + 110}]" />
            <node index="2" text="移除" class="android.widget.TextView" clickable="true" bounds="[860,${top + 40}][1040,${top + 120}]" />
          </node>`;
      })
      .join('\n');

    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
        <node text="黑名单" class="android.widget.TextView" bounds="[460,100][620,180]" />
        <node text="" class="androidx.recyclerview.widget.RecyclerView" scrollable="true" bounds="[0,220][1080,2300]">
          ${rowsXml}
        </node>
      </node>
    </hierarchy>`;
  }

  function renderProfileXml(u) {
    const unblockBtn = u.profileHasDirectUnblock
      ? `<node text="取消拉黑" class="android.widget.TextView" clickable="true" bounds="[700,620][1000,700]" />`
      : '';
    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
        <node text="${u.profileName}" class="android.widget.TextView" bounds="[240,340][640,410]" />
        ${u.redIdLine ? `<node text="${u.redIdLine}" class="android.widget.TextView" bounds="[240,420][700,480]" />` : ''}
        <node text="你已拉黑对方" class="android.widget.TextView" bounds="[200,900][800,960]" />
        ${unblockBtn}
      </node>
    </hierarchy>`;
  }

  function renderDialogXml() {
    return `<?xml version='1.0' encoding='UTF-8' ?>
    <hierarchy rotation="0">
      <node text="" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
        <node text="确定解除拉黑该用户吗？" class="android.widget.TextView" bounds="[180,1000][900,1080]" />
        <node text="取消" class="android.widget.Button" clickable="true" bounds="[160,1200][500,1300]" />
        <node text="解除拉黑" class="android.widget.Button" clickable="true" bounds="[560,1200][920,1300]" />
      </node>
    </hierarchy>`;
  }

  const adb = {
    async getForegroundApp() {
      return { packageName: foregroundPkg, activity: '.BlacklistActivity', isXhs: foregroundPkg === 'com.xingin.xhs' };
    },
    async dumpUiXml() {
      if (state === 'risk') {
        return `<?xml version='1.0' encoding='UTF-8' ?><hierarchy><node text="请完成安全验证" bounds="[100,800][980,900]" /></hierarchy>`;
      }
      if (state === 'dialog') return renderDialogXml();
      if (state === 'profile' && currentUser) return renderProfileXml(currentUser);
      return renderListXml();
    },
    async tap(x, y) {
      if (state === 'list') {
        const rows = visibleUsers();
        for (let idx = 0; idx < rows.length; idx++) {
          const top = 220 + idx * 180;
          const bottom = top + 160;
          if (y >= top && y <= bottom) {
            if (x >= 840) {
              // Clicked right-side remove button
              pendingRemoveUser = rows[idx];
              if (opts.requireConfirmDialog) {
                state = 'dialog';
              } else {
                pendingRemoveUser.removed = true;
                unblockedIds.push(pendingRemoveUser.id);
              }
            } else {
              // Clicked avatar/profile
              currentUser = rows[idx];
              tappedProfiles.push(currentUser.id);
              if (opts.triggerRiskOnId === currentUser.id) {
                state = 'risk';
              } else {
                state = 'profile';
              }
            }
            return;
          }
        }
      } else if (state === 'profile') {
        if (currentUser?.profileHasDirectUnblock && y >= 600 && y <= 720 && x >= 680) {
          pendingRemoveUser = currentUser;
          if (opts.requireConfirmDialog) {
            state = 'dialog';
          } else {
            currentUser.removed = true;
            unblockedIds.push(currentUser.id);
          }
        }
      } else if (state === 'dialog') {
        if (x >= 540 && y >= 1180 && y <= 1320 && pendingRemoveUser) {
          pendingRemoveUser.removed = true;
          unblockedIds.push(pendingRemoveUser.id);
          pendingRemoveUser = null;
          state = currentUser && currentUser.profileHasDirectUnblock ? 'profile' : 'list';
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
      if (state === 'profile' || state === 'dialog') {
        currentUser = null;
        pendingRemoveUser = null;
        state = 'list';
      }
    },
  };

  return {
    adb,
    unblockedIds,
    tappedProfiles,
    setForeground(pkg) {
      foregroundPkg = pkg;
    },
  };
}

test('dry_run verifies profiles across pages, caches active users, and unblocks nobody', async () => {
  const users = [
    { id: 'u1', listName: '活跃用户1', profileName: '活跃用户1', redIdLine: '小红书号：111222333' },
    { id: 'u2', listName: '旧昵称注销2', profileName: '用户已注销', redIdLine: '小红书号：(null)' },
    { id: 'u3', listName: '伪装注销3', profileName: '用户已注销', redIdLine: '小红书号：999888777' },
    { id: 'u4', listName: '单信号疑似4', profileName: '用户已注销', redIdLine: '' },
  ];
  const mock = createMockDevice(users);
  let tick = 1000;
  const runner = createRunner(mock.adb, {
    sleep: async () => {
      tick += 50;
    },
    now: () => tick,
    rng: () => 0.5,
  });

  const job = await runner.runBatchSync({ mode: 'dry_run', maxInspect: 20 });
  assert.equal(job.status, 'completed');
  assert.equal(job.stats.checked, 4);
  assert.equal(job.stats.deactivated, 1);
  assert.equal(job.stats.unblocked, 0);
  assert.equal(job.stats.active, 2); // u1 + u3 (spoof blocked!)
  assert.equal(job.stats.suspected, 1); // u4 (fail-closed!)
  assert.deepEqual(mock.unblockedIds, []);
  assert.equal(job.newActiveKeys.length, 2);
});

test('clean mode unblocks ONLY dual-signal confirmed deactivated users and skips cached active users', async () => {
  const users = [
    { id: 'u1', listName: '活跃用户1', profileName: '活跃用户1', redIdLine: '小红书号：111222333' },
    { id: 'u2', listName: '注销2_列表按钮移除', profileName: '用户已注销', redIdLine: '小红书号：(null)', profileHasDirectUnblock: false },
    { id: 'u3', listName: '注销3_详情页直点移除', profileName: '用户已注销', redIdLine: '小红书号：(null)', profileHasDirectUnblock: true },
    { id: 'u4', listName: '伪装注销4', profileName: '用户已注销', redIdLine: '小红书号：888777666' },
  ];

  // First pass dry_run to gather cached active keys
  const mock1 = createMockDevice(structuredClone(users), { requireConfirmDialog: true });
  let tick = 1000;
  const r1 = createRunner(mock1.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });
  const dryJob = await r1.runBatchSync({ mode: 'dry_run', maxInspect: 10 });
  assert.equal(dryJob.newActiveKeys.length, 2);

  // Second pass clean with cachedActiveKeys -> active users u1 & u4 should be skipped without tapping profiles!
  const mock2 = createMockDevice(structuredClone(users), { requireConfirmDialog: true });
  const r2 = createRunner(mock2.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });
  const cleanJob = await r2.runBatchSync({
    mode: 'clean',
    maxInspect: 10,
    batchRemoveLimit: 10,
    cachedActiveKeys: dryJob.newActiveKeys,
  });

  assert.equal(cleanJob.status, 'completed');
  assert.equal(cleanJob.stats.skippedCached, 2);
  assert.equal(cleanJob.stats.unblocked, 2);
  assert.deepEqual(mock2.unblockedIds, ['u2', 'u3']);
  assert.deepEqual(mock2.tappedProfiles, ['u2', 'u3']);
});

test('clean mode halts immediately on risk control prompt', async () => {
  const users = [
    { id: 'u1', listName: '触发风控1', profileName: '用户已注销', redIdLine: '小红书号：(null)' },
    { id: 'u2', listName: '不应触碰2', profileName: '用户已注销', redIdLine: '小红书号：(null)' },
  ];
  const mock = createMockDevice(users, { triggerRiskOnId: 'u1' });
  let tick = 1000;
  const runner = createRunner(mock.adb, { sleep: async () => { tick += 50; }, now: () => tick, rng: () => 0.5 });

  const job = await runner.runBatchSync({ mode: 'clean', maxInspect: 10 });
  assert.equal(job.status, 'stopped');
  assert.equal(job.stopReason, 'RISK_CONTROL_DETECTED');
  assert.deepEqual(mock.unblockedIds, []);
});

test('worker.cjs JSON-RPC stdio responds to adb/status and rejects unknown method', async () => {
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
