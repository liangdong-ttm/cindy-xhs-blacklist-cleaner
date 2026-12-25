(function () {
  'use strict';

  const CHANNEL_NAME = 'xhs-blacklist-cleaner';
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const $ = (id) => document.getElementById(id);

  const DEFAULTS = {
    driver: 'mac_app',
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

  let existingKv = {};

  function clampInt(val, min, max, fallback) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function highlightPreset(val) {
    for (const btn of $('remove-presets').querySelectorAll('.preset-btn')) {
      btn.classList.toggle('active', Number(btn.dataset.val) === Number(val));
    }
  }

  function applyToForm(cfg) {
    const merged = { ...DEFAULTS, ...(cfg || {}) };
    const removeLimit = clampInt(merged.batchRemoveLimit, 1, 50, DEFAULTS.batchRemoveLimit);
    $('s-batch-remove').value = String(removeLimit);
    highlightPreset(removeLimit);
    $('s-max-inspect').value = String(clampInt(merged.maxInspect, 1, 1500, DEFAULTS.maxInspect));
    $('s-driver').value =
      merged.driver === 'adb' || merged.driver === 'iphone_mirror' || merged.driver === 'mac_app'
        ? merged.driver
        : 'mac_app';
    $('s-scope').value = merged.scanScope === 'full' ? 'full' : 'fast_named';
    $('s-min-delay').value = String(clampInt(merged.minDelayMs, 500, 15000, DEFAULTS.minDelayMs));
    $('s-max-delay').value = String(clampInt(merged.maxDelayMs, 800, 20000, DEFAULTS.maxDelayMs));
    $('s-adb-path').value = String(merged.adbPath || '');
    $('s-strict-dual').checked = merged.strictDualSignal !== false;
    $('s-screenshots').checked = merged.captureScreenshots !== false;
    $('s-skip-cached').checked = merged.skipCachedActive !== false;
  }

  function showStatus(text, isError) {
    const el = $('save-status');
    el.textContent = text;
    el.style.color = isError ? '#dc2626' : '#16a34a';
  }

  async function loadSettings() {
    try {
      const res = await fetch('/kv');
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data === 'object') existingKv = data;
      }
    } catch {}
    applyToForm(existingKv);
  }

  async function saveSettings() {
    const batchRemoveLimit = clampInt($('s-batch-remove').value, 1, 50, DEFAULTS.batchRemoveLimit);
    const maxInspect = clampInt($('s-max-inspect').value, 1, 1500, DEFAULTS.maxInspect);
    const minDelayMs = clampInt($('s-min-delay').value, 500, 15000, DEFAULTS.minDelayMs);
    const maxDelayMs = Math.max(minDelayMs, clampInt($('s-max-delay').value, 800, 20000, DEFAULTS.maxDelayMs));

    const next = {
      ...existingKv,
      driver:
        $('s-driver').value === 'adb' || $('s-driver').value === 'iphone_mirror' || $('s-driver').value === 'mac_app'
          ? $('s-driver').value
          : 'mac_app',
      defaultMode: 'precheck',
      batchRemoveLimit,
      maxInspect,
      scanScope: $('s-scope').value === 'full' ? 'full' : 'fast_named',
      minDelayMs,
      maxDelayMs,
      adbPath: $('s-adb-path').value.trim(),
      strictDualSignal: $('s-strict-dual').checked,
      captureScreenshots: $('s-screenshots').checked,
      skipCachedActive: $('s-skip-cached').checked,
    };

    try {
      const res = await fetch('/kv', {
        method: 'PUT',
        body: JSON.stringify(next),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      existingKv = next;
      applyToForm(next);
      channel.postMessage({ type: 'settings-changed', settings: next });
      showStatus(`已保存（单次最多解除拉黑 ${batchRemoveLimit} 人 · 单次核验上限 ${maxInspect} 人）`, false);
    } catch (err) {
      showStatus(`保存失败：${err.message || err}`, true);
    }
  }

  $('remove-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('.preset-btn');
    if (!btn) return;
    $('s-batch-remove').value = btn.dataset.val;
    highlightPreset(btn.dataset.val);
  });

  $('s-batch-remove').addEventListener('input', () => {
    highlightPreset($('s-batch-remove').value);
  });

  $('btn-save').addEventListener('click', saveSettings);
  $('btn-reset').addEventListener('click', async () => {
    applyToForm(DEFAULTS);
    await saveSettings();
  });

  channel.addEventListener('message', (ev) => {
    if (ev?.data?.type === 'settings-changed') {
      loadSettings();
    }
  });

  loadSettings();
})();
