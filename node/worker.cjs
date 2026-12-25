'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { resolveAdbBinary, createAdbClient } = require('./adb.cjs');
const { createRunner } = require('./runner.cjs');
const { createMirrorClient } = require('./mirror.cjs');
const { createMirrorRunner } = require('./mirror-runner.cjs');
const { createMacAppClient } = require('./mac-app.cjs');
const { createMacAppRunner } = require('./mac-app-runner.cjs');
const { saveAuditReportHtml } = require('./report-html.cjs');

const GITHUB_REPO = 'liangdong-ttm/cindy-xhs-blacklist-cleaner';
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ghost.json'), 'utf8')).version || '1.5.0';
  } catch {
    return '1.5.0';
  }
})();

let cachedAdbRunner = null;
let cachedAdbRunnerKey = null;
let cachedMirrorClient = null;
let cachedMirrorRunner = null;
let cachedMacClient = null;
let cachedMacRunner = null;
let activeRunner = null;

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function getMacClientAndRunner() {
  if (!cachedMacClient) {
    cachedMacClient = createMacAppClient();
  }
  if (!cachedMacRunner) {
    cachedMacRunner = createMacAppRunner(cachedMacClient);
  }
  return { client: cachedMacClient, runner: cachedMacRunner };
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
  if (req === 'mac_app') return 'mac_app';
  if (req === 'iphone_mirror') return 'iphone_mirror';
  if (req === 'adb') return 'adb';
  if (params.serial || params.adbPath) return 'adb';

  if (process.platform === 'darwin') {
    try {
      const { client } = getMacClientAndRunner();
      const status = await client.status();
      if (status && status.found) return 'mac_app';
    } catch {}
    try {
      const { client } = getMirrorClientAndRunner();
      const status = await client.status();
      if (status && status.found) return 'iphone_mirror';
    } catch {}
  }
  return 'adb';
}

async function ensureMacAppReady() {
  if (process.platform !== 'darwin') {
    const err = new Error('Mac 版小红书模式仅支持 macOS（Apple Silicon Mac 上安装的 App Store 小红书）。请切换到 Android ADB 模式。');
    err.code = 'UNSUPPORTED_PLATFORM';
    throw err;
  }
  const { client, runner } = getMacClientAndRunner();
  const status = await client.status();
  if (!status || !status.found) {
    const err = new Error(
      '未检测到正在运行的 Mac 版小红书窗口。请先在 Mac 上打开小红书 App 并进入 设置 → 隐私设置 → 黑名单（勿最小化）。'
    );
    err.code = 'MAC_XHS_WINDOW_NOT_FOUND';
    throw err;
  }
  if (status.accessibilityGranted === false) {
    const err = new Error(
      '缺少 macOS「辅助功能」权限，无法读取 Mac 版小红书无障碍节点或执行点击。请在 系统设置 → 隐私与安全性 → 辅助功能 中允许 Cindy / 终端。'
    );
    err.code = 'ACCESSIBILITY_DENIED';
    throw err;
  }
  return { macStatus: status, runner };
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

async function getMacAppStatus() {
  if (process.platform !== 'darwin') {
    return {
      driver: 'mac_app',
      platform: process.platform,
      macApp: { ok: false, found: false, unsupportedPlatform: true, message: 'Mac 版小红书模式仅支持 macOS。' },
    };
  }
  const { client } = getMacClientAndRunner();
  const macApp = await client.status();
  return { driver: 'mac_app', platform: process.platform, macApp };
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

  if (method === 'mac_app/status') {
    return getMacAppStatus();
  }

  if (method === 'mirror/status') {
    return getMirrorStatus();
  }

  if (method === 'driver/status') {
    const req = String(params.driver || '').trim().toLowerCase();
    if (req === 'mac_app') return getMacAppStatus();
    if (req === 'iphone_mirror') return getMirrorStatus();
    if (req === 'adb') return getAdbStatus(params);
    if (process.platform === 'darwin') {
      const macRes = await getMacAppStatus();
      if (macRes.macApp && macRes.macApp.found) return macRes;
      const mRes = await getMirrorStatus();
      if (mRes.mirror && mRes.mirror.found) return { ...mRes, macApp: macRes.macApp };
      const aRes = await getAdbStatus(params);
      return { ...aRes, macApp: macRes.macApp, mirror: mRes.mirror };
    }
    return getAdbStatus(params);
  }

  if (method === 'blacklist/inspect_screen') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'mac_app') {
      const { macStatus, runner } = await ensureMacAppReady();
      const result = await runner.inspectScreen(params);
      return { driver: 'mac_app', macApp: macStatus, ...result };
    }
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(false);
      const result = await runner.inspectScreen(params);
      return { driver: 'iphone_mirror', mirror: mirrorStatus, ...result };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    const result = await runner.inspectScreen(params);
    return { driver: 'adb', adb: adbInfo, serial: targetSerial, ...result };
  }

  if (method === 'blacklist/start') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'mac_app') {
      const { macStatus, runner } = await ensureMacAppReady();
      activeRunner = runner;
      return { driver: 'mac_app', macApp: macStatus, job: runner.startJob(params) };
    }
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(true);
      activeRunner = runner;
      return { driver: 'iphone_mirror', mirror: mirrorStatus, job: runner.startJob(params) };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    activeRunner = runner;
    return { driver: 'adb', adb: adbInfo, serial: targetSerial, job: runner.startJob(params) };
  }

  if (method === 'blacklist/run_batch') {
    const driver = await resolveEffectiveDriver(params);
    if (driver === 'mac_app') {
      const { macStatus, runner } = await ensureMacAppReady();
      activeRunner = runner;
      return { driver: 'mac_app', macApp: macStatus, job: await runner.runBatchSync(params) };
    }
    if (driver === 'iphone_mirror') {
      const { mirrorStatus, runner } = await ensureMirrorReady(true);
      activeRunner = runner;
      return { driver: 'iphone_mirror', mirror: mirrorStatus, job: await runner.runBatchSync(params) };
    }
    const { adbInfo, targetSerial, runner } = await getAdbRunnerAndClient(params);
    activeRunner = runner;
    return { driver: 'adb', adb: adbInfo, serial: targetSerial, job: await runner.runBatchSync(params) };
  }

  if (method === 'blacklist/job_status') {
    const runner = activeRunner || cachedMacRunner || cachedMirrorRunner || cachedAdbRunner;
    if (!runner) return { job: { status: 'idle', jobId: null } };
    return { job: runner.getJobStatus() };
  }

  if (method === 'blacklist/stop') {
    const runner = activeRunner || cachedMacRunner || cachedMirrorRunner || cachedAdbRunner;
    if (!runner) return { job: { status: 'idle', jobId: null } };
    return { job: runner.stopJob() };
  }

  if (method === 'report/export_html') {
    const runner = activeRunner || cachedMacRunner || cachedMirrorRunner || cachedAdbRunner;
    const job = runner ? runner.getJobStatus() : null;
    if (!job || !job.jobId) {
      return { ok: false, error: 'NO_JOB_TO_EXPORT' };
    }
    const saved = saveAuditReportHtml(job, {
      driver: params.driver || 'mac_app',
      pluginVersion: PLUGIN_VERSION,
      outputDir: params.outputDir || '',
    });
    return { ok: true, reportHtmlPath: saved.filePath, bytes: saved.bytes };
  }

  if (method === 'diagnostics/export') {
    const runner = activeRunner || cachedMacRunner || cachedMirrorRunner || cachedAdbRunner;
    const job = runner ? runner.getJobStatus() : { status: 'idle', stats: {}, logs: [], auditFrames: [] };

    let driverStatus = null;
    try {
      const drv = await resolveEffectiveDriver(params);
      driverStatus =
        drv === 'mac_app'
          ? await getMacAppStatus()
          : drv === 'iphone_mirror'
          ? await getMirrorStatus()
          : await getAdbStatus(params);
    } catch (e) {
      driverStatus = { error: e.message || String(e) };
    }

    let liveInspect = null;
    if (params.captureLiveFrame !== false) {
      try {
        const drv = await resolveEffectiveDriver(params);
        if (drv === 'mac_app') {
          const { runner: macRunner } = await ensureMacAppReady();
          liveInspect = await macRunner.inspectScreen({ includeScreenshot: true });
        } else if (drv === 'iphone_mirror') {
          const { runner: mRunner } = await ensureMirrorReady(false);
          liveInspect = await mRunner.inspectScreen({ includeScreenshot: true });
        } else {
          const { runner: aRunner } = await getAdbRunnerAndClient(params);
          liveInspect = await aRunner.inspectScreen({ includeScreenshot: true });
        }
      } catch (e) {
        liveInspect = { error: e.message || String(e) };
      }
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const baseDir = fs.existsSync(path.join(os.homedir(), 'Downloads'))
      ? path.join(os.homedir(), 'Downloads')
      : os.tmpdir();
    const bundleDir = path.join(baseDir, `xhs-blacklist-issue-${stamp}`);
    fs.mkdirSync(bundleDir, { recursive: true });

    const savedScreenshots = [];
    const writeDataUrl = (dataUrl, filename, label) => {
      if (!dataUrl || typeof dataUrl !== 'string') return;
      const m = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
      if (!m) return;
      const ext = m[1] === 'png' ? 'png' : 'jpg';
      const outPath = path.join(bundleDir, `${filename}.${ext}`);
      fs.writeFileSync(outPath, Buffer.from(m[2], 'base64'));
      savedScreenshots.push({ path: outPath, filename: path.basename(outPath), label });
    };

    const recentFrames = (job.auditFrames || []).slice(-4);
    recentFrames.forEach((f, idx) => {
      writeDataUrl(f.imageDataUrl, `0${idx + 1}_${f.stage || 'frame'}`, f.label || f.stage || '操作留痕');
    });
    if (liveInspect?.screenshotDataUrl) {
      writeDataUrl(
        liveInspect.screenshotDataUrl,
        '99_current_screen',
        `当前屏幕快照 (${liveInspect.detectedPage || 'unknown'})`
      );
    }

    const stats = job.stats || {};
    const recentLogs = (job.logs || []).slice(-25).map((l) => `[${l.at || ''}] (${l.level || 'info'}) ${l.message || ''}`);
    const sanitizedControls = Array.isArray(liveInspect?.sanitizedControls)
      ? liveInspect.sanitizedControls.slice(0, 40)
      : null;

    const envSummary = {
      pluginVersion: PLUGIN_VERSION,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      nodeVersion: process.version,
      driver: driverStatus?.driver || params.driver || 'auto',
      macAppWindow: driverStatus?.macApp?.window || null,
      macAppPermissions: driverStatus?.macApp
        ? {
            found: driverStatus.macApp.found,
            accessibilityGranted: driverStatus.macApp.accessibilityGranted,
            screenRecordingGranted: driverStatus.macApp.screenRecordingGranted,
            sckSupported: driverStatus.macApp.sckSupported,
          }
        : null,
      mirrorWindow: driverStatus?.mirror?.window || null,
      mirrorPermissions: driverStatus?.mirror
        ? {
            found: driverStatus.mirror.found,
            screenRecordingGranted: driverStatus.mirror.screenRecordingGranted,
            accessibilityGranted: driverStatus.mirror.accessibilityGranted,
            sckSupported: driverStatus.mirror.sckSupported,
          }
        : null,
      adbDevices: driverStatus?.devices || null,
      currentDetectedPage: liveInspect?.detectedPage || null,
      axNodeCount: liveInspect?.axNodeCount ?? null,
      sanitizedControls,
      settings: params.settings || null,
    };

    const controlsSection =
      sanitizedControls && sanitizedControls.length > 0
        ? [
            ``,
            `## 当前页面脱敏控件快照（仅含系统按钮/标题角色与相对坐标，已自动脱敏用户昵称）`,
            '```text',
            ...sanitizedControls.slice(0, 25).map(
              (c) =>
                `[${c.role}] "${c.label}"${c.value !== undefined && c.value !== '' ? ` val=${c.value}` : ''} rel=(${c.relCx}, ${c.relCy}) w=${c.relW}`
            ),
            '```',
          ]
        : [];

    const dbgSummary = job.debugSummary || null;
    const debugTraceSection =
      dbgSummary
        ? [
            ``,
            `## 分页与去重自检指标（Debug Telemetry）`,
            `- 结构化调试日志路径：\`${dbgSummary.debugLogPath || job.debugLogPath || '无'}\``,
            `- 滚动 \`${dbgSummary.scrolls || 0}\` 次 · 唯一去重 \`${dbgSummary.uniqueListed || 0}\` 人 · 原始可见行累计 \`${dbgSummary.rawRowsSeen || 0}\` · 拼接流长度 \`${dbgSummary.streamLen || 0}\``,
            `- 零重叠跳行告警 \`${dbgSummary.overlapZeroGaps || 0}\` 次 · 自动回顶续扫 \`${dbgSummary.topResets || 0}\` 次 · 加载转圈命中 \`${dbgSummary.spinnerHits || 0}\` 次 · 慢分页等待 \`${dbgSummary.paginationWaits || 0}\` 次（最慢 \`${dbgSummary.maxPageLoadMs || 0}ms\`） · 见到底部横幅 \`${Boolean(dbgSummary.endBannerSeen)}\``,
            dbgSummary.anomalies && dbgSummary.anomalies.length > 0
              ? `- 触发的自检告警：${dbgSummary.anomalies.map((a) => `\`${a.code}\`(${a.detail})`).join('；')}`
              : `- 触发的自检告警：无`,
            ...(Array.isArray(dbgSummary.tailTrace) && dbgSummary.tailTrace.length > 0
              ? ['', '```text', ...dbgSummary.tailTrace.slice(-25), '```']
              : []),
          ]
        : [];

    const issueTitle = `[Bug] ${job.stopReason || liveInspect?.detectedPage || '使用异常'} (v${PLUGIN_VERSION})`;
    const markdown = [
      `## 问题描述`,
      `- **遇到的问题**：${params.problemSummary || '（请简述你点击了什么、原本预期什么、实际发生了什么）'}`,
      `- **复现步骤**：`,
      `  1. `,
      `  2. `,
      ``,
      `## 本次操作统计与环境信息`,
      `- 插件版本：\`v${PLUGIN_VERSION}\``,
      `- 系统与运行时：\`${process.platform} ${process.arch} (${os.release()}) / Node ${process.version}\``,
      `- 控制引擎：\`${envSummary.driver}\``,
      envSummary.macAppWindow
        ? `- Mac 版小红书窗口：\`${envSummary.macAppWindow.owner || 'rednote'}\` (${Math.round(envSummary.macAppWindow.width || 0)}×${Math.round(envSummary.macAppWindow.height || 0)}) · 辅助功能 \`${envSummary.macAppPermissions?.accessibilityGranted}\` · 录屏 \`${envSummary.macAppPermissions?.screenRecordingGranted}\``
        : null,
      `- 当前识别页面：\`${envSummary.currentDetectedPage || '未知'}\``,
      `- 最近任务状态：\`${job.status || 'idle'}\` / 停止原因：\`${job.stopReason || '-'}\`${job.error ? ` / 错误：\`${job.error}\`` : ''}`,
      `- 本次操作数量：扫描 \`${stats.listedTotal || 0}\` 行 · 核验 \`${stats.checked || 0}\` 人 · 确认已注销 \`${stats.deactivated || 0}\` 人 · 解除拉黑 \`${stats.unblocked || 0}\` 人 · 异常 \`${stats.errors || 0}\``,
      params.settings
        ? `- 当前安全设置：单批解除上限 \`${params.settings.batchRemoveLimit ?? 5}\` 人 / 单次核验上限 \`${params.settings.maxInspect ?? 200}\` 人 / 严格双信号 \`${params.settings.strictDualSignal !== false}\``
        : `- 当前安全设置：默认配置`,
      ``,
      `## 附件截图清单（上传前请自行检查是否需要打码隐私昵称/头像）`,
      ...(savedScreenshots.length > 0
        ? savedScreenshots.map((s) => `- \`${s.filename}\` — ${s.label}`)
        : ['- （当前无自动截屏，请手动粘贴手机/控制台截图）']),
      ...debugTraceSection,
      ...controlsSection,
      ``,
      `## 最近运行日志`,
      '```text',
      ...(recentLogs.length > 0 ? recentLogs : ['(暂无任务运行日志)']),
      '```',
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');

    fs.writeFileSync(path.join(bundleDir, 'issue-body.md'), markdown, 'utf8');
    fs.writeFileSync(
      path.join(bundleDir, 'diagnostics.json'),
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          repo: GITHUB_REPO,
          env: envSummary,
          jobSummary: {
            jobId: job.jobId || null,
            mode: job.mode || null,
            status: job.status || 'idle',
            stopReason: job.stopReason || null,
            error: job.error || null,
            stats,
            metrics: job.metrics || null,
            debugLogPath: job.debugLogPath || null,
            debugSummary: dbgSummary,
          },
          recentLogs,
          savedScreenshots,
        },
        null,
        2
      ),
      'utf8'
    );

    const shortBody = markdown.slice(0, 3500);
    const issueUrl =
      `https://github.com/${GITHUB_REPO}/issues/new?` +
      `title=${encodeURIComponent(issueTitle)}&body=${encodeURIComponent(shortBody)}`;

    return {
      ok: true,
      repo: GITHUB_REPO,
      pluginVersion: PLUGIN_VERSION,
      bundleDir,
      issueBodyPath: path.join(bundleDir, 'issue-body.md'),
      diagnosticsJsonPath: path.join(bundleDir, 'diagnostics.json'),
      savedScreenshots,
      issueTitle,
      issueUrl,
      markdown,
      env: envSummary,
      stats,
    };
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
