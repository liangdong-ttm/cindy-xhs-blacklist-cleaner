const CHANNEL_NAME = 'xhs-blacklist-cleaner';
const channel = new BroadcastChannel(CHANNEL_NAME);
const processedReqs = new Map();

const DEFAULT_SETTINGS = {
  driver: 'auto',
  defaultMode: 'precheck',
  batchRemoveLimit: 5,
  maxInspect: 200,
  scanScope: 'fast_named',
  minDelayMs: 1500,
  maxDelayMs: 3000,
  adbPath: '',
  strictDualSignal: true,
  captureScreenshots: true,
  skipCachedActive: true,
};

async function loadSavedSettings() {
  try {
    const res = await fetch('/kv');
    if (res && res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object') {
        return { ...DEFAULT_SETTINGS, ...data };
      }
    }
  } catch {
    // Fallback to defaults if /kv is unavailable
  }
  return { ...DEFAULT_SETTINGS };
}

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
      data.method === 'blacklist/inspect_screen' ||
      data.method === 'driver/status' ||
      data.method === 'mirror/status' ||
      data.method === 'diagnostics/export'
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
    const saved = await loadSavedSettings();

    if (msg.tool === 'xhs_blacklist_device_status') {
      const result = await callWorker(
        'driver/status',
        {
          driver: args.driver || saved.driver || 'auto',
          adbPath: args.adbPath || saved.adbPath || '',
          serial: args.serial || '',
        },
        { callId: msg.callId, timeoutMs: 45000 }
      );
      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          ...result,
          effectiveSettings: {
            batchRemoveLimit: saved.batchRemoveLimit,
            maxInspect: saved.maxInspect,
            scanScope: saved.scanScope,
            strictDualSignal: saved.strictDualSignal,
          },
        },
      });
      return;
    }

    if (msg.tool === 'xhs_blacklist_inspect_screen') {
      const result = await callWorker(
        'blacklist/inspect_screen',
        {
          driver: args.driver || saved.driver || 'auto',
          adbPath: args.adbPath || saved.adbPath || '',
          serial: args.serial || '',
          includeScreenshot: false,
          includeXml: Boolean(args.includeXml),
          strictDualSignal: args.strictDualSignal !== undefined ? Boolean(args.strictDualSignal) : saved.strictDualSignal !== false,
        },
        { callId: msg.callId, timeoutMs: 45000 }
      );
      await cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result });
      return;
    }

    if (msg.tool === 'xhs_blacklist_run_batch') {
      const mode = args.mode === 'clean' ? 'clean' : 'precheck';
      const scanScope = args.scanScope === 'full' || args.scanScope === 'fast_named'
        ? args.scanScope
        : (saved.scanScope === 'full' ? 'full' : 'fast_named');
      const maxInspect = Math.max(1, Math.min(1500, Number(args.maxInspect || saved.maxInspect || 200)));
      const batchRemoveLimit = Math.max(1, Math.min(50, Number(args.batchRemoveLimit || saved.batchRemoveLimit || 5)));
      const strictDualSignal = args.strictDualSignal !== undefined
        ? Boolean(args.strictDualSignal)
        : saved.strictDualSignal !== false;

      const result = await callWorker(
        'blacklist/run_batch',
        {
          driver: args.driver || saved.driver || 'auto',
          adbPath: args.adbPath || saved.adbPath || '',
          serial: args.serial || '',
          mode,
          scanScope,
          captureScreenshots: saved.captureScreenshots !== false,
          maxInspect,
          batchRemoveLimit,
          strictDualSignal,
          minDelayMs: Number(args.minDelayMs || saved.minDelayMs || 1500),
          maxDelayMs: Number(args.maxDelayMs || saved.maxDelayMs || 3000),
          cachedActiveKeys: Array.isArray(args.cachedActiveKeys)
            ? args.cachedActiveKeys
            : (saved.skipCachedActive !== false && Array.isArray(saved.cachedActiveKeys) ? saved.cachedActiveKeys : []),
        },
        { callId: msg.callId, timeoutMs: 480000, maxTotalMs: 600000 }
      );

      const job = result && result.job ? result.job : {};
      const st = job.stats || {};
      const dbg = job.debugSummary || null;
      const isPrecheck = mode !== 'clean';
      const operationSummary = {
        mode,
        readOnlyPrecheck: isPrecheck,
        listedCount: st.listedTotal || 0,
        checkedCount: st.checked || 0,
        maxInspect,
        deactivatedCount: st.deactivated || 0,
        unblockedCount: st.unblocked || 0,
        batchRemoveLimit,
        errorsCount: st.errors || 0,
        stopReason: job.stopReason || null,
        debugLogPath: job.debugLogPath || (dbg && dbg.debugLogPath) || null,
        debugSummary: dbg,
        progressText:
          (isPrecheck ? '[预检查模式·只读零删除] ' : '[清理模式] ') +
          `本轮操作数量：扫描 ${st.listedTotal || 0} 行 · 核验详情 ${st.checked || 0}/${maxInspect} 人 · 发现已注销 ${st.deactivated || 0} 人 · 实际解除拉黑 ${st.unblocked || 0}/${batchRemoveLimit} 人 · 异常 ${st.errors || 0}` +
          (dbg
            ? ` · 滚动 ${dbg.scrolls || 0} 次 / 跳行告警 ${dbg.overlapZeroGaps || 0} / 回顶 ${dbg.topResets || 0} / 慢分页等待 ${dbg.paginationWaits || 0}（最慢 ${dbg.maxPageLoadMs || 0}ms）`
            : '') +
          (job.stopReason ? `（${job.stopReason}）` : ''),
      };

      await cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        ok: true,
        result: {
          ...result,
          debugLogPath: job.debugLogPath || (dbg && dbg.debugLogPath) || null,
          debugSummary: dbg,
          operationSummary,
        },
      });
      return;
    }

    if (msg.tool === 'xhs_blacklist_collect_diagnostics') {
      const result = await callWorker(
        'diagnostics/export',
        {
          driver: args.driver || saved.driver || 'auto',
          adbPath: args.adbPath || saved.adbPath || '',
          serial: args.serial || '',
          problemSummary: args.problemSummary || '',
          captureLiveFrame: args.captureLiveFrame !== false,
          settings: {
            driver: saved.driver,
            batchRemoveLimit: saved.batchRemoveLimit,
            maxInspect: saved.maxInspect,
            scanScope: saved.scanScope,
            strictDualSignal: saved.strictDualSignal,
            captureScreenshots: saved.captureScreenshots,
          },
        },
        { callId: msg.callId, timeoutMs: 60000 }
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
