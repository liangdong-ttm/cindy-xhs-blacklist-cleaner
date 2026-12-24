const CHANNEL_NAME = 'xhs-blacklist-cleaner';
const channel = new BroadcastChannel(CHANNEL_NAME);
const processedReqs = new Map();

function pruneProcessed() {
  const cutoff = Date.now() - 120000;
  for (const [id, ts] of processedReqs.entries()) {
    if (ts < cutoff) processedReqs.delete(id);
  }
}

async function callWorker(method, params, options) {
  const reqOpts = {
    method,
    params: params || {},
    timeoutMs: (options && options.timeoutMs) || 60000,
  };
  if (options && options.maxTotalMs) reqOpts.maxTotalMs = options.maxTotalMs;
  if (options && options.callId) {
    reqOpts.callId = options.callId;
    reqOpts.cancelWithCall = true;
  }
  const response = await cindy.node.request(reqOpts);
  if (!response.ok) {
    const err = new Error(response.message || 'Node worker request failed');
    err.errorCode = response.errorCode || 'NODE_REQUEST_FAILED';
    throw err;
  }
  return response.result;
}

channel.onmessage = async function (event) {
  const data = event && event.data;
  if (!data || data.type !== 'panel-rpc' || !data.reqId || !data.method) return;

  if (processedReqs.has(data.reqId)) return;
  processedReqs.set(data.reqId, Date.now());
  pruneProcessed();

  channel.postMessage({ type: 'panel-ack', reqId: data.reqId });

  try {
    const timeoutMs =
      data.method === 'blacklist/inspect_screen' || data.method === 'driver/status' || data.method === 'mirror/status'
        ? 60000
        : 30000;
    const result = await callWorker(data.method, data.params, { timeoutMs });
    channel.postMessage({ type: 'panel-rpc-result', reqId: data.reqId, ok: true, result });
  } catch (err) {
    channel.postMessage({
      type: 'panel-rpc-result',
      reqId: data.reqId,
      ok: false,
      errorCode: err.errorCode || 'WORKER_ERROR',
      message: err.message || String(err),
    });
  }
};

cindy.onHostMessage(async function (msg) {
  if (!msg || msg.type !== 'tool-call') return;

  const args = msg.args || {};
  try {
    if (msg.tool === 'xhs_blacklist_device_status') {
      const result = await callWorker(
        'driver/status',
        {
          driver: args.driver || 'auto',
          adbPath: args.adbPath || '',
          serial: args.serial || '',
        },
        { callId: msg.callId, timeoutMs: 45000 }
      );
      await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
      return;
    }

    if (msg.tool === 'xhs_blacklist_inspect_screen') {
      const result = await callWorker(
        'blacklist/inspect_screen',
        {
          driver: args.driver || 'auto',
          adbPath: args.adbPath || '',
          serial: args.serial || '',
          includeScreenshot: false,
          includeXml: Boolean(args.includeXml),
          strictDualSignal: args.strictDualSignal !== false,
        },
        { callId: msg.callId, timeoutMs: 45000 }
      );
      await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
      return;
    }

    if (msg.tool === 'xhs_blacklist_run_batch') {
      const mode = args.mode === 'clean' ? 'clean' : 'scan';
      const scanScope = args.scanScope === 'full' ? 'full' : 'fast_named';
      const maxInspect = Math.max(1, Math.min(30, Number(args.maxInspect || 10)));
      const batchRemoveLimit = Math.max(1, Math.min(20, Number(args.batchRemoveLimit || 10)));
      const result = await callWorker(
        'blacklist/run_batch',
        {
          driver: args.driver || 'auto',
          adbPath: args.adbPath || '',
          serial: args.serial || '',
          mode,
          scanScope,
          captureScreenshots: false,
          maxInspect,
          batchRemoveLimit,
          strictDualSignal: args.strictDualSignal !== false,
          minDelayMs: Number(args.minDelayMs || 1500),
          maxDelayMs: Number(args.maxDelayMs || 3000),
          cachedActiveKeys: Array.isArray(args.cachedActiveKeys) ? args.cachedActiveKeys : [],
        },
        { callId: msg.callId, timeoutMs: 120000, maxTotalMs: 300000 }
      );
      await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
      return;
    }

    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: 'UNKNOWN_TOOL',
      message: 'Unknown tool: ' + String(msg.tool),
    });
  } catch (err) {
    await cindy.send({
      type: 'tool-result',
      callId: msg.callId,
      ok: false,
      errorCode: err.errorCode || 'NODE_REQUEST_FAILED',
      message: err.message || String(err),
    });
  }
});
