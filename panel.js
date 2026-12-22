(function () {
  'use strict';

  const CHANNEL_NAME = 'xhs-blacklist-cleaner';
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map();

  let pollTimer = null;
  let cachedActiveKeys = [];
  let latestJob = null;
  let isEn = false;

  const $ = (id) => document.getElementById(id);

  const I18N_EN = {
    't-title': 'XHS Blacklist Cleaner',
    't-badge': 'Dual-Signal Verify · Accuracy First',
    't-subtitle':
      'Because Xiaohongshu blacklist rows hide account status, this tool taps each avatar to verify "用户已注销" + "小红书号：(null)" before unblocking. Verified active accounts are cached locally for resumable 1500-user cleanup.',
    'btn-refresh-device': 'Refresh Device',
    'btn-inspect': 'Inspect Screen',
    't-device-card': '1. Android Device Connection',
    't-label-device': 'Target Device',
    't-label-adb': 'Custom adb Path (optional)',
    't-prep-hint':
      'Open Xiaohongshu on Android and go to Me → Settings → Privacy → Blacklist before starting. If adb is missing, enable Android automation in Cindy Settings.',
    't-config-card': '2. Accuracy & Rate Strategy',
    't-label-mode': 'Run Mode',
    't-label-strategy': 'Unblock Action',
    't-label-max-inspect': 'Max Users to Check (1–1500)',
    't-label-batch-remove': 'Max Unblocks per Batch',
    't-label-min-delay': 'Min Delay After Unblock (ms)',
    't-label-max-delay': 'Max Delay After Unblock (ms)',
    't-strict-dual': 'Strict dual-signal (require BOTH deactivated name AND null Red ID to prevent spoofed-name false positives)',
    't-skip-cached': 'Resume mode: skip previously verified active accounts',
    'btn-start': 'Start Run',
    'btn-stop': 'Stop Now',
    'btn-save-cfg': 'Save Settings',
    'btn-clear-cache': 'Reset Active Cache',
    'btn-export': 'Export JSON',
    't-stat-status': 'Status',
    't-stat-checked': 'Checked',
    't-stat-deactivated': 'Deactivated',
    't-stat-unblocked': 'Unblocked',
    't-stat-suspected': 'Review Needed',
    't-stat-skipped': 'Cached Skipped',
    't-inspect-card': 'Live Screen Inspector (Calibration)',
    'btn-close-inspect': 'Hide',
    't-results-card': 'Findings (Deactivated / Review)',
    't-col-name': 'List Name',
    't-col-verdict': 'Verdict',
    't-col-evidence': 'Detail Page Evidence',
    't-col-action': 'Action',
    't-empty-results': 'No records yet. Try Dry-Run with 10–20 users first.',
    't-logs-card': 'Live Execution Logs',
    't-empty-logs': 'Waiting to start...',
  };

  function applyLocale(locale) {
    isEn = Boolean(locale && !String(locale).toLowerCase().startsWith('zh'));
    if (!isEn) return;
    document.documentElement.lang = 'en';
    for (const [id, text] of Object.entries(I18N_EN)) {
      const el = $(id);
      if (el) el.textContent = text;
    }
    const modeSel = $('select-mode');
    if (modeSel) {
      modeSel.options[0].textContent = 'Dry-Run Verify Only (do not unblock)';
      modeSel.options[1].textContent = 'Verify & Unblock Confirmed Deactivated';
    }
    const stratSel = $('select-strategy');
    if (stratSel) {
      stratSel.options[0].textContent = 'Auto (prefer profile button, fallback to list button)';
      stratSel.options[1].textContent = 'Always return to list row button';
    }
  }

  async function detectHostLocale() {
    try {
      const res = await fetch('/app-context');
      if (res.ok) {
        const data = await res.json();
        const loc = data?.uiLocale || data?.locale || data?.context?.uiLocale || data?.context?.locale;
        if (loc) applyLocale(loc);
      }
    } catch {
      // Fallback stays zh-CN
    }
  }

  channel.onmessage = function (event) {
    const data = event && event.data;
    if (!data || !data.reqId) return;
    const entry = pending.get(data.reqId);
    if (!entry) return;

    if (data.type === 'panel-ack') {
      entry.acked = true;
      if (entry.retryTimer) {
        clearInterval(entry.retryTimer);
        entry.retryTimer = null;
      }
      return;
    }

    if (data.type === 'panel-rpc-result') {
      if (entry.retryTimer) clearInterval(entry.retryTimer);
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      pending.delete(data.reqId);
      if (data.ok) {
        entry.resolve(data.result);
      } else {
        entry.reject(new Error(data.message || data.errorCode || 'RPC failed'));
      }
    }
  };

  async function wakeBrain() {
    try {
      await fetch('/wake');
    } catch {
      // Best-effort wake
    }
  }

  async function rpc(method, params, timeoutMs) {
    await wakeBrain();
    const reqId = `r_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const payload = { type: 'panel-rpc', reqId, method, params: params || {} };

    return new Promise((resolve, reject) => {
      const entry = {
        acked: false,
        resolve,
        reject,
        retryTimer: null,
        timeoutTimer: null,
      };
      pending.set(reqId, entry);

      channel.postMessage(payload);
      let attempts = 0;
      entry.retryTimer = setInterval(() => {
        if (entry.acked) {
          clearInterval(entry.retryTimer);
          entry.retryTimer = null;
          return;
        }
        attempts++;
        if (attempts >= 12) {
          clearInterval(entry.retryTimer);
          entry.retryTimer = null;
          return;
        }
        channel.postMessage(payload);
      }, 350);

      entry.timeoutTimer = setTimeout(() => {
        if (entry.retryTimer) clearInterval(entry.retryTimer);
        pending.delete(reqId);
        reject(new Error(isEn ? 'Timed out waiting for plugin worker' : '等待插件后台响应超时'));
      }, timeoutMs || 35000);
    });
  }

  function updateCacheBadge() {
    const el = $('cache-badge');
    if (el) {
      el.textContent = isEn
        ? `Cached Active: ${cachedActiveKeys.length}`
        : `已缓存活跃账号：${cachedActiveKeys.length}`;
    }
  }

  async function loadConfig() {
    try {
      const res = await fetch('/kv');
      if (!res.ok) return;
      const cfg = await res.json();
      if (!cfg || typeof cfg !== 'object') return;
      if (cfg.adbPath) $('input-adb-path').value = cfg.adbPath;
      if (cfg.mode) $('select-mode').value = cfg.mode;
      if (cfg.unblockStrategy) $('select-strategy').value = cfg.unblockStrategy;
      if (cfg.maxInspect) $('input-max-inspect').value = String(cfg.maxInspect);
      if (cfg.batchRemoveLimit) $('input-batch-remove').value = String(cfg.batchRemoveLimit);
      if (cfg.minDelayMs) $('input-min-delay').value = String(cfg.minDelayMs);
      if (cfg.maxDelayMs) $('input-max-delay').value = String(cfg.maxDelayMs);
      if (typeof cfg.strictDualSignal === 'boolean') $('chk-strict-dual').checked = cfg.strictDualSignal;
      if (typeof cfg.skipCachedActive === 'boolean') $('chk-skip-cached').checked = cfg.skipCachedActive;
      if (Array.isArray(cfg.cachedActiveKeys)) {
        cachedActiveKeys = cfg.cachedActiveKeys.slice(0, 2000);
      }
      updateCacheBadge();
    } catch {
      // Ignore initial empty kv
    }
  }

  function readFormConfig() {
    return {
      adbPath: $('input-adb-path').value.trim(),
      serial: $('select-device').value,
      mode: $('select-mode').value,
      unblockStrategy: $('select-strategy').value,
      maxInspect: Number($('input-max-inspect').value) || 50,
      batchRemoveLimit: Number($('input-batch-remove').value) || 20,
      minDelayMs: Number($('input-min-delay').value) || 1500,
      maxDelayMs: Number($('input-max-delay').value) || 3000,
      strictDualSignal: $('chk-strict-dual').checked,
      skipCachedActive: $('chk-skip-cached').checked,
    };
  }

  async function persistConfig() {
    const cfg = readFormConfig();
    // Keep /kv payload well under 64KB limit (1500 12-char keys ~= 22KB)
    const keysToSave = cachedActiveKeys.slice(-1800);
    await fetch('/kv', {
      method: 'PUT',
      body: JSON.stringify({
        ...cfg,
        cachedActiveKeys: keysToSave,
      }),
    });
    updateCacheBadge();
  }

  function appendLocalLog(level, message) {
    const box = $('log-box');
    const empty = box.querySelector('.log-empty');
    if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = `log-line ${level}`;
    const ts = new Date().toLocaleTimeString();
    div.textContent = `[${ts}] ${message}`;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function setStatusPill(kind, text) {
    const pill = $('device-status-pill');
    pill.className = `status-dot ${kind || ''}`;
    pill.textContent = text;
  }

  async function refreshDevices() {
    setStatusPill('warn', isEn ? 'Checking...' : '检测中...');
    try {
      const cfg = readFormConfig();
      const info = await rpc('adb/status', { adbPath: cfg.adbPath, serial: cfg.serial });
      const select = $('select-device');
      const prev = select.value;
      select.innerHTML = '';
      const autoOpt = document.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = isEn ? 'Auto-select first ready device' : '自动选择首台就绪设备';
      select.appendChild(autoOpt);

      for (const dev of info.devices || []) {
        const opt = document.createElement('option');
        opt.value = dev.serial;
        opt.textContent = `${dev.model} (${dev.serial}) [${dev.state}]`;
        select.appendChild(opt);
      }
      if (prev && (info.devices || []).some((d) => d.serial === prev)) {
        select.value = prev;
      }

      if (!info.adb || !info.adb.available) {
        setStatusPill('err', isEn ? 'adb missing' : '未找到 adb');
        $('device-meta').textContent = isEn
          ? 'No adb binary found. Enable Android automation in Cindy Settings or enter a custom adb path.'
          : '未检测到 adb。请在 Cindy「设置 → 自动操作」开启 Android 自动操作，或在下方手动填写 adb 路径。';
        return;
      }

      const readyCount = (info.devices || []).filter((d) => d.ready).length;
      if (readyCount === 0) {
        setStatusPill('warn', isEn ? 'No device' : '未连接手机');
        $('device-meta').textContent = isEn
          ? `adb ready (${info.adb.source}), 0 authorized devices connected.`
          : `adb 已就绪（来源：${info.adb.source}），当前未检测到已授权的 Android 设备或模拟器。`;
        return;
      }

      const fgText = info.foreground?.packageName
        ? (info.foreground.isXhs
            ? (isEn ? 'Foreground: Xiaohongshu' : '当前前台：小红书 App')
            : (isEn ? `Foreground: ${info.foreground.packageName}` : `当前前台：${info.foreground.packageName}（请切换到小红书黑名单页）`))
        : '';

      setStatusPill('ok', isEn ? `${readyCount} device(s) ready` : `已连接 ${readyCount} 台设备`);
      $('device-meta').textContent = `${info.adb.version} · ${info.selectedSerial || ''} ${fgText ? '· ' + fgText : ''}`;
    } catch (err) {
      setStatusPill('err', isEn ? 'Check failed' : '检测失败');
      $('device-meta').textContent = err.message || String(err);
    }
  }

  async function inspectScreen() {
    $('btn-inspect').disabled = true;
    try {
      const cfg = readFormConfig();
      const data = await rpc('blacklist/inspect_screen', {
        adbPath: cfg.adbPath,
        serial: cfg.serial,
        includeScreenshot: true,
        strictDualSignal: cfg.strictDualSignal,
      }, 45000);

      $('inspect-card').classList.remove('hidden');
      const summary = {
        detectedPage: data.detectedPage,
        foreground: data.foreground,
        screenSize: data.screenSize,
        risk: data.risk,
        dialog: data.dialog?.isDialog ? data.dialog : undefined,
        blacklistRows: (data.blacklist?.rows || []).map((r) => ({
          index: r.index,
          displayName: r.displayName,
          actionButton: r.actionButton?.label || null,
          profileTapPoint: r.profileTapPoint,
        })),
        profileVerdict:
          data.profile?.pageType === 'profile_detail'
            ? {
                verdict: data.profile.verdict,
                reason: data.profile.reason,
                signals: data.profile.signals,
                directUnblockButton: data.profile.directUnblockButton?.label || null,
              }
            : data.profile?.pageType,
      };

      const container = $('inspect-summary');
      container.innerHTML = '';
      const heading = document.createElement('div');
      heading.textContent = isEn
        ? `Page: ${data.detectedPage} · Rows detected: ${data.blacklist?.rowCount || 0}`
        : `识别页面：${data.detectedPage} · 检测到列表行：${data.blacklist?.rowCount || 0} 条`;
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(summary, null, 2);
      container.appendChild(heading);
      container.appendChild(pre);

      const shotWrap = $('inspect-shot-wrap');
      const shotImg = $('inspect-shot');
      if (data.screenshotBase64) {
        shotImg.src = `data:image/png;base64,${data.screenshotBase64}`;
        shotWrap.classList.remove('hidden');
      } else {
        shotWrap.classList.add('hidden');
      }
      appendLocalLog('info', isEn ? `Screen inspected: ${data.detectedPage}` : `已完成当前屏探测：${data.detectedPage}`);
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    } finally {
      $('btn-inspect').disabled = false;
    }
  }

  function renderJob(job) {
    if (!job) return;
    latestJob = job;

    const statusLabels = isEn
      ? { idle: 'Idle', running: 'Running', completed: 'Done', stopped: 'Stopped', error: 'Error' }
      : { idle: '空闲', running: '运行中', completed: '已完成', stopped: '已停止', error: '异常' };

    $('stat-status').textContent = statusLabels[job.status] || job.status || 'idle';
    const s = job.stats || {};
    $('stat-checked').textContent = String(s.checked || 0);
    $('stat-deactivated').textContent = String(s.deactivated || 0);
    $('stat-unblocked').textContent = String(s.unblocked || 0);
    $('stat-suspected').textContent = String(s.suspected || 0);
    $('stat-skipped').textContent = String(s.skippedCached || 0);

    const running = job.status === 'running';
    $('btn-start').disabled = running;
    $('btn-stop').disabled = !running;
    $('current-target-label').textContent = job.currentTarget?.displayName
      ? (isEn ? `Checking: ${job.currentTarget.displayName}` : `正在核验：${job.currentTarget.displayName}`)
      : (job.stopReason ? String(job.stopReason) : '');

    // Render findings table
    const items = job.items || [];
    $('results-count').textContent = isEn ? `${items.length} item(s)` : `${items.length} 条`;
    const tbody = $('results-tbody');
    tbody.innerHTML = '';
    if (items.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'empty-cell';
      td.textContent = isEn ? 'No deactivated or suspected accounts found yet.' : '暂未命中已注销或待核对账号。';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const item of items) {
        const tr = document.createElement('tr');

        const tdName = document.createElement('td');
        tdName.textContent = item.displayName || item.rowKey;

        const tdVerdict = document.createElement('td');
        const tag = document.createElement('span');
        if (item.verdict === 'CONFIRMED_DEACTIVATED') {
          tag.className = 'tag tag-deactivated';
          tag.textContent = isEn ? 'Deactivated' : '确认已注销';
        } else if (item.verdict === 'SUSPECTED_REVIEW') {
          tag.className = 'tag tag-suspected';
          tag.textContent = isEn ? 'Review' : '单信号待核对';
        } else {
          tag.className = 'tag tag-other';
          tag.textContent = item.verdict;
        }
        tdVerdict.appendChild(tag);

        const tdEv = document.createElement('td');
        const sig = item.signals || {};
        tdEv.textContent = [sig.matchedNameText, sig.redIdRawText].filter(Boolean).join(' · ') || item.reason || '-';

        const tdAct = document.createElement('td');
        tdAct.textContent = item.actionTaken || '-';

        tr.append(tdName, tdVerdict, tdEv, tdAct);
        tbody.appendChild(tr);
      }
    }

    // Render logs
    const logs = job.logs || [];
    if (logs.length > 0) {
      const box = $('log-box');
      box.innerHTML = '';
      for (const entry of logs) {
        const div = document.createElement('div');
        div.className = `log-line ${entry.level || 'info'}`;
        const t = entry.at ? new Date(entry.at).toLocaleTimeString() : '';
        div.textContent = `[${t}] ${entry.message}`;
        box.appendChild(div);
      }
      box.scrollTop = box.scrollHeight;
    }

    // Merge newly verified active account keys into persistent cache
    if (Array.isArray(job.newActiveKeys) && job.newActiveKeys.length > 0) {
      const merged = new Set(cachedActiveKeys);
      let added = 0;
      for (const k of job.newActiveKeys) {
        if (!merged.has(k)) {
          merged.add(k);
          added++;
        }
      }
      if (added > 0) {
        cachedActiveKeys = Array.from(merged).slice(-1800);
        updateCacheBadge();
      }
    }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const res = await rpc('blacklist/job_status', {}, 15000);
        const job = res?.job;
        if (!job) return;
        renderJob(job);
        if (job.status !== 'running') {
          clearInterval(pollTimer);
          pollTimer = null;
          await persistConfig();
        }
      } catch (err) {
        appendLocalLog('warn', `轮询状态失败：${err.message || err}`);
      }
    }, 1000);
  }

  async function startRun() {
    const cfg = readFormConfig();
    await persistConfig();
    try {
      const res = await rpc('blacklist/start', {
        ...cfg,
        cachedActiveKeys: cfg.skipCachedActive ? cachedActiveKeys : [],
      }, 25000);
      renderJob(res.job);
      startPolling();
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    }
  }

  async function stopRun() {
    try {
      const res = await rpc('blacklist/stop', {}, 15000);
      if (res?.job) renderJob(res.job);
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    }
  }

  function exportJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      cachedActiveCount: cachedActiveKeys.length,
      job: latestJob,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-report-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  $('btn-refresh-device').addEventListener('click', refreshDevices);
  $('btn-inspect').addEventListener('click', inspectScreen);
  $('btn-close-inspect').addEventListener('click', () => $('inspect-card').classList.add('hidden'));
  $('btn-start').addEventListener('click', startRun);
  $('btn-stop').addEventListener('click', stopRun);
  $('btn-save-cfg').addEventListener('click', async () => {
    await persistConfig();
    appendLocalLog('success', isEn ? 'Settings saved.' : '参数已保存。');
  });
  $('btn-clear-cache').addEventListener('click', async () => {
    cachedActiveKeys = [];
    await persistConfig();
    appendLocalLog('info', isEn ? 'Active account cache cleared.' : '已清空活跃账号缓存，下次将从头重新核验。');
  });
  $('btn-export').addEventListener('click', exportJson);

  (async function init() {
    await detectHostLocale();
    await loadConfig();
    await refreshDevices();
    try {
      const res = await rpc('blacklist/job_status', {}, 10000);
      if (res?.job && res.job.status !== 'idle') {
        renderJob(res.job);
        if (res.job.status === 'running') startPolling();
      }
    } catch {
      // Ignore if worker not yet active
    }
  })();
})();
