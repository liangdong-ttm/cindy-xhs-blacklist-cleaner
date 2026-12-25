'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

const VERDICT_LABEL_ZH = {
  CONFIRMED_DEACTIVATED: '✅ 确认已注销（双信号）',
  CANDIDATE_DEACTIVATED: '⚠️ 疑似已注销（待进详情复核）',
  SUSPECTED_REVIEW: '🔍 单信号待人工核对',
  LOAD_TIMEOUT: '⏱ 加载超时未核验',
  ACTIVE: '🟢 正常活跃账号（已保护）',
};

const ACTION_LABEL_ZH = {
  pending_review: '预检查仅记录（未删除）',
  unblocked: '已解除拉黑',
  unblock_failed: '解除失败',
  needs_review: '已保护（待人工核对）',
  kept: '保留拉黑（未删除）',
  skipped: '跳过',
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildAuditReportHtml(job, opts = {}) {
  const safeJob = job || {};
  const stats = safeJob.stats || {};
  const dbg = safeJob.debugSummary || null;
  const metrics = safeJob.metrics || {};
  const allItems = Array.isArray(safeJob.items) ? safeJob.items : [];
  const actionableItems = allItems.filter(
    (it) => it && (it.verdict !== 'ACTIVE' || it.reason === 'spoofed_name_blocked_by_real_red_id')
  );
  const auditFrames = Array.isArray(safeJob.auditFrames) ? safeJob.auditFrames : [];
  const isPrecheck = safeJob.mode !== 'clean' && safeJob.mode !== 'delete_selected';
  const modeTitle = isPrecheck
    ? '预检查模式（只读零删除 · 双信号实名核验）'
    : safeJob.mode === 'delete_selected'
    ? '定向清理模式'
    : '清理模式';

  const confirmedCount = allItems.filter((it) => it && it.verdict === 'CONFIRMED_DEACTIVATED').length;
  const candidateCount = allItems.filter((it) => it && it.verdict === 'CANDIDATE_DEACTIVATED').length;
  const suspectedCount = allItems.filter((it) => it && it.verdict === 'SUSPECTED_REVIEW').length;
  const spoofBlockedCount = allItems.filter((it) => it && it.reason === 'spoofed_name_blocked_by_real_red_id').length;

  const rowsHtml = actionableItems
    .map((it, idx) => {
      const sig = it.signals || {};
      const evidenceParts = [];
      if (sig.matchedNameText) evidenceParts.push(`昵称：${sig.matchedNameText}`);
      if (sig.redIdRawText) evidenceParts.push(sig.redIdRawText);
      else if (sig.redIdValue) evidenceParts.push(`小红书号：${sig.redIdValue}`);
      if (!evidenceParts.length && it.reason) evidenceParts.push(it.reason);

      const listImg = it.listScreenshot
        ? `<img src="${it.listScreenshot}" style="max-width:210px;max-height:68px;border-radius:6px;border:1px solid #e5e7eb;display:block;margin-top:6px">`
        : '';
      const profImg = it.profileScreenshot
        ? `<img src="${it.profileScreenshot}" style="max-width:260px;max-height:130px;border-radius:8px;border:1px solid #e5e7eb;display:block">`
        : '<span style="color:#9ca3af">无详情页截图</span>';
      const proofImgs = (it.proofShots || [])
        .map(
          (p) =>
            `<div style="display:inline-block;margin:2px;text-align:center"><img src="${p.imageDataUrl}" style="height:110px;border-radius:6px;border:1px solid #e5e7eb;display:block"><div style="font-size:10px;color:#555;max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(p.label || STAGE_LABEL_ZH[p.stage] || p.stage)}</div></div>`
        )
        .join('');

      const verdictBadge = VERDICT_LABEL_ZH[it.verdict] || it.verdict || '-';
      const actionBadge = ACTION_LABEL_ZH[it.actionTaken] || it.actionTaken || '-';
      const rowBg =
        it.verdict === 'CONFIRMED_DEACTIVATED'
          ? '#f0fdf4'
          : it.reason === 'spoofed_name_blocked_by_real_red_id' || it.verdict === 'SUSPECTED_REVIEW'
          ? '#fffbeb'
          : '#ffffff';

      return `<tr style="background:${rowBg}">
        <td style="width:48px;text-align:center;font-weight:700">${idx + 1}</td>
        <td>
          <div style="font-weight:700;font-size:14px">${escapeHtml(it.displayName || it.rowKey)}</div>
          <div style="color:#4b5563;font-size:12px;margin-top:2px">${escapeHtml(it.locationHint || it.rowKey || '')}</div>
          ${listImg}
        </td>
        <td>${profImg}</td>
        <td>
          <div style="font-weight:700">${escapeHtml(verdictBadge)}</div>
          <div style="color:#374151;font-size:12px;margin-top:4px">${escapeHtml(evidenceParts.join(' · '))}</div>
          ${it.reason ? `<div style="color:#9ca3af;font-size:11px;margin-top:2px">code: ${escapeHtml(it.reason)}</div>` : ''}
        </td>
        <td>
          <div style="font-weight:600">${escapeHtml(actionBadge)}</div>
          ${it.error ? `<div style="color:#dc2626;font-size:12px;margin-top:3px">${escapeHtml(it.error)}</div>` : ''}
          ${proofImgs ? `<div style="margin-top:6px">${proofImgs}</div>` : ''}
        </td>
      </tr>`;
    })
    .join('\n');

  const keyFrames = auditFrames.filter((f) => f && f.stage !== 'blacklist_view');
  const displayFrames = keyFrames.length > 0 ? keyFrames : auditFrames.slice(-12);
  const galleryHtml = displayFrames
    .map(
      (f) =>
        `<div style="width:168px;border:1px solid #e5e7eb;border-radius:10px;padding:8px;background:#fff"><img src="${f.imageDataUrl}" style="width:100%;height:220px;object-fit:contain;border-radius:6px;display:block;background:#f9fafb"><div style="font-size:11.5px;font-weight:700;margin-top:6px">${escapeHtml(STAGE_LABEL_ZH[f.stage] || f.stage || '留痕')}</div><div style="font-size:11px;color:#4b5563;margin-top:2px">${escapeHtml(f.label || '')}</div><div style="font-size:10px;color:#9ca3af;margin-top:2px">${escapeHtml(f.at ? new Date(f.at).toLocaleTimeString() : '')}</div></div>`
    )
    .join('\n');

  const elapsedSec = metrics.elapsedSec != null ? `${metrics.elapsedSec} 秒` : '-';
  const driverLabel = opts.driver === 'iphone_mirror' ? 'iPhone 镜像' : opts.driver === 'adb' ? 'Android ADB' : 'Mac 版小红书';
  const pluginVer = opts.pluginVersion || '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>小红书黑名单清理结束报告${pluginVer ? ` (v${escapeHtml(pluginVer)})` : ''}</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;max-width:1200px;margin:24px auto;padding:0 18px 48px;color:#111827;background:#f8fafc;line-height:1.55}
  .header{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:20px 24px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
  .header h1{margin:0 0 6px;font-size:22px}
  .meta{color:#4b5563;font-size:13px;display:flex;flex-wrap:wrap;gap:14px}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:16px 0}
  .stat{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:12px 16px}
  .stat .k{font-size:12px;color:#6b7280}
  .stat .v{font-size:26px;font-weight:800;margin-top:4px}
  .card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:18px 20px;margin-top:16px}
  .card h2{margin:0 0 12px;font-size:17px}
  table{width:100%;border-collapse:collapse}
  th,td{border-bottom:1px solid #e5e7eb;padding:10px 10px;text-align:left;vertical-align:top;font-size:13px}
  th{background:#f1f5f9;font-weight:700;color:#334155}
  .gallery{display:flex;flex-wrap:wrap;gap:12px;margin-top:10px}
  .dbg{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:10px;overflow:auto;white-space:pre-wrap}
  .banner{margin-top:12px;padding:10px 14px;border-radius:10px;background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;font-size:13px}
</style>
</head>
<body>
  <div class="header">
    <h1>小红书黑名单清理 · 结束报告</h1>
    <div class="meta">
      <span><b>运行模式：</b>${escapeHtml(modeTitle)}</span>
      <span><b>控制引擎：</b>${escapeHtml(driverLabel)}</span>
      <span><b>插件版本：</b>v${escapeHtml(pluginVer || 'local')}</span>
      <span><b>结束状态：</b>${escapeHtml(safeJob.status || '-')} (${escapeHtml(safeJob.stopReason || '-')})</span>
      <span><b>总耗时：</b>${escapeHtml(elapsedSec)}</span>
      <span><b>生成时间：</b>${escapeHtml(new Date().toLocaleString())}</span>
    </div>
    ${
      isPrecheck
        ? '<div class="banner">🔒 本次为<b>预检查模式（只读零删除）</b>：已完成黑名单全表扫描与候选账号详情页双信号核验，<b>未解除任何人的拉黑</b>。请核对下方账号与详情截图后，再决定是否分批清理。</div>'
        : ''
    }
  </div>

  <div class="stats">
    <div class="stat"><div class="k">去重扫描黑名单总数</div><div class="v">${stats.listedTotal || allItems.length}</div></div>
    <div class="stat"><div class="k">详情页双信号核验</div><div class="v" style="color:#2563eb">${stats.checked || 0}</div></div>
    <div class="stat"><div class="k">确认已注销（双信号）</div><div class="v" style="color:#16a34a">${confirmedCount}</div></div>
    <div class="stat"><div class="k">待复核 / 拦截伪装</div><div class="v" style="color:#d97706">${suspectedCount + spoofBlockedCount + candidateCount}</div></div>
    <div class="stat"><div class="k">实际解除拉黑</div><div class="v" style="color:#e11d48">${stats.unblocked || 0}</div></div>
    <div class="stat"><div class="k">异常 / 报错</div><div class="v" style="color:${(stats.errors || 0) > 0 ? '#dc2626' : '#6b7280'}">${stats.errors || 0}</div></div>
  </div>

  <div class="card">
    <h2>已注销与需核对账号明细（共 ${actionableItems.length} 条）</h2>
    <table>
      <thead>
        <tr>
          <th style="text-align:center">#</th>
          <th>列表信息与位置锚点</th>
          <th>详情页核验截图</th>
          <th>双信号判定依据</th>
          <th>执行状态与留痕</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml || '<tr><td colspan="5" style="text-align:center;color:#6b7280;padding:24px">本次未发现「用户已注销」或异常账号。</td></tr>'}
      </tbody>
    </table>
  </div>

  <div class="card">
    <h2>关键操作留痕画廊（点击红十字与详情核验，共 ${displayFrames.length} 帧）</h2>
    <div class="gallery">${galleryHtml || '<p style="color:#6b7280">暂无截图留痕</p>'}</div>
  </div>

  ${
    dbg
      ? `<div class="card">
    <h2>分页去重自检指标（Debug Telemetry）</h2>
    <div class="dbg">唯一去重人数: ${dbg.uniqueListed ?? '-'} | 拼接流长度: ${dbg.streamLen ?? '-'} | 滚动次数: ${dbg.scrolls ?? '-'} | 零重叠跳行告警: ${dbg.overlapZeroGaps ?? 0} | 自动回顶续扫: ${dbg.topResets ?? 0} | 慢分页等待: ${dbg.paginationWaits ?? 0} (最慢 ${dbg.maxPageLoadMs ?? 0}ms)
异常告警: ${(dbg.anomalies || []).length ? dbg.anomalies.map((a) => `${a.code}(${a.detail})`).join('; ') : '无'}
调试日志: ${dbg.debugLogPath || safeJob.debugLogPath || '无'}</div>
  </div>`
      : ''
  }
</body>
</html>`;
}

function saveAuditReportHtml(job, opts = {}) {
  const html = buildAuditReportHtml(job, opts);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const modeSlug = job && (job.mode === 'clean' || job.mode === 'delete_selected') ? job.mode : 'precheck';
  const outDir = opts.outputDir
    ? opts.outputDir
    : fs.existsSync(path.join(os.homedir(), 'Downloads'))
    ? path.join(os.homedir(), 'Downloads')
    : os.tmpdir();
  fs.mkdirSync(outDir, { recursive: true });
  const filePath = path.join(outDir, `xhs-blacklist-report-${modeSlug}-${stamp}.html`);
  fs.writeFileSync(filePath, html, 'utf8');
  return { filePath, bytes: Buffer.byteLength(html, 'utf8') };
}

module.exports = {
  buildAuditReportHtml,
  saveAuditReportHtml,
};
