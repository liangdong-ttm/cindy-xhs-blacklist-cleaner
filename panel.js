(function () {
  'use strict';

  const CHANNEL_NAME = 'xhs-blacklist-cleaner';
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const pending = new Map();

  let pollTimer = null;
  let cachedActiveKeys = [];
  let latestJob = null;
  let reportItems = [];
  let auditFrames = [];
  let seenAuditIds = new Set();
  let selectedKeys = new Set();
  let currentFilter = 'actionable';
  let currentAuditFilter = 'all';
  let lightboxFrames = [];
  let lightboxIndex = 0;
  let isEn = false;

  const $ = (id) => document.getElementById(id);

  const STAGE_LABEL_ZH = {
    blacklist_view: '黑名单屏',
    tap_row: '点击行',
    profile_verified: '详情核验',
    tap_message: '点发私信',
    tap_chat_more: '点右上...',
    unblock_before: '解除拉黑前',
    tap_confirm_dialog: '弹窗确认',
    unblock_after: '已删留痕',
    nav_recover: '自动寻路',
    inspect: '手动探测',
  };

  const STAGE_LABEL_EN = {
    blacklist_view: 'Blacklist',
    tap_row: 'Tap Row',
    profile_verified: 'Profile',
    tap_message: 'Tap Msg',
    tap_chat_more: 'Tap ...',
    unblock_before: 'Before Off',
    tap_confirm_dialog: 'Confirm',
    unblock_after: 'Unblocked',
    nav_recover: 'Auto Route',
    inspect: 'Inspect',
  };

  const I18N_EN = {
    't-title': 'XHS Blacklist Cleaner Console',
    't-badge': 'Visual Audit Trail · Dual Engine',
    't-subtitle':
      '1. High-speed blacklist scan streaming every page, red-crosshair click target, and dual-signal profile verification directly into this console. 2. Review sorted deactivated accounts, check targets, and unblock via Message → ... → Blacklist Switch OFF with before/after screenshot proof.',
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
    't-chk-shots': 'Full visual audit trail (blacklist screens, crosshair clicks, profile & delete before/after proof)',
    't-strict-dual': 'Strict dual-signal (require BOTH deactivated name AND null Red ID)',
    't-skip-cached': 'Resume mode: skip previously verified active accounts',
    'btn-scan': '1. Scan & Build Report (Read-Only)',
    'btn-stop': 'Stop Now',
    'btn-export-html': 'Export HTML Audit Report',
    'btn-export-json': 'Export JSON',
    'btn-clear-cache': 'Reset Active Cache',
    't-stat-status': 'Status',
    't-stat-listed': 'Rows Seen',
    't-stat-checked': 'Profiles Verified',
    't-stat-deactivated': 'Deactivated',
    't-stat-unblocked': 'Unblocked',
    't-stat-speed': 'Frame Speed / Audit',
    't-inspect-card': 'Live Screen Inspector',
    'btn-close-inspect': 'Hide',
    't-audit-card': 'Live Screen Monitor & Click Audit Timeline',
    'btn-clear-audit': 'Clear Gallery',
    't-results-card': 'Step 3: Blacklist Report & Selection (Deactivated Sorted First)',
    'btn-select-deactivated': 'Select All Deactivated',
    'btn-select-none': 'Clear Selection',
    't-logs-card': 'Live Logs',
  };

  function stageLabel(stage) {
    return (isEn ? STAGE_LABEL_EN : STAGE_LABEL_ZH)[stage] || stage || 'Frame';
  }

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
    } catch {}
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
      }, timeoutMs || 45000);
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
    const isAdb = driver === 'adb';
    $('adb-fields').classList.toggle('hidden', !isAdb);
    const hint = $('t-prep-hint');
    if (driver === 'mac_app') {
      hint.innerHTML = isEn
        ? 'Open the <strong>Mac Xiaohongshu App</strong>, log in, and go to <strong>Settings → Privacy → Blacklist</strong>. Native macOS Accessibility reads exact nodes at any window size or resolution.'
        : '请先在 Mac 打开 <strong>Mac 版小红书 App</strong> 并进入 <strong>设置 → 隐私设置 → 黑名单</strong>（也支持自动寻路）。通过系统原生无障碍树精准识别，<strong>完全无视窗口缩放与分辨率变化</strong>。';
    } else if (driver === 'iphone_mirror') {
      hint.innerHTML = isEn
        ? 'Open macOS <strong>iPhone Mirroring</strong>, navigate to Xiaohongshu <strong>Me → Settings → Privacy → Blacklist</strong>, keep the window visible, and grant Screen Recording + Accessibility permissions.'
        : '请先在 Mac 打开系统自带的「iPhone 镜像」并进入小红书 <strong>我 → 设置 → 隐私设置 → 黑名单</strong>，保持窗口可见且授予「屏幕录制」与「辅助功能」权限。';
    } else {
      hint.innerHTML = isEn
        ? '<strong>Experimental placeholder:</strong> Android ADB has not yet been fully verified across devices. Mac users should prefer the Mac Xiaohongshu App or iPhone Mirroring.'
        : '<strong>实验性占位支持：</strong>Android ADB 尚未做多机型完整验收。Mac 用户强烈建议优先切换「Mac 版小红书」或「iPhone 镜像」；如试用安卓请先跑「预检查模式（只读）」。';
    }
  }

  async function loadConfig() {
    try {
      const res = await fetch('/kv');
      if (!res.ok) return;
      const cfg = await res.json();
      if (!cfg || typeof cfg !== 'object') return;
      if (cfg.driver === 'mac_app' || cfg.driver === 'iphone_mirror' || cfg.driver === 'adb') {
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
      driver: $('select-driver').value || 'mac_app',
      adbPath: $('input-adb-path').value.trim(),
      serial: $('select-device').value,
      scanScope: $('select-scope').value,
      maxInspect: Math.max(1, Math.min(1500, Number($('input-max-inspect').value) || 200)),
      batchRemoveLimit: Math.max(1, Math.min(50, Number($('input-batch-remove').value) || 5)),
      minDelayMs: Number($('input-min-delay').value) || 1500,
      maxDelayMs: Number($('input-max-delay').value) || 3000,
      captureScreenshots: $('chk-screenshots').checked,
      strictDualSignal: $('chk-strict-dual').checked,
      skipCachedActive: $('chk-skip-cached').checked,
    };
  }

  function updateOperationSummary(job) {
    const cfg = readFormConfig();
    const s = (job && job.stats) || {};
    const checked = s.checked || 0;
    const unblocked = s.unblocked || 0;
    const listed = s.listedTotal || 0;
    const deactivated = s.deactivated || 0;
    const errors = s.errors || 0;

    $('stat-checked').textContent = `${checked} / ${cfg.maxInspect}`;
    $('stat-unblocked').textContent = `${unblocked} / ${cfg.batchRemoveLimit}`;

    const bannerEl = $('op-summary-text');
    if (!bannerEl) return;
    if (!job || job.status === 'idle') {
      bannerEl.innerHTML = isEn
        ? `Safety cap active: max <strong>${cfg.batchRemoveLimit}</strong> unblocks/batch, max <strong>${cfg.maxInspect}</strong> profile checks/run (configurable in Cindy Plugin Settings).`
        : `安全护栏生效中：当前单次最多解除拉黑 <strong>${cfg.batchRemoveLimit} 人</strong>、单次最多核验 <strong>${cfg.maxInspect} 人</strong>（可在 Cindy 插件设置页或上方随时调整）。`;
      return;
    }
    const stopReasonLabels = {
      END_OF_LIST: isEn ? 'End of list' : '已扫至列表底部',
      EMPTY_OR_END_OF_LIST: isEn ? 'List empty or end reached' : '黑名单为空或已至底部',
      ALL_SELECTED_DELETED: isEn ? 'All selected unblocked' : '已勾选目标全部解除完成',
      BATCH_REMOVE_LIMIT_REACHED: isEn ? 'Batch safety cap reached' : '已达单批安全上限自动暂停',
      MAX_INSPECT_REACHED: isEn
        ? 'Inspect cap reached (list not finished — raise cap in Advanced Options)'
        : '已达单轮核验上限（列表尚未到底，可在高级选项调高上限后继续）',
      MAX_SCROLLS_REACHED: isEn ? 'Max scroll cap reached' : '已达最大翻屏上限',
      TARGET_STALLED_OR_CAPTCHA: isEn
        ? 'Stalled or visual captcha suspected — halted safely'
        : '疑似遇到图形验证码或页面卡死，已紧急停机保护',
      SELECTED_TARGET_NOT_FOUND: isEn
        ? 'Selected target not found — re-run precheck to refresh'
        : '未定位到剩余已勾选目标，建议重新运行预检查刷新清单',
      NOT_ON_BLACKLIST_PAGE: isEn ? 'Not on Blacklist page' : '未进入黑名单页，请手动打开 设置 → 隐私设置 → 黑名单',
      RISK_CONTROL_DETECTED: isEn ? 'Risk control triggered — paused' : '检测到风控提示，已紧急停机',
      USER_STOPPED: isEn ? 'Stopped by user' : '已手动停止',
    };
    const reasonText = job.stopReason ? (stopReasonLabels[job.stopReason] || job.stopReason) : '';
    const reasonHint = reasonText ? `（${escapeHtml(reasonText)}）` : '';
    bannerEl.innerHTML = isEn
      ? `Current batch: listed <strong>${listed}</strong> · checked <strong>${checked}/${cfg.maxInspect}</strong> · deactivated <strong>${deactivated}</strong> · unblocked <strong>${unblocked}/${cfg.batchRemoveLimit}</strong> · errors <strong>${errors}</strong> · audit shots <strong>${auditFrames.length}</strong> ${reasonHint}`
      : `本轮操作数量：扫描列表 <strong>${listed} 行</strong> · 核验详情 <strong>${checked} / ${cfg.maxInspect} 人</strong> · 确认已注销 <strong>${deactivated} 人</strong> · 实际解除拉黑 <strong>${unblocked} / ${cfg.batchRemoveLimit} 人</strong> · 异常 <strong>${errors}</strong> · 留痕截图 <strong>${auditFrames.length} 张</strong> ${reasonHint}`;
  }

  async function persistConfig() {
    const cfg = readFormConfig();
    await fetch('/kv', {
      method: 'PUT',
      body: JSON.stringify({ ...cfg, cachedActiveKeys: cachedActiveKeys.slice(-1800) }),
    });
    channel.postMessage({ type: 'settings-changed', source: 'panel' });
    updateCacheBadge();
    updateOperationSummary(latestJob);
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

  function showLightboxAt(frames, index) {
    if (!frames || frames.length === 0) return;
    lightboxFrames = frames;
    lightboxIndex = Math.max(0, Math.min(frames.length - 1, index));
    const cur = lightboxFrames[lightboxIndex];
    $('lightbox-img').src = cur.imageDataUrl || cur.src;
    const idxText = lightboxFrames.length > 1 ? ` (${lightboxIndex + 1}/${lightboxFrames.length})` : '';
    $('lightbox-title').textContent = (cur.label || '截图预览') + idxText;
    $('btn-lb-prev').classList.toggle('hidden', lightboxFrames.length <= 1);
    $('btn-lb-next').classList.toggle('hidden', lightboxFrames.length <= 1);
    $('btn-lb-prev').disabled = lightboxIndex <= 0;
    $('btn-lb-next').disabled = lightboxIndex >= lightboxFrames.length - 1;
    $('lightbox').classList.remove('hidden');
  }

  function openLightbox(src, label) {
    showLightboxAt([{ imageDataUrl: src, label: label || '截图预览' }], 0);
  }

  function setStatusPill(kind, text) {
    const pill = $('device-status-pill');
    pill.className = `status-dot ${kind || ''}`;
    pill.textContent = text;
  }

  function pushLocalAuditFrame(frame) {
    if (!frame || !frame.imageDataUrl) return;
    const id = frame.id || `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (seenAuditIds.has(id)) return;
    seenAuditIds.add(id);
    const normalized = { ...frame, id };
    auditFrames.push(normalized);
    if (auditFrames.length > 180) {
      auditFrames.splice(0, auditFrames.length - 180);
    }
    renderLiveMonitor(normalized);
    renderAuditStrip();
  }

  function renderLiveMonitor(frame) {
    if (!frame || !frame.imageDataUrl) return;
    const img = $('live-monitor-img');
    img.src = frame.imageDataUrl;
    img.classList.remove('hidden');
    img.onclick = () => openLightbox(frame.imageDataUrl, frame.label || stageLabel(frame.stage));
    $('t-live-placeholder').classList.add('hidden');
    $('live-stage-pill').textContent = stageLabel(frame.stage);
    $('live-time-label').textContent = frame.at ? new Date(frame.at).toLocaleTimeString() : new Date().toLocaleTimeString();
    $('live-caption').textContent = frame.label || '';
  }

  function filterAuditFrames() {
    if (currentAuditFilter === 'blacklist') {
      return auditFrames.filter((f) => f.stage === 'blacklist_view' || f.stage === 'inspect');
    }
    if (currentAuditFilter === 'actions') {
      return auditFrames.filter((f) => f.stage !== 'blacklist_view');
    }
    return auditFrames;
  }

  function renderAuditStrip() {
    const filtered = filterAuditFrames();
    $('audit-count').textContent = isEn
      ? `${auditFrames.length} audit frames recorded · Click any frame to inspect`
      : `已记录 ${auditFrames.length} 帧操作截图 · 点击任意画面可放大逐帧回看`;

    const strip = $('audit-strip');
    strip.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'audit-empty';
      empty.textContent = isEn
        ? 'No audit frames yet. Click Inspect Screen or Start Scan to stream live frames here.'
        : '暂无操作留痕帧。运行扫描或删除后，每次查看黑名单、点击头像、核验主页、关闭拉黑开关的截图都会按时间顺序沉淀在这里。';
      strip.appendChild(empty);
      return;
    }

    // Show newest frames first so the user sees the latest click & deletion proof immediately
    const ordered = filtered.slice().reverse();
    ordered.forEach((frame, idx) => {
      const card = document.createElement('div');
      card.className = 'audit-frame-card';
      card.addEventListener('click', () => showLightboxAt(ordered, idx));

      const img = document.createElement('img');
      img.src = frame.imageDataUrl;
      img.alt = frame.label || frame.stage;

      const meta = document.createElement('div');
      meta.className = 'audit-frame-meta';
      const badge = document.createElement('span');
      badge.className = `stage-badge stage-${frame.stage || 'blacklist_view'}`;
      badge.textContent = stageLabel(frame.stage);
      const time = document.createElement('span');
      time.className = 'muted';
      time.style.fontSize = '10px';
      time.textContent = frame.at ? new Date(frame.at).toLocaleTimeString() : '';
      meta.append(badge, time);

      const label = document.createElement('div');
      label.className = 'audit-frame-label';
      label.textContent = frame.label || stageLabel(frame.stage);

      card.append(img, meta, label);
      strip.appendChild(card);
    });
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

      if (cfg.driver === 'mac_app') {
        const m = info.macApp || {};
        if (m.unsupportedPlatform) {
          setStatusPill('err', isEn ? 'macOS only' : '仅限 macOS');
          $('device-meta').textContent = m.message || 'Mac 版小红书模式仅支持 macOS，请切换到 Android ADB 模式。';
          return;
        }
        if (!m.found) {
          setStatusPill('warn', isEn ? 'App not open' : '未打开小红书');
          $('device-meta').textContent = isEn
            ? 'Mac Xiaohongshu App window not found. Open RedNote/小红书 on Mac and keep it visible.'
            : '未检测到打开的「Mac 版小红书」窗口。请先打开小红书 App（勿最小化）并进入设置 → 隐私设置 → 黑名单。';
          return;
        }
        const axOk = m.accessibilityGranted !== false;
        const srOk = m.screenRecordingGranted !== false;
        const w = m.window || {};
        const permStr = isEn
          ? `AX:${axOk ? 'OK' : 'NO'} · ScreenRec:${srOk ? 'OK' : 'NO'}`
          : `辅助功能(AX):${axOk ? '已授权' : '未授权'} · 屏幕录制:${srOk ? '已授权' : '未授权'}`;
        setStatusPill(!axOk ? 'warn' : 'ok', !axOk ? (isEn ? 'AX Needed' : '缺少辅助功能') : (isEn ? 'Mac App Ready' : 'Mac 版已就绪'));
        $('device-meta').textContent = `${w.title || '小红书'} (${Math.round(w.width || 0)}×${Math.round(w.height || 0)} · AX无障碍自适配) · ${permStr}`;
        return;
      }

      if (cfg.driver === 'iphone_mirror') {
        const m = info.mirror || {};
        if (m.unsupportedPlatform) {
          setStatusPill('err', isEn ? 'macOS only' : '仅限 macOS');
          $('device-meta').textContent = m.message || 'iPhone 镜像模式仅支持 macOS 15+，请切换到 Android ADB 模式。';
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
        const sckTag = m.sckSupported ? ' · SCK内存加速' : '';
        const permStr = isEn
          ? `ScreenRec:${srOk ? 'OK' : 'NO'} · Accessibility:${axOk ? 'OK' : 'NO'}`
          : `屏幕录制:${srOk ? '已授权' : '未授权'} · 辅助功能:${axOk ? '已授权' : '未授权'}`;
        setStatusPill(!srOk || !axOk ? 'warn' : 'ok', !srOk || !axOk ? (isEn ? 'Permission needed' : '缺少权限') : (isEn ? 'Mirror Ready' : '镜像已就绪'));
        $('device-meta').textContent = `${w.owner || 'iPhone镜像'} (${Math.round(w.width || 0)}×${Math.round(w.height || 0)}, wid=${w.id || '-'}${sckTag}) · ${permStr}`;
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
        $('device-meta').textContent = '未找到 adb。请在 Cindy「设置 → 自动操作」开启 Android 自动化或填写自定义路径。';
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
      const timing = typeof data.captureMs === 'number' ? ` · 抓屏 ${data.captureMs}ms + OCR ${data.ocrMs || 0}ms` : '';
      const summary = {
        driver: data.driver || cfg.driver,
        backend: data.backend,
        detectedPage: data.detectedPage,
        paused: data.paused?.paused ? data.paused : undefined,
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
      heading.textContent = `引擎：${data.driver || cfg.driver} · 识别页面：${data.detectedPage} · 黑名单行：${data.blacklist?.rowCount || 0} 条${timing}`;
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(summary, null, 2);
      container.append(heading, pre);

      if (data.screenshotDataUrl) {
        $('inspect-shot').src = data.screenshotDataUrl;
        $('inspect-shot-wrap').classList.remove('hidden');
        pushLocalAuditFrame({
          stage: data.detectedPage === 'blacklist_list' ? 'blacklist_view' : 'inspect',
          label: `手动探测：${data.detectedPage} (${data.blacklist?.rowCount || 0} 行)`,
          at: new Date().toISOString(),
          imageDataUrl: data.screenshotDataUrl,
        });
      } else {
        $('inspect-shot-wrap').classList.add('hidden');
      }
      if (data.detectedPage === 'mirror_paused') {
        setStatusPill('warn', isEn ? 'Mirror Paused' : '镜像已息屏/暂停');
        $('device-meta').textContent = isEn
          ? 'iPhone Mirroring is paused or asleep. Click Resume / unlock iPhone Mirroring first.'
          : `检测到 iPhone 镜像处于「${data.paused?.matchedText || '连接暂停/息屏'}」状态，请先点亮或点击镜像窗口里的「继续」再运行。`;
        appendLocalLog('warn', $('device-meta').textContent);
      } else {
        appendLocalLog('info', `探测当前屏完成：${data.detectedPage}${timing}`);
      }
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    } finally {
      $('btn-inspect').disabled = false;
    }
  }

  function updateFilterChipCounts() {
    const fg = $('filter-group');
    if (!fg) return;
    let deact = 0;
    let susp = 0;
    let active = 0;
    for (const it of reportItems) {
      if (it.verdict === 'CONFIRMED_DEACTIVATED' || it.verdict === 'CANDIDATE_DEACTIVATED') deact++;
      else if (it.verdict === 'SUSPECTED_REVIEW') susp++;
      else if (it.verdict === 'ACTIVE') active++;
    }
    const actionable = deact + susp;
    const labels = isEn
      ? {
          actionable: `Actionable (${actionable})`,
          CONFIRMED_DEACTIVATED: `Deactivated (${deact})`,
          SUSPECTED_REVIEW: `Review (${susp})`,
          ACTIVE: `Active (${active})`,
          all: `All (${reportItems.length})`,
        }
      : {
          actionable: `待处理 (${actionable})`,
          CONFIRMED_DEACTIVATED: `确认已注销 (${deact})`,
          SUSPECTED_REVIEW: `待核对 (${susp})`,
          ACTIVE: `活跃 (${active})`,
          all: `全部 (${reportItems.length})`,
        };
    for (const chip of fg.querySelectorAll('.chip')) {
      const key = chip.dataset.filter;
      if (labels[key]) chip.textContent = labels[key];
    }
  }

  function renderTable() {
    updateFilterChipCounts();
    const tbody = $('results-tbody');
    tbody.innerHTML = '';
    const filtered =
      currentFilter === 'all'
        ? reportItems
        : currentFilter === 'actionable'
        ? reportItems.filter(
            (it) =>
              it.verdict === 'CONFIRMED_DEACTIVATED' ||
              it.verdict === 'CANDIDATE_DEACTIVATED' ||
              it.verdict === 'SUSPECTED_REVIEW'
          )
        : currentFilter === 'CONFIRMED_DEACTIVATED'
        ? reportItems.filter((it) => it.verdict === 'CONFIRMED_DEACTIVATED' || it.verdict === 'CANDIDATE_DEACTIVATED')
        : reportItems.filter((it) => it.verdict === currentFilter);

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'empty-cell';
      td.textContent =
        currentFilter === 'actionable' && reportItems.length > 0
          ? (isEn
              ? `Scanned ${reportItems.length} accounts — 0 deactivated accounts found. Click "All" to view active rows.`
              : `已扫描 ${reportItems.length} 人，暂未发现已注销或待核对账号（点击「全部」可查看活跃列表）。`)
          : (isEn ? 'No matching items.' : '当前筛选条件下暂无记录。');
      tr.appendChild(td);
      tbody.appendChild(tr);
      updateSelectionUi();
      return;
    }

    for (const item of filtered) {
      const tr = document.createElement('tr');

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

      const tdList = document.createElement('td');
      const nameDiv = document.createElement('div');
      nameDiv.style.fontWeight = '600';
      nameDiv.textContent = item.displayName || item.rowKey;
      tdList.appendChild(nameDiv);
      if (item.locationHint) {
        const locDiv = document.createElement('div');
        locDiv.className = 'muted';
        locDiv.style.fontSize = '11px';
        locDiv.textContent = item.locationHint;
        tdList.appendChild(locDiv);
      }
      if (item.listScreenshot) {
        const img = document.createElement('img');
        img.className = 'thumb-row';
        img.src = item.listScreenshot;
        img.alt = item.displayName || 'list row';
        img.addEventListener('click', () => openLightbox(item.listScreenshot, `列表行截图：${item.displayName}`));
        tdList.appendChild(img);
      }

      const tdProf = document.createElement('td');
      if (item.profileScreenshot) {
        const img = document.createElement('img');
        img.className = 'thumb-profile';
        img.src = item.profileScreenshot;
        img.alt = 'profile header';
        img.addEventListener('click', () => openLightbox(item.profileScreenshot, `详情页核验截图：${item.displayName}`));
        tdProf.appendChild(img);
      } else {
        tdProf.innerHTML = '<span class="muted">-</span>';
      }

      const tdVerdict = document.createElement('td');
      const tag = document.createElement('span');
      const verdictMap = {
        CONFIRMED_DEACTIVATED: ['tag-deactivated', isEn ? 'Deactivated (2-Signal)' : '确认已注销（双信号）'],
        CANDIDATE_DEACTIVATED: ['tag-deactivated', isEn ? 'Deactivated (2-Signal on Unblock)' : '疑似已注销（清理前自动双信号复核）'],
        SUSPECTED_REVIEW: ['tag-suspected', isEn ? 'Review Needed' : '单信号待核对'],
        ACTIVE: ['tag-active', isEn ? 'Active' : '活跃账号'],
      };
      const [cls, label] = verdictMap[item.verdict] || ['tag-other', item.verdict || '-'];
      tag.className = `tag ${cls}`;
      tag.textContent = label;
      tdVerdict.appendChild(tag);

      const ev = document.createElement('div');
      ev.className = 'evidence-text';
      const sig = item.signals || {};
      const parts = [];
      if (sig.matchedNameText) parts.push(`名称: ${sig.matchedNameText}`);
      if (sig.redIdRawText) parts.push(sig.redIdRawText);
      else if (sig.redIdValue) parts.push(`小红书号: ${sig.redIdValue}`);
      ev.textContent = parts.join(' · ') || item.reason || '-';
      tdVerdict.appendChild(ev);

      const tdAction = document.createElement('td');
      const actionMap = {
        pending_review: isEn ? 'Pending review' : '待勾选删除',
        unblocked: isEn ? 'Unblocked ✓' : '已解除拉黑 ✓',
        kept: isEn ? 'Kept' : '保留',
        needs_review: isEn ? 'Manual check' : '待人工核对',
        unblock_failed: isEn ? 'Failed' : '解除失败',
        skipped: isEn ? 'Skipped' : '已跳过',
      };
      const actDiv = document.createElement('div');
      actDiv.style.fontWeight = item.actionTaken === 'unblocked' ? '600' : '400';
      if (item.actionTaken === 'unblocked') actDiv.style.color = '#15803d';
      actDiv.textContent = actionMap[item.actionTaken] || item.actionTaken || '-';
      tdAction.appendChild(actDiv);

      if (item.error) {
        const errDiv = document.createElement('div');
        errDiv.style.color = '#dc2626';
        errDiv.style.fontSize = '11px';
        errDiv.textContent = item.error;
        tdAction.appendChild(errDiv);
      }

      if (Array.isArray(item.proofShots) && item.proofShots.length > 0) {
        const proofWrap = document.createElement('div');
        proofWrap.className = 'proof-mini-row';
        item.proofShots.slice(0, 5).forEach((shot, sIdx) => {
          const tImg = document.createElement('img');
          tImg.className = 'proof-mini-thumb';
          tImg.src = shot.imageDataUrl;
          tImg.title = shot.label || stageLabel(shot.stage);
          tImg.addEventListener('click', () => showLightboxAt(item.proofShots, sIdx));
          proofWrap.appendChild(tImg);
        });
        const btnProof = document.createElement('button');
        btnProof.type = 'button';
        btnProof.className = 'btn btn-ghost btn-sm';
        btnProof.textContent = isEn
          ? `Audit (${item.proofShots.length})`
          : `完整留痕 (${item.proofShots.length}张)`;
        btnProof.addEventListener('click', () => showLightboxAt(item.proofShots, 0));
        proofWrap.appendChild(btnProof);
        tdAction.appendChild(proofWrap);
      }

      tr.append(tdChk, tdList, tdProf, tdVerdict, tdAction);
      tbody.appendChild(tr);
    }
    updateSelectionUi();
  }

  function mergeItemsIntoReport(incoming, jobMode) {
    if (!Array.isArray(incoming) || incoming.length === 0) return;
    const map = new Map(reportItems.map((it) => [it.rowKey, it]));
    for (const item of incoming) {
      const prev = map.get(item.rowKey);
      const mergedProofs = [];
      const seenProofIds = new Set();
      for (const p of [...(prev?.proofShots || []), ...(item.proofShots || [])]) {
        const k = p.id || `${p.stage}_${p.at}`;
        if (seenProofIds.has(k)) continue;
        seenProofIds.add(k);
        mergedProofs.push(p);
      }
      const merged = prev
        ? {
            ...prev,
            ...item,
            listScreenshot: item.listScreenshot || prev.listScreenshot,
            profileScreenshot: item.profileScreenshot || prev.profileScreenshot,
            proofShots: mergedProofs,
          }
        : { ...item, proofShots: mergedProofs };
      map.set(item.rowKey, merged);

      if (
        (jobMode === 'precheck' || jobMode === 'scan') &&
        (merged.verdict === 'CONFIRMED_DEACTIVATED' || merged.verdict === 'CANDIDATE_DEACTIVATED') &&
        merged.actionTaken !== 'unblocked'
      ) {
        selectedKeys.add(merged.rowKey);
      }
      if (merged.actionTaken === 'unblocked') {
        selectedKeys.delete(merged.rowKey);
      }
    }
    const rank = { CONFIRMED_DEACTIVATED: 0, CANDIDATE_DEACTIVATED: 0.5, SUSPECTED_REVIEW: 1, LOAD_TIMEOUT: 2, ACTIVE: 3 };
    reportItems = Array.from(map.values()).sort((a, b) => {
      const ra = rank[a.verdict] ?? 4;
      const rb = rank[b.verdict] ?? 4;
      if (ra !== rb) return ra - rb;
      return (a.orderIndex ?? 0) - (b.orderIndex ?? 0);
    });
    renderTable();
  }

  function renderJob(job) {
    if (!job) return;
    latestJob = job;
    const s = job.stats || {};
    const statusMap = {
      idle: isEn ? 'Idle' : '空闲',
      running: isEn ? 'Running' : '运行中',
      completed: isEn ? 'Done' : '已完成',
      stopped: isEn ? 'Stopped' : '已暂停',
      failed: isEn ? 'Error' : '异常',
    };
    $('stat-status').textContent = statusMap[job.status] || job.status;
    $('stat-listed').textContent = String(s.listedTotal || 0);
    $('stat-deactivated').textContent = String(s.deactivated || 0);
    updateOperationSummary(job);

    const m = job.metrics || {};
    const framePart = m.avgFrameMs ? `${m.avgFrameMs}ms/帧` : '-';
    $('stat-speed').textContent = `${framePart} · ${auditFrames.length}张`;

    const running = job.status === 'running';
    $('btn-scan').disabled = running;
    $('btn-stop').disabled = !running;
    $('current-target-label').textContent = job.currentTarget?.displayName
      ? `正在处理：${job.currentTarget.displayName}`
      : (job.stopReason ? String(job.stopReason) : '');

    if (Array.isArray(job.auditFrames) && job.auditFrames.length > 0) {
      let added = false;
      for (const f of job.auditFrames) {
        if (!f || !f.id || seenAuditIds.has(f.id)) continue;
        seenAuditIds.add(f.id);
        auditFrames.push(f);
        added = true;
      }
      if (auditFrames.length > 180) {
        auditFrames.splice(0, auditFrames.length - 180);
      }
      if (added) {
        renderAuditStrip();
        $('stat-speed').textContent = `${framePart} · ${auditFrames.length}张`;
      }
    }
    if (job.liveFrame) {
      renderLiveMonitor(job.liveFrame);
    }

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
    }, 600);
  }

  async function startScan() {
    const cfg = readFormConfig();
    await persistConfig();
    // Fresh precheck starts with a clean report table so prior runs never inflate counts
    reportItems = [];
    selectedKeys.clear();
    renderTable();
    try {
      const res = await rpc('blacklist/start', {
        ...cfg,
        mode: 'precheck',
        cachedActiveKeys: cfg.skipCachedActive ? cachedActiveKeys : [],
      }, 45000);
      renderJob(res.job);
      startPolling();
    } catch (err) {
      appendLocalLog('error', err.message || String(err));
    }
  }

  function promptDeleteSelected() {
    if (selectedKeys.size === 0) return;
    const cfg = readFormConfig();
    const planned = Math.min(selectedKeys.size, cfg.batchRemoveLimit);
    const bar = $('delete-confirm-bar');
    const txt = $('delete-confirm-text');
    if (!bar || !txt) {
      executeDeleteSelected();
      return;
    }
    txt.innerHTML = isEn
      ? `About to unblock up to <strong>${planned}</strong> of <strong>${selectedKeys.size}</strong> selected account(s) (batch safety cap: ${cfg.batchRemoveLimit}). Keep hands off mouse while running.`
      : `确认执行解除拉黑？已勾选 <strong>${selectedKeys.size} 人</strong>，受单批安全上限（<strong>${cfg.batchRemoveLimit} 人</strong>）保护，本批最多执行 <strong>${planned} 人</strong>（执行期间请勿移动鼠标）。`;
    bar.classList.remove('hidden');
  }

  async function executeDeleteSelected() {
    const bar = $('delete-confirm-bar');
    if (bar) bar.classList.add('hidden');
    if (selectedKeys.size === 0) return;
    const cfg = readFormConfig();
    const chosen = reportItems.filter((it) => selectedKeys.has(it.rowKey));
    const names = Array.from(new Set(chosen.map((it) => it.displayName).filter(Boolean)));
    const selectedItems = chosen.map((it) => ({
      rowKey: it.rowKey,
      displayName: it.displayName,
      anchor: it.anchor || null,
      locationHint: it.locationHint || null,
    }));
    try {
      const res = await rpc('blacklist/start', {
        ...cfg,
        mode: 'delete_selected',
        selectedRowKeys: Array.from(selectedKeys),
        selectedDisplayNames: names,
        selectedItems,
      }, 45000);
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
        const profImg = it.profileScreenshot ? `<img src="${it.profileScreenshot}" style="max-width:210px;max-height:92px;border-radius:8px;display:block">` : '-';
        const proofImgs = (it.proofShots || [])
          .map((p) => `<div style="display:inline-block;margin:2px;text-align:center"><img src="${p.imageDataUrl}" style="height:110px;border-radius:6px;border:1px solid #ddd;display:block"><div style="font-size:10px;color:#555;max-width:84px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(p.label || p.stage)}</div></div>`)
          .join('');
        const locLine = it.locationHint ? `<div style="color:#666;font-size:11px">${escapeHtml(it.locationHint)}</div>` : '';
        return `<tr>
          <td><strong>${escapeHtml(it.displayName || it.rowKey)}</strong>${locLine}${listImg}</td>
          <td>${profImg}</td>
          <td><b>${escapeHtml(it.verdict)}</b><div style="color:#666;font-size:12px">${escapeHtml(ev)}</div></td>
          <td><div><b>${escapeHtml(it.actionTaken || '-')}</b></div><div style="margin-top:4px">${proofImgs || '-'}</div></td>
        </tr>`;
      })
      .join('\n');

    const galleryHtml = auditFrames
      .map((f) => `<div style="width:148px;border:1px solid #e5e7eb;border-radius:10px;padding:6px;background:#fff"><img src="${f.imageDataUrl}" style="width:100%;height:220px;object-fit:contain;border-radius:6px;display:block"><div style="font-size:11px;font-weight:600;margin-top:4px">${escapeHtml(stageLabel(f.stage))}</div><div style="font-size:10.5px;color:#666">${escapeHtml(f.label || '')}</div><div style="font-size:10px;color:#999">${escapeHtml(f.at ? new Date(f.at).toLocaleTimeString() : '')}</div></div>`)
      .join('\n');

    const s = latestJob?.stats || {};
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>小红书黑名单清理留痕报告</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;max-width:1180px;margin:24px auto;padding:0 16px;color:#1a1a1a;background:#fafafa}
table{width:100%;border-collapse:collapse;margin-top:16px;background:#fff}th,td{border-bottom:1px solid #e5e7eb;padding:10px;text-align:left;vertical-align:top}
th{background:#f8fafc;font-size:13px}.stats{display:flex;gap:14px;flex-wrap:wrap;margin:14px 0}.stat{padding:10px 14px;border:1px solid #e5e7eb;border-radius:10px;min-width:120px;background:#fff}
.gallery{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}</style>
</head><body><h1>小红书黑名单清理全链路留痕报告</h1><p>导出时间：${escapeHtml(new Date().toLocaleString())} · 共保存 ${auditFrames.length} 帧操作留痕截图</p>
<div class="stats">
<div class="stat"><div>扫描列表行</div><h2>${s.listedTotal || reportItems.length}</h2></div>
<div class="stat"><div>核验详情页</div><h2>${s.checked || 0}</h2></div>
<div class="stat"><div>确认已注销</div><h2 style="color:#16a34a">${s.deactivated || 0}</h2></div>
<div class="stat"><div>已解除拉黑</div><h2 style="color:#e02442">${s.unblocked || 0}</h2></div>
<div class="stat"><div>操作留痕帧</div><h2>${auditFrames.length}</h2></div>
</div>
<h2>账号核验与删除留痕明细</h2>
<table><thead><tr><th>列表信息与截图</th><th>详情页状态截图</th><th>判定与双信号证据</th><th>执行状态与点击/删后留痕</th></tr></thead>
<tbody>${rowsHtml || '<tr><td colspan="4">无记录</td></tr>'}</tbody></table>
<h2 style="margin-top:28px">全过程操作画廊（按时间顺序）</h2>
<div class="gallery">${galleryHtml || '<p>暂无画廊截图</p>'}</div>
</body></html>`;

    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-audit-report-${Date.now()}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCsvReport() {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const headers = ['序号', '黑名单昵称', '列表位置锚点', '列表疑似已注销', '详情核验结论', '小红书号', '判定依据', '执行状态'];
    const rows = reportItems.map((it, idx) => [
      idx + 1,
      it.displayName || it.rowKey || '',
      it.locationHint || '',
      it.listLooksDeactivated ? '是' : '否',
      it.verdict || '',
      it.signals?.redIdValue || it.signals?.redIdRawText || '',
      it.reason || '',
      it.actionTaken || '',
    ]);
    const csv = '\uFEFF' + [headers, ...rows].map((r) => r.map(esc).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-precheck-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportJsonReport() {
    const payload = {
      exportedAt: new Date().toISOString(),
      cachedActiveCount: cachedActiveKeys.length,
      job: latestJob,
      reportItems,
      auditFrames,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xhs-blacklist-audit-report-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportIssueBundle() {
    $('btn-export-issue').disabled = true;
    try {
      const cfg = readFormConfig();
      const res = await rpc('diagnostics/export', {
        driver: cfg.driver,
        adbPath: cfg.adbPath,
        serial: cfg.serial,
        settings: cfg,
        captureLiveFrame: true,
      }, 45000);
      if (res?.markdown) {
        const blob = new Blob([res.markdown], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `xhs-blacklist-issue-${Date.now()}.md`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      const shotCount = Array.isArray(res?.savedScreenshots) ? res.savedScreenshots.length : 0;
      appendLocalLog(
        'success',
        `已生成问题诊断包（含 ${shotCount} 张截图 + Issue 模板）：${res?.bundleDir || '已下载'}。你也可在 Cindy 对话中直接说「提交 issue」由反馈助手引导提交。`
      );
    } catch (err) {
      appendLocalLog('error', `导出问题诊断包失败：${err.message || err}`);
    } finally {
      $('btn-export-issue').disabled = false;
    }
  }

  $('select-driver').addEventListener('change', async () => {
    updateDriverUi();
    await persistConfig();
    await refreshDevices();
  });
  $('input-batch-remove').addEventListener('change', persistConfig);
  $('input-max-inspect').addEventListener('change', persistConfig);
  $('btn-refresh-device').addEventListener('click', refreshDevices);
  $('btn-inspect').addEventListener('click', inspectScreen);
  $('btn-export-issue').addEventListener('click', exportIssueBundle);

  channel.addEventListener('message', (ev) => {
    if (ev?.data?.type === 'settings-changed' && ev.data.source !== 'panel') {
      loadConfig().then(() => updateOperationSummary(latestJob));
    }
  });
  $('btn-close-inspect').addEventListener('click', () => $('inspect-card').classList.add('hidden'));
  $('btn-scan').addEventListener('click', startScan);
  $('btn-delete-selected').addEventListener('click', promptDeleteSelected);
  if ($('btn-confirm-delete-go')) $('btn-confirm-delete-go').addEventListener('click', executeDeleteSelected);
  if ($('btn-confirm-delete-cancel')) $('btn-confirm-delete-cancel').addEventListener('click', () => $('delete-confirm-bar').classList.add('hidden'));
  $('btn-stop').addEventListener('click', stopRun);
  $('btn-export-csv').addEventListener('click', exportCsvReport);
  $('btn-export-html').addEventListener('click', exportHtmlReport);
  $('btn-export-json').addEventListener('click', exportJsonReport);
  $('btn-clear-cache').addEventListener('click', async () => {
    cachedActiveKeys = [];
    await persistConfig();
    appendLocalLog('info', '已清空活跃账号缓存。');
  });
  $('btn-clear-audit').addEventListener('click', () => {
    auditFrames = [];
    seenAuditIds.clear();
    renderAuditStrip();
  });
  $('btn-select-deactivated').addEventListener('click', () => {
    selectedKeys = new Set(
      reportItems
        .filter(
          (it) =>
            (it.verdict === 'CONFIRMED_DEACTIVATED' || it.verdict === 'CANDIDATE_DEACTIVATED') &&
            it.actionTaken !== 'unblocked'
        )
        .map((it) => it.rowKey)
    );
    renderTable();
  });
  $('btn-select-none').addEventListener('click', () => {
    selectedKeys.clear();
    renderTable();
  });
  $('btn-close-lightbox').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  $('btn-lb-prev').addEventListener('click', () => showLightboxAt(lightboxFrames, lightboxIndex - 1));
  $('btn-lb-next').addEventListener('click', () => showLightboxAt(lightboxFrames, lightboxIndex + 1));
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if ($('lightbox').classList.contains('hidden')) return;
    if (e.key === 'Escape') $('lightbox').classList.add('hidden');
    if (e.key === 'ArrowLeft' && lightboxIndex > 0) showLightboxAt(lightboxFrames, lightboxIndex - 1);
    if (e.key === 'ArrowRight' && lightboxIndex < lightboxFrames.length - 1) showLightboxAt(lightboxFrames, lightboxIndex + 1);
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

  $('audit-filter-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    currentAuditFilter = btn.dataset.auditFilter || 'all';
    for (const el of $('audit-filter-group').querySelectorAll('.chip')) {
      el.classList.toggle('active', el === btn);
    }
    renderAuditStrip();
  });

  (async function init() {
    await detectHostLocale();
    await loadConfig();
    updateDriverUi();
    updateOperationSummary(latestJob);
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
