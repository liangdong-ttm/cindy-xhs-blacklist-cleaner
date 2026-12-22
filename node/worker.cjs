'use strict';

const readline = require('node:readline');
const { resolveAdbBinary, createAdbClient } = require('./adb.cjs');
const { createRunner } = require('./runner.cjs');

let cachedRunner = null;
let cachedRunnerKey = null;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function getRunnerAndClient(params = {}) {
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
  if (!cachedRunner || cachedRunnerKey !== runnerKey) {
    const client = createAdbClient(adbInfo.path, targetSerial);
    cachedRunner = createRunner(client);
    cachedRunnerKey = runnerKey;
  }
  return { adbInfo, targetSerial, devices, runner: cachedRunner };
}

async function handleRequest(request) {
  const method = request.method;
  const params = request.params || {};

  if (method === 'adb/status') {
    const adbInfo = await resolveAdbBinary(params.adbPath);
    if (!adbInfo.available) {
      return {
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
      adb: adbInfo,
      devices,
      selectedSerial,
      foreground,
    };
  }

  if (method === 'blacklist/inspect_screen') {
    const { adbInfo, targetSerial, runner } = await getRunnerAndClient(params);
    const result = await runner.inspectScreen(params);
    return {
      adb: adbInfo,
      serial: targetSerial,
      ...result,
    };
  }

  if (method === 'blacklist/start') {
    const { adbInfo, targetSerial, runner } = await getRunnerAndClient(params);
    const job = runner.startJob(params);
    return {
      adb: adbInfo,
      serial: targetSerial,
      job,
    };
  }

  if (method === 'blacklist/run_batch') {
    const { adbInfo, targetSerial, runner } = await getRunnerAndClient(params);
    const job = await runner.runBatchSync(params);
    return {
      adb: adbInfo,
      serial: targetSerial,
      job,
    };
  }

  if (method === 'blacklist/job_status') {
    if (!cachedRunner) {
      return { job: { status: 'idle', jobId: null } };
    }
    return { job: cachedRunner.getJobStatus() };
  }

  if (method === 'blacklist/stop') {
    if (!cachedRunner) {
      return { job: { status: 'idle', jobId: null } };
    }
    return { job: cachedRunner.stopJob() };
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
