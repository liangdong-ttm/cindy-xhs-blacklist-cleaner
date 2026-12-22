'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const XHS_PACKAGES = new Set(['com.xingin.xhs', 'com.xingin.discover']);
const DEFAULT_TIMEOUT_MS = 15000;

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getAdbCandidates(customPath) {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const list = [];

  if (customPath && String(customPath).trim()) {
    list.push({ path: String(customPath).trim(), source: 'custom' });
  }

  if (process.platform === 'darwin') {
    const cindyBase = path.join(home, 'Library', 'Application Support', 'Cindy', 'android-platform-tools');
    list.push({ path: path.join(cindyBase, 'platform-tools', exe), source: 'cindy-managed' });
    list.push({ path: path.join(cindyBase, exe), source: 'cindy-managed' });
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const cindyBase = path.join(appData, 'Cindy', 'android-platform-tools');
    list.push({ path: path.join(cindyBase, 'platform-tools', exe), source: 'cindy-managed' });
    list.push({ path: path.join(cindyBase, exe), source: 'cindy-managed' });
  } else {
    const cfgBase = path.join(home, '.config', 'Cindy', 'android-platform-tools');
    list.push({ path: path.join(cfgBase, 'platform-tools', exe), source: 'cindy-managed' });
    list.push({ path: path.join(cfgBase, exe), source: 'cindy-managed' });
  }

  for (const envKey of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    if (process.env[envKey]) {
      list.push({ path: path.join(process.env[envKey], 'platform-tools', exe), source: 'env-sdk' });
    }
  }

  if (process.platform === 'darwin') {
    list.push({ path: path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', exe), source: 'sdk' });
    list.push({ path: '/opt/homebrew/bin/adb', source: 'homebrew' });
    list.push({ path: '/usr/local/bin/adb', source: 'homebrew' });
  } else if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    list.push({ path: path.join(localAppData, 'Android', 'Sdk', 'platform-tools', exe), source: 'sdk' });
  } else {
    list.push({ path: path.join(home, 'Android', 'Sdk', 'platform-tools', exe), source: 'sdk' });
    list.push({ path: '/usr/bin/adb', source: 'system' });
  }

  list.push({ path: exe, source: 'path', allowBare: true });
  return list;
}

function classifyAdbError(err) {
  const combined = `${err?.message || ''}\n${err?.stderr || ''}\n${Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8') : (err?.stdout || '')}`;
  if (/INJECT_EVENTS|SecurityException.*inject/i.test(combined)) {
    const wrapped = new Error(
      '手机拒绝了 ADB 模拟点击权限（INJECT_EVENTS）。小米/红米手机请在「开发者选项」中额外开启「USB 调试（安全设置）」（需插卡登录小米账号）；OPPO/一加请开启「禁止权限监控」；vivo 请开启「USB 模拟点击」；也可改用电脑安卓模拟器直接运行。'
    );
    wrapped.code = 'ADB_INPUT_PERMISSION_DENIED';
    return wrapped;
  }
  return err;
}

function runExecFile(command, args, options = {}) {
  const timeout = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const encoding = options.buffer ? 'buffer' : 'utf8';
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: options.maxBuffer || 20 * 1024 * 1024,
        encoding,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = new Error(error.message || `Command failed: ${command}`);
          err.code = error.code;
          err.stdout = stdout;
          err.stderr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
          reject(classifyAdbError(err));
          return;
        }
        const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        if (/INJECT_EVENTS|SecurityException.*inject/i.test(stderrStr)) {
          reject(classifyAdbError({ message: stderrStr, stderr: stderrStr }));
          return;
        }
        resolve({ stdout, stderr: stderrStr });
      }
    );
  });
}

async function resolveAdbBinary(customPath) {
  const candidates = getAdbCandidates(customPath);
  for (const candidate of candidates) {
    if (!candidate.allowBare && !isExecutableFile(candidate.path)) continue;
    try {
      const { stdout } = await runExecFile(candidate.path, ['version'], { timeoutMs: 4000 });
      const firstLine = String(stdout || '').split(/\r?\n/)[0].trim();
      return {
        available: true,
        path: candidate.path,
        source: candidate.source,
        version: firstLine || 'adb',
      };
    } catch {
      // Try next
    }
  }
  return { available: false, path: null, source: null, version: null };
}

function parseDevicesOutput(text) {
  const lines = String(text || '').split(/\r?\n/);
  const devices = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) meta[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      ready: state === 'device',
      model: meta.model || meta.device || serial,
      product: meta.product || '',
      transportId: meta.transport_id || '',
    });
  }
  return devices;
}

function parseForegroundFromDumpsys(text) {
  const raw = String(text || '');
  const patterns = [
    /mCurrentFocus=Window\{[^}]*\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)\}/,
    /mFocusedApp=ActivityRecord\{[^}]*\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
    /topResumedActivity=ActivityRecord\{[^}]*\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
    /mResumedActivity:\s*ActivityRecord\{[^}]*\s+([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/,
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m) {
      return { packageName: m[1], activity: m[2], isXhs: XHS_PACKAGES.has(m[1]) };
    }
  }
  return { packageName: null, activity: null, isXhs: false };
}

function parseScreenSizeOutput(text) {
  const raw = String(text || '');
  const match = raw.match(/Override size:\s*(\d+)x(\d+)/i) || raw.match(/Physical size:\s*(\d+)x(\d+)/i);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

/**
 * Optional lightweight image crop & JPEG compression using macOS sips / Python Pillow
 * so evidence screenshots stay small (~15-35 KB) even for 1500-user reports.
 * Gracefully falls back to full PNG data URL if neither helper is available.
 */
async function cropAndCompressPngBuffer(pngBuffer, cropRect, maxWidth = 480) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 16) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-shot-'));
  const inPath = path.join(tmpDir, 'in.png');
  const outPath = path.join(tmpDir, 'out.jpg');
  try {
    fs.writeFileSync(inPath, pngBuffer);
    const pyScript = [
      'import sys',
      'from PIL import Image',
      'im = Image.open(sys.argv[1]).convert("RGB")',
      'w, h = im.size',
      'l, t, r, b = [int(x) for x in sys.argv[3:7]]',
      'if r > l and b > t:',
      '    im = im.crop((max(0, l), max(0, t), min(w, r), min(h, b)))',
      'mw = int(sys.argv[7])',
      'if im.width > mw:',
      '    nh = max(1, int(im.height * (mw / im.width)))',
      '    im = im.resize((mw, nh), Image.Resampling.LANCZOS)',
      'im.save(sys.argv[2], format="JPEG", quality=78, optimize=True)',
    ].join('\n');

    const l = cropRect ? Math.round(cropRect.left) : 0;
    const t = cropRect ? Math.round(cropRect.top) : 0;
    const r = cropRect ? Math.round(cropRect.right) : 0;
    const b = cropRect ? Math.round(cropRect.bottom) : 0;

    try {
      await runExecFile(
        process.platform === 'win32' ? 'python' : 'python3',
        ['-c', pyScript, inPath, outPath, String(l), String(t), String(r), String(b), String(maxWidth)],
        { timeoutMs: 4000 }
      );
      if (fs.existsSync(outPath)) {
        const jpg = fs.readFileSync(outPath);
        return `data:image/jpeg;base64,${jpg.toString('base64')}`;
      }
    } catch {
      // Fallback: macOS sips resize to JPEG (no crop)
      if (process.platform === 'darwin') {
        try {
          await runExecFile('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '72', '-Z', String(maxWidth), inPath, '--out', outPath], { timeoutMs: 4000 });
          if (fs.existsSync(outPath)) {
            const jpg = fs.readFileSync(outPath);
            return `data:image/jpeg;base64,${jpg.toString('base64')}`;
          }
        } catch {
          // Fall through
        }
      }
    }
    return `data:image/png;base64,${pngBuffer.toString('base64')}`;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

function createAdbClient(adbBinary, serial) {
  const baseArgs = serial ? ['-s', String(serial)] : [];

  async function execAdb(args, options = {}) {
    return runExecFile(adbBinary, baseArgs.concat(args), options);
  }

  return {
    serial: serial || null,

    async listDevices() {
      const { stdout } = await runExecFile(adbBinary, ['devices', '-l'], { timeoutMs: 6000 });
      return parseDevicesOutput(stdout);
    },

    async getForegroundApp() {
      try {
        const { stdout } = await execAdb(['shell', 'dumpsys', 'window'], { timeoutMs: 5000 });
        const parsed = parseForegroundFromDumpsys(stdout);
        if (parsed.packageName) return parsed;
      } catch {
        // Fallback
      }
      try {
        const { stdout } = await execAdb(['shell', 'dumpsys', 'activity', 'activities'], { timeoutMs: 5000 });
        return parseForegroundFromDumpsys(stdout);
      } catch {
        return { packageName: null, activity: null, isXhs: false };
      }
    },

    async getScreenSize() {
      try {
        const { stdout } = await execAdb(['shell', 'wm', 'size'], { timeoutMs: 4000 });
        return parseScreenSizeOutput(stdout);
      } catch {
        return null;
      }
    },

    async dumpUiXml() {
      try {
        const { stdout } = await execAdb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], {
          timeoutMs: 12000,
        });
        const xmlStart = stdout.indexOf('<?xml');
        const xmlEnd = stdout.lastIndexOf('</hierarchy>');
        if (xmlStart >= 0 && xmlEnd > xmlStart) {
          return stdout.slice(xmlStart, xmlEnd + '</hierarchy>'.length);
        }
      } catch {
        // Fallback
      }

      const remotePath = '/data/local/tmp/xhs_cleaner_dump.xml';
      await execAdb(['shell', 'uiautomator', 'dump', remotePath], { timeoutMs: 12000 });
      const { stdout } = await execAdb(['exec-out', 'cat', remotePath], { timeoutMs: 8000 });
      const xmlStart = stdout.indexOf('<?xml');
      const xmlEnd = stdout.lastIndexOf('</hierarchy>');
      if (xmlStart >= 0 && xmlEnd > xmlStart) {
        return stdout.slice(xmlStart, xmlEnd + '</hierarchy>'.length);
      }
      throw new Error('Failed to capture valid uiautomator XML hierarchy from device');
    },

    async captureScreenshotBuffer() {
      const { stdout } = await execAdb(['exec-out', 'screencap', '-p'], {
        buffer: true,
        timeoutMs: 10000,
      });
      if (!Buffer.isBuffer(stdout) || stdout.length < 16) {
        throw new Error('Failed to capture screenshot');
      }
      return stdout;
    },

    async captureScreenshotDataUrl(cropRect = null, maxWidth = 480) {
      const buf = await this.captureScreenshotBuffer();
      return cropAndCompressPngBuffer(buf, cropRect, maxWidth);
    },

    async tap(x, y) {
      const ix = Math.round(Number(x));
      const iy = Math.round(Number(y));
      if (!Number.isFinite(ix) || !Number.isFinite(iy)) {
        throw new Error(`Invalid tap coordinates: (${x}, ${y})`);
      }
      await execAdb(['shell', 'input', 'tap', String(ix), String(iy)], { timeoutMs: 5000 });
    },

    async swipe(x1, y1, x2, y2, durationMs = 480) {
      const args = [
        'shell',
        'input',
        'swipe',
        String(Math.round(x1)),
        String(Math.round(y1)),
        String(Math.round(x2)),
        String(Math.round(y2)),
        String(Math.max(120, Math.round(durationMs))),
      ];
      await execAdb(args, { timeoutMs: 6000 });
    },

    async pressBack() {
      await execAdb(['shell', 'input', 'keyevent', '4'], { timeoutMs: 5000 });
    },
  };
}

module.exports = {
  XHS_PACKAGES,
  classifyAdbError,
  resolveAdbBinary,
  parseDevicesOutput,
  parseForegroundFromDumpsys,
  parseScreenSizeOutput,
  cropAndCompressPngBuffer,
  createAdbClient,
};
