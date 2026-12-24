'use strict';

const readline = require('node:readline');
const { resolveAdbBinary, createAdbClient } = require('./adb.cjs');
const { createRunner } = require('./runner.cjs');
const { createMirrorClient } = require('./mirror.cjs');
const { createMirrorRunner } = require('./mirror-runner.cjs');

let cachedAdbRunner = null;
let cachedAdbRunnerKey = null;
let cachedMirrorClient = null;
let cachedMirrorRunner = null;
let activeRunner = null;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function getMirrorClientAndRunner() {
  if (!cachedMirrorClient) {
    cachedMirrorClient = createMirrorClient();
  }
  if (!cachedMirrorRunner) {
    cachedMirrorRunner = createMirrorRunner(cachedMirrorClient);
  }
  return { client: cachedMirrorClient, runner: cachedMirrorRunner };
}

async function resolveEffectiveDriver(params = {}) {
  const req = String(params.driver || '').trim().toLowerCase();
  if (req === 'iphone_mirror') return 'iphone_mirror';
  if (req === 'adb') return 'adb';
  if (params.serial || params.adbPath) return 'adb';

  if (process.platform === 'darwin') {
    try {
      const { client } = getMirrorClientAndRunner();
      const status = await client.status();
      if (status && status.found) return 'iphone_mirror';
    } catch {
      // Fall through to adb
    }
  }
  return 'adb';
}

async function ensureMirrorReady(requireInputControl = true) {
  if (process.platform !== 'darwin') {
    const err = new Error('iPhone 镜像模式仅支持 macOS（需要 macOS 15+ 系统自带「iPhone 镜像」）。请切换到 Android ADB 模式。');
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  const { client, runner } = getMirrorClientAndRunner();
  const status = await client.status();
  if (!status || !status.found) {
    const err = new Error(
      '未检测到打开的「iPhone 镜像」窗口。请先在 Mac 上打开「iPhone 镜像」并解锁进入小红书「黑名单」页面，保持窗口可见（不要最小化）。'
    );
    err.code = 'MIRROR_WINDOW_NOT_FOUND';
    throw err;
  }
  if (status.screenRecordingGranted === false) {
    const err = new Error(
      '缺少 macOS「屏幕录制」权限。请在 系统设置 → 隐私与安全性 → 屏幕录制与系统音频录制 中允许 Cindy / 终端，并重新启动应用。'
    );
    err.code = 'SCREEN_RECORDING_DENIED';
    throw err;
  }
  if (requireInputControl && status.accessibilityGranted === false) {
    const err = new Error(
      '缺少 macOS「辅助功能」权限，无法模拟点击和滚动 iPhone 镜像。请在 系统设置 → 隐私与安全性 → 辅助功能 中开启 Cindy / 终端权限。'
    );
    err.code = 'ACCESSIBILITY_DENIED';
    throw err;
  }
  return { mirrorStatus: status, runner };
}

async function getAdbRunnerAndClient(params = {}) {
  const adbInfo = await resolveAdbBinary(params.adbPath);
  if (!adbInfo.available) {
    const err = new Error(
      '未找到可用的 adb。请先在 Cindy「设置 → 自动操作」或对话中启用 Android 连接，或填写本机 adb 路径。'
    );
    err.code = 'ADB_NOT_FOUND';
    throw err;
  }

  const probeClient = createAdbClient(adbInfo.path, null);
  const devices = await probeClient.listDevices();
  const readyDevices = devices.filter((d) => d.ready);
  if (readyDevices.length === 0) {
    const err = new Error(
      devices.length > 0
        ? `检测到 ${devices.length} 台设备但均未授权就绪（状态：${devices.map((d) => `${d.serial}:${d.state}`).join(', ')}），请在手机上允许 USB 调试授权。`
        : '未检测到已连接的 Android 设备或模拟器。请连接 Android 手机（开启 USB 调试）或启动安卓模拟器。'
    );
    err.code = 'NO_DEVICE';
    throw err;
  }

  const targetSerial = params.serial
    ? readyDevices.find((d) => d.serial === params.serial)?.serial
    : readyDevices[0].serial;

  if (!targetSerial) {
    const err = new Error(`指定的设备 ${params.serial} 不在线或未就绪`);
    err.code = 'DEVICE_NOT_FOUND';
    throw err;
  }

  const runnerKey = `${adbInfo.path}::${targetSerial}`;
  if (!cachedAdbRunner || cachedAdbRunnerKey !== runnerKey) {
    const client = createAdbClient(adbInfo.path, targetSerial);
    cachedAdbRunner = createRunner(client);
    cachedAdbRunnerKey = runnerKey;
  }
  return { adbInfo, targetSerial, devices, runner: cachedAdbRunner };
}

async function getAdbStatus(params = {}) {
  const adbInfo = await resolveAdbBinary(params.adbPath);
  if (!adbInfo.available) {
    return {
      driver: 'adb',
      platform: process.platform,
      adb: adbInfo,
      devices: [],
      selectedSerial: null,
      foreground: null,
    };
  }
  const client = createAdbClient(adbInfo.path, null);
  const devices = await client.listDevices();
  const ready = devices.filter((d) => d.ready);
  const selectedSerial =
    (params.serial && ready.find((d) => d.serial === params.serial)?.serial) ||
    (ready[0]?.serial || null);

  let foreground = null;
  if (selectedSerial) {
    const targetClient = createAdbClient(adbInfo.path, selectedSerial);
    foreground = await targetClient.getForegroundApp();
  }

  return {
    driver: 'adb',
    platform: process.platform,
    adb: adbInfo,
    devices,
    selectedSerial,
    foreground,
  };
}

async function getMirrorStatus() {
  if (process.platform !== 'darwin') {
    return {
      driver: 'iphone_mirror',
      platform: process.platform,
      mirror: {
        ok: false,
        found: false,
        unsupportedPlatform: true,
        message: 'iPhone 镜像模式仅支持 macOS（15+）。',
      },
    };
  }
  const { client } = getMirrorClientAndRunner();
  const mirror = await client.status();
  return {
    driver: 'iphone_mirror',
    platform: process.platform,
    mirror,
  };
}

async function handleRequest(request) {
  const method = request.method;
  const params = request.params || {};

  if (method === 'adb/status') {
    return getAdbStatus(params);
  }

  if (method === 'mirror/status') {
    return getMirrorStatus();
  }

  if (method === 'driver/status') {
    const req = String(params.driver || '').trim().toLowerCase();
    if (req === 'iphone_mirror') {
      return getMirrorStatus();
    }
    if (req === 'adb') {
      return getAdbStatus(params);
    }
    // Auto mode: return mirror status on macOS if found, else adb status alongside mirror summary
    if (process.platform === 'darwin') {
      const mRes = await getMirrorStatus();
      if (mRes.mirror && mRes.mirror.found) {
        return mRes;
      }
      const aRes = await getAdbStatus(params);
      return { ...aRes, mirror: mRes.mirror };
    }
    return getAdbStatus(params);
  }

  if (method === 'blacklist/inspect_screen') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(false);
      const result = await runner.inspectScreen(params);
      return {
        driver: 'iphone_mirror',
        mirror: mirrorStatus,
        ...result,
      };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    const result = await runner.inspectScreen(params);
    return {
      driver: 'adb',
      adb: adbInfo,
      serial: targetSerial,
      ...result,
    };
  }

  if (method === 'blacklist/start') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(true);
      activeRunner = runner;
      const job = runner.startJob(params);
      return {
        driver: 'iphone_mirror',
        mirror: mirrorStatus,
        job,
      };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    activeRunner = runner;
    const job = runner.startJob(params);
    return {
      driver: 'adb',
      adb: adbInfo,
      serial: targetSerial,
      job,
    };
  }

  if (method === 'blacklist/run_batch') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(true);
      activeRunner = runner;
      const job = await runner.runBatchSync(params);
      return {
        driver: 'iphone_mirror',
        mirror: mirrorStatus,
        job,
      };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    activeRunner = runner;
    const job = await runner.runBatchSync(params);
    return {
      driver: 'adb',
      adb: adbInfo,
      serial: targetSerial,
      job,
    };
  }

  if (method === 'blacklist/job_status') {
    const runner = activeRunner || cachedMirrorRunner || cachedAdbRunner;
    if (!runner) {
      return { job: { status: 'idle', jobId: null } };
    }
    return { job: runner.getJobStatus() };
  }

  if (method === 'blacklist/stop') {
    const runner = activeRunner || cachedMirrorRunner || cachedAdbRunner;
    if (!runner) {
      return { job: { status: 'idle', jobId: null } };
    }
    return { job: runner.stopJob() };
  }

  const err = new Error(`Method not found: ${method}`);
  err.rpcCode = -32601;
  throw err;
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line || !line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  try {
    const result = await handleRequest(request);
    reply({ jsonrpc: '2.0', id: request.id, result });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: err.rpcCode || -32000,
        message: err.message || String(err),
        data: err.code ? { errorCode: err.code } : undefined,
      },
    });
  }
});
