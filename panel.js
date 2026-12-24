(function () {
  'use strict';

  const CHANNEL_NAME = 'xhs-blacklist-cleaner';
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map();

  let pollTimer = null;
  let cachedActiveKeys = [];
  let latestJob = null;
  let reportItems = [];
  let selectedKeys = new Set();
  let currentFilter = 'all';
  let isEn = false;

  const $ = (id) => document.getElementById(id);

  const I18N_EN = {
    't-title': 'XHS Blacklist Cleaner Console',
    't-badge': 'Scan Report First · Review & Delete',
    't-subtitle':
      '1. Scan your blacklist, open profiles to verify "用户已注销" + "小红书号：(null)", capture screenshots, and sort deactivated users to the top. 2. Review & check entries, then unblock automatically via Message → ... → Blacklist Switch OFF.',
    'btn-refresh-device': 'Refresh Device',
    'btn-inspect': 'Inspect Screen',
    't-device-card': 'Step 1: Connect Device (iPhone Mirroring / Android)',
    't-label-driver': 'Control Driver',
    't-label-device': 'Target Device',
    't-label-adb': 'Custom adb Path (optional)',
    't-config-card': 'Step 2: Scan Strategy & Rate Limits',
    't-label-scope': 'Scan Scope (1,500-user scale)',
    't-label-max-inspect': 'Max Profiles to Verify',
    't-label-batch-remove': 'Max Unblocks per Batch',
    't-label-delay': 'Delay After Unblock (ms)',
    't-chk-shots': 'Capture list-row & profile-header evidence screenshots',
    't-strict-dual': 'Strict dual-signal (require BOTH deactivated name AND null Red ID)',
    't-skip-cached': 'Resume mode: skip previously verified active accounts',
    'btn-scan': '1. Scan & Build Report (Read-Only)',
    'btn-stop': 'Stop Now',
    'btn-export-html': 'Export HTML Report',
    'btn-export-json': 'Export JSON',
    'btn-clear-cache': 'Reset Active Cache',
    't-stat-status': 'Status',
    't-stat-listed': 'Rows Seen',
    't-stat-checked': 'Profiles Verified',
    't-stat-deactivated': 'Deactivated',
    't-stat-unblocked': 'Unblocked',
    't-stat-suspected': 'Review Needed',
    't-inspect-card': 'Live Screen Inspector',
    'btn-close-inspect': 'Hide',
    't-results-card': 'Step 3: Blacklist Report & Selection (Deactivated Sorted First)',
    'btn-select-deactivated': 'Select All Deactivated',
    'btn-select-none': 'Clear Selection',
    't-logs-card': 'Live Logs',
  };

  function applyLocale(locale) {
    isEn = Boolean(locale && !String(locale).toLowerCase().startsWith('zh'));
    if (!isEn) return;
    document.documentElement.lang = 'en';
    for (const [id, text] of Object.entries(I18N_EN)) {
      const el = $(id);
      if (el) el.textContent = text;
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
      // Keep zh-CN default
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
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(data.message || data.errorCode || 'RPC failed'));
    }
  };

  async function rpc(method, params, timeoutMs) {
    try { await fetch('/wake'); } catch {}
    const reqId = `r_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const payload = { type: 'panel-rpc', reqId, method, params: params || {} };

    return new Promise((resolve, reject) => {
      const entry = { acked: false, resolve, reject, retryTimer: null, timeoutTimer: null };
      pending.set(reqId, entry);
      channel.postMessage(payload);
      let attempts = 0;
      entry.retryTimer = setInterval(() => {
        if (entry.acked || ++attempts >= 12) {
          clearInterval(entry.retryTimer);
          entry.retryTimer = null;
          return;
        }
        channel.postMessage(payload);
      }, 350);
      entry.timeoutTimer = setTimeout(() => {
        if (entry.retryTimer) clearInterval(entry.retryTimer);
        pending.delete(reqId);
        reject(new Error(isEn ? 'Timed out waiting for worker' : '等待插件后台响应超时'));
      }, timeoutMs || 35000);
    });
  }

  function updateCacheBadge() {
    $('cache-badge').textContent = isEn
      ? `Cached Active: ${cachedActiveKeys.length}`
      : `已缓存活跃账号：${cachedActiveKeys.length}`;
  }

  function updateSelectionUi() {
    const count = selectedKeys.size;
    const delBtn = $('btn-delete-selected');
    const running = latestJob && latestJob.status === 'running';
    delBtn.disabled = running || count === 0;
    delBtn.textContent = isEn ? `2. Delete Selected (${count})` : `2. 删除选中账号 (${count})`;
    $('results-count').textContent = isEn
      ? `Total ${reportItems.length} · Selected ${count}`
      : `共 ${reportItems.length} 条 · 已勾选 ${count} 条`;
  }

  function updateDriverUi() {
    const driver = $('select-driver').value;
    const isMirror = driver === 'iphone_mirror';
    $('adb-fields').classList.toggle('hidden', isMirror);
    const hint = $('t-prep-hint');
    if (isMirror) {
      hint.innerHTML = isEn
        ? 'Open macOS <strong>iPhone Mirroring</strong>, navigate to Xiaohongshu <strong>Me → Settings → Privacy → Blacklist</strong>, keep the window visible, and grant Screen Recording + Accessibility permissions.'
        : '请先在 Mac 打开系统自带的「iPhone 镜像」并进入小红书 <strong>我 → 设置 → 隐私设置 → 黑名单</strong>，保持窗口可见且授予「屏幕录制」与「辅助功能」权限。';
    } else {
      hint.innerHTML = isEn
        ? 'Open Xiaohongshu <strong>Me → Settings → Privacy → Blacklist</strong> on Android. Xiaomi/Redmi devices also require "USB Debugging (Security Settings)" to allow simulated taps.'
        : '先在小红书进入 <strong>我 → 设置 → 隐私设置 → 黑名单</strong>。小米/红米手机需在开发者选项中开启「USB 调试（安全设置）」，否则仅可读取无法模拟点击（亦可用电脑安卓模拟器）。';
    }
  }

  async function loadConfig() {
    try {
      const res = await fetch('/kv');
      if (!res.ok) return;
      const cfg = await res.json();
      if (!cfg || typeof cfg !== 'object') return;
      if (cfg.driver === 'iphone_mirror' || cfg.driver === 'adb') {
        $('select-driver').value = cfg.driver;
      }
      if (cfg.adbPath) $('input-adb-path').value = cfg.adbPath;
      if (cfg.scanScope) $('select-scope').value = cfg.scanScope;
      if (cfg.maxInspect) $('input-max-inspect').value = String(cfg.maxInspect);
      if (cfg.batchRemoveLimit) $('input-batch-remove').value = String(cfg.batchRemoveLimit);
      if (cfg.minDelayMs) $('input-min-delay').value = String(cfg.minDelayMs);
      if (cfg.maxDelayMs) $('input-max-delay').value = String(cfg.maxDelayMs);
      if (typeof cfg.captureScreenshots === 'boolean') $('chk-screenshots').checked = cfg.captureScreenshots;
      if (typeof cfg.strictDualSignal === 'boolean') $('chk-strict-dual').checked = cfg.strictDualSignal;
      if (typeof cfg.skipCachedActive === 'boolean') $('chk-skip-cached').checked = cfg.skipCachedActive;
      if (Array.isArray(cfg.cachedActiveKeys)) cachedActiveKeys = cfg.cachedActiveKeys.slice(0, 1800);
      updateCacheBadge();
      updateDriverUi();
    } catch {}
  }

  function readFormConfig() {
    return {
      driver: $('select-driver').value || 'iphone_mirror',
      adbPath: $('input-adb-path').value.trim(),
      serial: $('select-device').value,
      scanScope: $('select-scope').value,
      maxInspect: Number($('input-max-inspect').value) || 100,
      batchRemoveLimit: Number($('input-batch-remove').value) || 20,
      minDelayMs: Number($('input-min-delay').value) || 1500,
      maxDelayMs: Number($('input-max-delay').value) || 3000,
      captureScreenshots: $('chk-screenshots').checked,
      strictDualSignal: $('chk-strict-dual').checked,
      skipCachedActive: $('chk-skip-cached').checked,
    };
  }

  async function persistConfig() {
    const cfg = readFormConfig();
    await fetch('/kv', {
      method: 'PUT',
      body: JSON.stringify({ ...cfg, cachedActiveKeys: cachedActiveKeys.slice(-1800) }),
    });
    updateCacheBadge();
  }

  function appendLocalLog(level, message) {
    const box = $('log-box');
    const empty = box.querySelector('.log-empty');
    if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = `log-line ${level}`;
    div.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function openLightbox(src) {
    $('lightbox-img').src = src;
    $('lightbox').classList.remove('hidden');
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
      const info = await rpc('driver/status', {
        driver: cfg.driver,
        adbPath: cfg.adbPath,
        serial: cfg.serial,
      }, 60000);

      if (cfg.driver === 'iphone_mirror') {
        const m = info.mirror || {};
        if (m.unsupportedPlatform) {
          setStatusPill('err', isEn ? 'macOS only' : '仅限 macOS');
          $('device-meta').textContent = m.message || (isEn ? 'iPhone Mirroring requires macOS 15+.' : 'iPhone 镜像模式仅支持 macOS 15+，请切换到 Android ADB 模式。');
          return;
        }
        if (!m.found) {
          setStatusPill('warn', isEn ? 'Window not found' : '未打开镜像');
          $('device-meta').textContent = isEn
            ? 'iPhone Mirroring window not found. Open iPhone Mirroring on your Mac and keep it visible.'
            : '未检测到打开的「iPhone 镜像」窗口。请先在 Mac 打开并解锁 iPhone 镜像（勿最小化）。';
          return;
        }
        const srOk = m.screenRecordingGranted !== false;
        const axOk = m.accessibilityGranted !== false;
        const w = m.window || {};
        const permStr = isEn
          ? `ScreenRec:${srOk ? 'OK' : 'NO'} · Accessibility:${axOk ? 'OK' : 'NO'}`
          : `屏幕录制:${srOk ? '已授权' : '未授权'} · 辅助功能:${axOk ? '已授权' : '未授权'}`;
        if (!srOk || !axOk) {
          setStatusPill('warn', isEn ? 'Permission needed' : '缺少权限');
        } else {
          setStatusPill('ok', isEn ? 'Mirror Ready' : '镜像已就绪');
        }
        $('device-meta').textContent = `${w.owner || 'iPhone镜像'} (${Math.round(w.width || 0)}×${Math.round(w.height || 0)}, wid=${w.id || '-'}) · ${permStr}`;
        return;
      }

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
      if (prev && (info.devices || []).some((d) => d.serial === prev)) select.value = prev;

      if (!info.adb?.available) {
        setStatusPill('err', isEn ? 'adb missing' : '未找到 adb');
        $('device-meta').textContent = isEn
          ? 'No adb binary found. Enable Android automation in Cindy Settings or set custom adb path.'
          : '未找到 adb。请在 Cindy「设置 → 自动操作」开启 Android 自动化或填写自定义路径。';
        return;
      }
      const readyCount = (info.devices || []).filter((d) => d.ready).length;
      if (readyCount === 0) {
        setStatusPill('warn', isEn ? 'No device' : '未连接设备');
        $('device-meta').textContent = `adb (${info.adb.source}) 已就绪，当前 0 台已授权设备。`;
        return;
      }
      const fgText = info.foreground?.packageName
        ? (info.foreground.isXhs ? '前台：小红书 App' : `前台：${info.foreground.packageName}`)
        : '';
      setStatusPill('ok', isEn ? `${readyCount} ready` : `已连接 ${readyCount} 台`);
      $('device-meta').textContent = `${info.adb.version} · ${info.selectedSerial || ''} ${fgText ? '· ' + fgText : ''}`;
    } catch (err) {
      setStatusPill('err', isEn ? 'Error' : '检测失败');
      $('device-meta').textContent = err.message || String(err);
    }
  }

  async function inspectScreen() {
    $('btn-inspect').disabled = true;
    try {
      const cfg = readFormConfig();
      const data = await rpc('blacklist/inspect_screen', {
        driver: cfg.driver,
        adbPath: cfg.adbPath,
        serial: cfg.serial,
        includeScreenshot: true,
        strictDualSignal: cfg.strictDualSignal,
      }, 60000);

      $('inspect-card').classList.remove('hidden');
      const summary = {
        driver: data.driver || cfg.driver,
        detectedPage: data.detectedPage,
        foreground: data.foreground,
        window: data.window,
        screenSize: data.screenSize,
        risk: data.risk,
        blacklistRows: (data.blacklist?.rows || []).map((r) => ({
          index: r.index,
          displayName: r.displayName,
          listLooksDeactivated: r.listLooksDeactivated,
          profileTapPoint: r.profileTapPoint || r.relTap,
        })),
        profile: data.profile?.pageType === 'profile_detail' ? {
          verdict: data.profile.verdict,
          reason: data.profile.reason,
          signals: data.profile.signals,
          hasMessageButton: Boolean(data.profile.messageButton),
        } : undefined,
        chatPage: data.chatPage?.isChatPage ? data.chatPage : undefined,
        chatSettings: data.chatSettings?.isChatSettingsPage ? data.chatSettings : undefined,
      };
      const container = $('inspect-summary');
      container.innerHTML = '';
      const heading = document.createElement('div');
      heading.textContent = `引擎：${data.driver || cfg.driver} · 识别页面：${data.detectedPage} · 黑名单行：${data.blacklist?.rowCount || 0} 条`;
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(summary, null, 2);
      container.append(heading, pre);

      if (data.screenshotDataUrl) {
        $('inspect-shot').src = data.screenshotDataUrl;
        $('inspect-shot-wrap').classList.remove('hidden');
      } else {
        $('inspect-shot-wrap').classList.add('hidden');
      }
      appendLocalLog('info', `探测当前屏完成：${data.detectedPage}`);
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    } finally {
      $('btn-inspect').disabled = false;
    }
  }

  function renderTable() {
    const tbody = $('results-tbody');
    tbody.innerHTML = '';
    const filtered = currentFilter === 'all'
      ? reportItems
      : reportItems.filter((it) => it.verdict === currentFilter);

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'empty-cell';
      td.textContent = isEn ? 'No matching items.' : '当前筛选条件下暂无记录。';
      tr.appendChild(td);
      tbody.appendChild(tr);
      updateSelectionUi();
      return;
    }

    for (const item of filtered) {
      const tr = document.createElement('tr');

      // Checkbox
      const tdChk = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedKeys.has(item.rowKey);
      cb.disabled = item.actionTaken === 'unblocked' || item.verdict === 'ACTIVE';
      cb.addEventListener('change', () => {
        if (cb.checked) selectedKeys.add(item.rowKey);
        else selectedKeys.delete(item.rowKey);
        updateSelectionUi();
      });
      tdChk.appendChild(cb);

      // List info + list screenshot
      const tdList = document.createElement('td');
      const nameDiv = document.createElement('div');
      nameDiv.style.fontWeight = '600';
      nameDiv.textContent = item.displayName || item.rowKey;
      tdList.appendChild(nameDiv);
      if (item.listScreenshot) {
        const img = document.createElement('img');
        img.className = 'thumb-row';
        img.src = item.listScreenshot;
        img.alt = item.displayName || 'list row';
        img.addEventListener('click', () => openLightbox(item.listScreenshot));
        tdList.appendChild(img);
      }

      // Profile status screenshot
      const tdProf = document.createElement('td');
      if (item.profileScreenshot) {
        const img = document.createElement('img');
        img.className = 'thumb-profile';
        img.src = item.profileScreenshot;
        img.alt = 'profile detail';
        img.addEventListener('click', () => openLightbox(item.profileScreenshot));
        tdProf.appendChild(img);
      } else {
        tdProf.textContent = item.verdict === 'ACTIVE' ? (isEn ? '(Active)' : '（活跃未截图）') : '-';
      }

      // Verdict + dual signal evidence
      const tdEv = document.createElement('td');
      const tag = document.createElement('span');
      if (item.verdict === 'CONFIRMED_DEACTIVATED') {
        tag.className = 'tag tag-deactivated';
        tag.textContent = isEn ? 'Confirmed Deactivated' : '确认已注销（双信号）';
      } else if (item.verdict === 'SUSPECTED_REVIEW') {
        tag.className = 'tag tag-suspected';
        tag.textContent = isEn ? 'Review Needed' : '单信号待核对';
      } else if (item.verdict === 'ACTIVE') {
        tag.className = 'tag tag-active';
        tag.textContent = isEn ? 'Active' : '活跃账号';
      } else {
        tag.className = 'tag tag-other';
        tag.textContent = item.verdict;
      }
      tdEv.appendChild(tag);
      const evDiv = document.createElement('div');
      evDiv.className = 'evidence-text';
      const sig = item.signals || {};
      evDiv.textContent = [sig.matchedNameText, sig.redIdRawText].filter(Boolean).join(' · ') || item.reason || '-';
      tdEv.appendChild(evDiv);

      // Action status
      const tdAct = document.createElement('td');
      const statusMap = {
        pending_review: isEn ? 'Ready to delete' : '待用户确认删除',
        unblocked: isEn ? 'Unblocked' : '已解除拉黑',
        unblock_failed: isEn ? 'Failed' : '移除失败',
        skipped_fail_closed: isEn ? 'Skipped (Review)' : '已跳过待核对',
        kept: isEn ? 'Kept' : '保留',
      };
      tdAct.textContent = statusMap[item.actionTaken] || item.actionTaken || '-';
      if (item.error) {
        const errEl = document.createElement('div');
        errEl.className = 'evidence-text';
        errEl.textContent = item.error;
        tdAct.appendChild(errEl);
      }

      tr.append(tdChk, tdList, tdProf, tdEv, tdAct);
      tbody.appendChild(tr);
    }
    updateSelectionUi();
  }

  function mergeItemsIntoReport(incomingItems, mode) {
    if (!Array.isArray(incomingItems) || incomingItems.length === 0) return;
    if (mode === 'scan') {
      reportItems = incomingItems.slice();
      // Auto-select ONLY dual-signal CONFIRMED_DEACTIVATED items
      selectedKeys = new Set(
        reportItems
          .filter((it) => it.verdict === 'CONFIRMED_DEACTIVATED' && it.actionTaken !== 'unblocked')
          .map((it) => it.rowKey)
      );
    } else {
      // Merge deletion results back into existing reportItems
      const byKey = new Map(reportItems.map((it) => [it.rowKey, it]));
      for (const upd of incomingItems) {
        const existing = byKey.get(upd.rowKey);
        if (existing) {
          existing.actionTaken = upd.actionTaken;
          existing.error = upd.error;
          existing.unblockMethod = upd.unblockMethod;
          if (upd.actionTaken === 'unblocked') selectedKeys.delete(upd.rowKey);
        } else {
          reportItems.push(upd);
        }
      }
    }
    renderTable();
  }

  function renderJob(job) {
    if (!job) return;
    latestJob = job;

    const statusLabels = isEn
      ? { idle: 'Idle', running: 'Running', completed: 'Done', stopped: 'Stopped', error: 'Error' }
      : { idle: '空闲', running: '运行中', completed: '已完成', stopped: '已停止', error: '异常' };

    $('stat-status').textContent = statusLabels[job.status] || job.status || 'idle';
    const s = job.stats || {};
    $('stat-listed').textContent = String(s.listedTotal || 0);
    $('stat-checked').textContent = String(s.checked || 0);
    $('stat-deactivated').textContent = String(s.deactivated || 0);
    $('stat-unblocked').textContent = String(s.unblocked || 0);
    $('stat-suspected').textContent = String(s.suspected || 0);

    const running = job.status === 'running';
    $('btn-scan').disabled = running;
    $('btn-stop').disabled = !running;
    $('current-target-label').textContent = job.currentTarget?.displayName
      ? `正在处理：${job.currentTarget.displayName}`
      : (job.stopReason ? String(job.stopReason) : '');

    mergeItemsIntoReport(job.items, job.mode);

    if (Array.isArray(job.logs) && job.logs.length > 0) {
      const box = $('log-box');
      box.innerHTML = '';
      for (const entry of job.logs) {
        const div = document.createElement('div');
        div.className = `log-line ${entry.level || 'info'}`;
        const t = entry.at ? new Date(entry.at).toLocaleTimeString() : '';
        div.textContent = `[${t}] ${entry.message}`;
        box.appendChild(div);
      }
      box.scrollTop = box.scrollHeight;
    }

    if (Array.isArray(job.newActiveKeys) && job.newActiveKeys.length > 0) {
      const merged = new Set(cachedActiveKeys);
      let added = 0;
      for (const k of job.newActiveKeys) {
        if (!merged.has(k)) { merged.add(k); added++; }
      }
      if (added > 0) {
        cachedActiveKeys = Array.from(merged).slice(-1800);
        updateCacheBadge();
      }
    }
    updateSelectionUi();
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      try {
        const res = await rpc('blacklist/job_status', {}, 15000);
        if (!res?.job) return;
        renderJob(res.job);
        if (res.job.status !== 'running') {
          clearInterval(pollTimer);
          pollTimer = null;
          await persistConfig();
        }
      } catch (err) {
        appendLocalLog('warn', `轮询状态失败：${err.message || err}`);
      }
    }, 1000);
  }

  async function startScan() {
    const cfg = readFormConfig();
    await persistConfig();
    try {
      const res = await rpc('blacklist/start', {
        ...cfg,
        mode: 'scan',
        cachedActiveKeys: cfg.skipCachedActive ? cachedActiveKeys : [],
      }, 25000);
      renderJob(res.job);
      startPolling();
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    }
  }

  async function startDeleteSelected() {
    if (selectedKeys.size === 0) return;
    const cfg = readFormConfig();
    const chosen = reportItems.filter((it) => selectedKeys.has(it.rowKey));
    const names = Array.from(new Set(chosen.map((it) => it.displayName).filter(Boolean)));
    try {
      const res = await rpc('blacklist/start', {
        ...cfg,
        mode: 'delete_selected',
        selectedRowKeys: Array.from(selectedKeys),
        selectedDisplayNames: names,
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

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function exportHtmlReport() {
    const rowsHtml = reportItems
      .map((it) => {
        const sig = it.signals || {};
        const ev = [sig.matchedNameText, sig.redIdRawText].filter(Boolean).join(' · ') || it.reason || '-';
        const listImg = it.listScreenshot ? `<img src="${it.listScreenshot}" style="max-width:180px;max-height:54px;border-radius:6px;display:block;margin-top:4px">` : '';
        const profImg = it.profileScreenshot ? `<img src="${it.profileScreenshot}" style="max-width:220px;max-height:96px;border-radius:8px;display:block">` : '-';
        return `<tr>
          <td><strong>${escapeHtml(it.displayName || it.rowKey)}</strong>${listImg}</td>
          <td>${profImg}</td>
          <td><b>${escapeHtml(it.verdict)}</b><div style="color:#666;font-size:12px">${escapeHtml(ev)}</div></td>
          <td>${escapeHtml(it.actionTaken || '-')}</td>
        </tr>`;
      })
      .join('\n');

    const s = latestJob?.stats || {};
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>小红书黑名单清理报告</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:1100px;margin:24px auto;padding:0 16px;color:#1a1a1a}
table{width:100%;border-collapse:collapse;margin-top:16px}th,td{border-bottom:1px solid #e5e7eb;padding:10px;text-align:left;vertical-align:middle}
th{background:#f8fafc;font-size:13px}.stats{display:flex;gap:14px;flex-wrap:wrap;margin:14px 0}.stat{padding:10px 14px;border:1px solid #e5e7eb;border-radius:10px;min-width:120px}</style>
</head><body><h1>小红书黑名单清理报告</h1><p>导出时间：${escapeHtml(new Date().toLocaleString())}</p>
<div class="stats">
<div class="stat"><div>扫描列表行</div><h2>${s.listedTotal || reportItems.length}</h2></div>
<div class="stat"><div>核验详情页</div><h2>${s.checked || 0}</h2></div>
<div class="stat"><div>确认已注销</div><h2 style="color:#16a34a">${s.deactivated || 0}</h2></div>
<div class="stat"><div>已解除拉黑</div><h2 style="color:#e02442">${s.unblocked || 0}</h2></div>
<div class="stat"><div>单信号待核对</div><h2 style="color:#d97706">${s.suspected || 0}</h2></div>
</div>
<table><thead><tr><th>列表信息与截图</th><th>详情页状态截图</th><th>判定与双信号证据</th><th>执行状态</th></tr></thead>
<tbody>${rowsHtml || '<tr><td colspan="4">无记录</td></tr>'}</tbody></table></body></html>`;

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-report-${Date.now()}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportJsonReport() {
    const payload = {
      exportedAt: new Date().toISOString(),
      cachedActiveCount: cachedActiveKeys.length,
      job: latestJob,
      reportItems,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-report-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  $('select-driver').addEventListener('change', async () => {
    updateDriverUi();
    await persistConfig();
    await refreshDevices();
  });
  $('btn-refresh-device').addEventListener('click', refreshDevices);
  $('btn-inspect').addEventListener('click', inspectScreen);
  $('btn-close-inspect').addEventListener('click', () => $('inspect-card').classList.add('hidden'));
  $('btn-scan').addEventListener('click', startScan);
  $('btn-delete-selected').addEventListener('click', startDeleteSelected);
  $('btn-stop').addEventListener('click', stopRun);
  $('btn-export-html').addEventListener('click', exportHtmlReport);
  $('btn-export-json').addEventListener('click', exportJsonReport);
  $('btn-clear-cache').addEventListener('click', async () => {
    cachedActiveKeys = [];
    await persistConfig();
    appendLocalLog('info', '已清空活跃账号缓存。');
  });
  $('btn-select-deactivated').addEventListener('click', () => {
    selectedKeys = new Set(
      reportItems
        .filter((it) => it.verdict === 'CONFIRMED_DEACTIVATED' && it.actionTaken !== 'unblocked')
        .map((it) => it.rowKey)
    );
    renderTable();
  });
  $('btn-select-none').addEventListener('click', () => {
    selectedKeys.clear();
    renderTable();
  });
  $('btn-close-lightbox').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });

  $('filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    currentFilter = btn.dataset.filter || 'all';
    for (const el of $('filter-group').querySelectorAll('.chip')) {
      el.classList.toggle('active', el === btn);
    }
    renderTable();
  });

  (async function init() {
    await detectHostLocale();
    await loadConfig();
    updateDriverUi();
    await refreshDevices();
    try {
      const res = await rpc('blacklist/job_status', {}, 10000);
      if (res?.job && res.job.status !== 'idle') {
        renderJob(res.job);
        if (res.job.status === 'running') startPolling();
      }
    } catch {}
  })();
})();
