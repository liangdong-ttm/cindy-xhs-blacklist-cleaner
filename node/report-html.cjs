'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function describeStopReasonZh(stopReason, isPrecheck) {
  switch (stopReason) {
    case 'END_OF_LIST':
      return isPrecheck ? '已完整扫描全部黑名单（只读未删除）' : '已扫描至黑名单底部';
    case 'BATCH_REMOVE_LIMIT_REACHED':
      return '已达到单批安全清理上限，自动暂停保护';
    case 'ALL_SELECTED_DELETED':
      return '你勾选的目标账号已全部处理完成';
    case 'MAX_INSPECT_REACHED':
      return '已达到本轮核验人数上限';
    case 'USER_STOPPED':
      return '已按你的指令手动停止';
    case 'RISK_CONTROL_DETECTED':
      return '检测到小红书风控验证，已立即停机保护';
    case 'TARGET_STALLED_OR_CAPTCHA':
      return '单条处理超时或疑似出现验证码，已自动停机保护';
    case 'SELECTED_TARGET_NOT_FOUND':
      return '部分勾选目标未在最新列表中找到（可能已提前解除）';
    default:
      return stopReason ? String(stopReason) : '已完成';
  }
}

function classifyItem(it) {
  if (!it) return 'kept';
  if (it.actionTaken === 'unblocked') return 'deleted';
  if (it.verdict === 'CONFIRMED_DEACTIVATED' || it.verdict === 'CANDIDATE_DEACTIVATED') return 'to_delete';
  if (it.verdict === 'SUSPECTED_REVIEW' || it.reason === 'spoofed_name_blocked_by_real_red_id' || it.verdict === 'LOAD_TIMEOUT') {
    return 'review';
  }
  return 'kept';
}

function buildEvidenceTextZh(it) {
  const sig = it.signals || {};
  if (it.verdict === 'CONFIRMED_DEACTIVATED') {
    const idText = sig.redIdRawText || '小红书号：(null)';
    return `主页同时确认：昵称为「${sig.matchedNameText || '用户已注销'}」且「${idText}」`;
  }
  if (it.verdict === 'CANDIDATE_DEACTIVATED') {
    return '列表显示「用户已注销」，正式解除拉黑前将再次进入主页核验小红书号';
  }
  if (it.reason === 'spoofed_name_blocked_by_real_red_id') {
    return `已拦截改名伪装：虽然昵称像已注销，但主页有真实小红书号（${sig.redIdValue || '非空'}），已保护保留`;
  }
  if (it.verdict === 'SUSPECTED_REVIEW') {
    return '仅命中部分注销特征（未同时满足双信号），已自动保护未删除，建议人工查看确认';
  }
  if (it.verdict === 'LOAD_TIMEOUT') {
    return '进入该账号主页时加载超时，已自动跳过保护未删除';
  }
  return '正常活跃黑名单账号';
}

function buildStatusLabelZh(it, isPrecheck) {
  if (it.actionTaken === 'unblocked') return '已解除拉黑';
  if (it.actionTaken === 'unblock_failed') return `解除失败${it.error ? `（${it.error}）` : ''}`;
  if (it.verdict === 'CONFIRMED_DEACTIVATED') return isPrecheck ? '建议删除（本次未删）' : '已确认注销（未删除）';
  if (it.verdict === 'CANDIDATE_DEACTIVATED') return '疑似已注销（本次未删）';
  if (it.reason === 'spoofed_name_blocked_by_real_red_id') return '改名伪装 · 已保护保留';
  if (it.verdict === 'SUSPECTED_REVIEW') return '待人工核对 · 已保护保留';
  if (it.verdict === 'LOAD_TIMEOUT') return '加载超时 · 已跳过保留';
  return '正常账号 · 继续保留';
}

function renderAccountCard(it, idx, badgeText, badgeClass, isPrecheck) {
  const proofList = Array.isArray(it.proofShots) ? it.proofShots : [];
  const tapShot = proofList.find((p) => p && p.stage === 'tap_row')?.imageDataUrl || '';
  const fullProfShot = proofList.find((p) => p && p.stage === 'profile_verified')?.imageDataUrl || '';
  const afterShot = proofList.find((p) => p && p.stage === 'unblock_after')?.imageDataUrl || '';
  const primaryProfImg = it.profileScreenshot || fullProfShot || '';
  const listShot = it.listScreenshot || '';
  const evidence = buildEvidenceTextZh(it);
  const statusText = buildStatusLabelZh(it, isPrecheck);

  const thumbs = [];
  if (listShot) {
    thumbs.push({ src: listShot, title: `黑名单列表位置（#${idx + 1}）`, caption: '列表条目截图' });
  }
  if (tapShot) {
    thumbs.push({ src: tapShot, title: `点击定位画面（#${idx + 1} · ${it.locationHint || ''}）`, caption: '点击位置（红圈标注）' });
  }
  if (fullProfShot && fullProfShot !== primaryProfImg) {
    thumbs.push({ src: fullProfShot, title: `个人主页全屏截图（#${idx + 1}）`, caption: '主页全屏截图' });
  }
  if (afterShot) {
    thumbs.push({ src: afterShot, title: `已解除拉黑留痕（#${idx + 1}）`, caption: '解除后留痕' });
  }

  const thumbsHtml = thumbs
    .map(
      (t) => `<button type="button" class="thumb-btn" data-zoom-src="${t.src}" data-zoom-title="${escapeHtml(t.title)}">
        <img src="${t.src}" alt="${escapeHtml(t.caption)}">
        <span>${escapeHtml(t.caption)}</span>
      </button>`
    )
    .join('');

  return `<article class="account-card">
    <div class="card-head">
      <div class="card-title-wrap">
        <span class="seq-badge">#${idx + 1}</span>
        <div>
          <div class="card-name">${escapeHtml(it.displayName || '用户已注销')}</div>
          <div class="card-loc">📍 ${escapeHtml(it.locationHint || '黑名单列表内')}</div>
        </div>
      </div>
      <span class="pill ${badgeClass}">${escapeHtml(badgeText)}</span>
    </div>

    <div class="card-body">
      <div class="card-info">
        <div class="info-row"><span class="info-k">核验结论</span><span class="info-v">${escapeHtml(evidence)}</span></div>
        <div class="info-row"><span class="info-k">本次处理</span><span class="info-v strong">${escapeHtml(statusText)}</span></div>
        ${it.error ? `<div class="info-row"><span class="info-k">异常说明</span><span class="info-v err">${escapeHtml(it.error)}</span></div>` : ''}
        ${thumbsHtml ? `<div class="thumb-strip">${thumbsHtml}</div>` : ''}
      </div>

      <div class="card-shot">
        ${
          primaryProfImg
            ? `<button type="button" class="hero-shot-btn" data-zoom-src="${fullProfShot || primaryProfImg}" data-zoom-title="${escapeHtml(`#${idx + 1} ${it.displayName || ''} · 个人主页核验截图（${it.locationHint || ''}）`)}">
                <img src="${primaryProfImg}" alt="主页双信号核验截图">
                <div class="zoom-tip">🔍 点击查看大图（核对「用户已注销」与「小红书号：(null)」）</div>
              </button>`
            : '<div class="no-shot">暂无主页截图</div>'
        }
      </div>
    </div>
  </article>`;
}

function buildAuditReportHtml(job, opts = {}) {
  const safeJob = job || {};
  const stats = safeJob.stats || {};
  const dbg = safeJob.debugSummary || null;
  const metrics = safeJob.metrics || {};
  const allItems = Array.isArray(safeJob.items) ? safeJob.items : [];
  const isPrecheck = safeJob.mode !== 'clean' && safeJob.mode !== 'delete_selected';

  const deletedItems = allItems.filter((it) => classifyItem(it) === 'deleted');
  const toDeleteItems = allItems.filter((it) => classifyItem(it) === 'to_delete');
  const reviewItems = allItems.filter((it) => classifyItem(it) === 'review');
  const keptNormalItems = allItems.filter((it) => classifyItem(it) === 'kept');

  const totalScanned = Math.max(Number(stats.listedTotal || 0), allItems.length);
  const totalKept = Math.max(0, totalScanned - deletedItems.length);
  const elapsedSec = metrics.elapsedSec != null ? `${metrics.elapsedSec} 秒` : '-';
  const driverLabel =
    opts.driver === 'iphone_mirror'
      ? 'iPhone 镜像'
      : opts.driver === 'adb'
      ? 'Android 手机'
      : 'Mac 版小红书';
  const modeLabel = isPrecheck ? '预检查模式（只读，未删除任何账号）' : '清理模式';
  const finishSummaryZh = describeStopReasonZh(safeJob.stopReason, isPrecheck);

  const deletedSectionHtml =
    deletedItems.length > 0
      ? `<section class="panel">
          <div class="panel-head">
            <h2>🗑️ 本次已删除（已解除拉黑）的账号（共 ${deletedItems.length} 人）</h2>
            <p>以下账号已通过主页双信号核验并完成解除拉黑，点击任意截图可全屏查看留痕。</p>
          </div>
          <div class="cards-stack">
            ${deletedItems.map((it, i) => renderAccountCard(it, i, '已解除拉黑', 'pill-red', isPrecheck)).join('\n')}
          </div>
        </section>`
      : '';

  const toDeleteSectionHtml = `<section class="panel">
    <div class="panel-head">
      <h2>✅ ${isPrecheck ? '建议删除：已确认注销的账号' : '其余已确认注销（尚未删除）的账号'}（共 ${toDeleteItems.length} 人）</h2>
      <p>${
        toDeleteItems.length > 0
          ? '以下账号均已进入个人主页完成核验（同时满足「用户已注销」与「小红书号：(null)」）。点击右侧主页截图即可放大查看细节。'
          : '本次未在黑名单中发现已注销账号。'
      }</p>
    </div>
    ${
      toDeleteItems.length > 0
        ? `<div class="cards-stack">
            ${toDeleteItems
              .map((it, i) =>
                renderAccountCard(
                  it,
                  i,
                  it.verdict === 'CONFIRMED_DEACTIVATED' ? '已确认注销 · 建议删除' : '疑似注销 · 清理前复核',
                  'pill-green',
                  isPrecheck
                )
              )
              .join('\n')}
          </div>`
        : '<div class="empty-box">未发现需要清理的已注销账号。</div>'
    }
  </section>`;

  const reviewSectionHtml =
    reviewItems.length > 0
      ? `<section class="panel">
          <div class="panel-head">
            <h2>🛡️ 已自动保护（疑似改名伪装 / 仅单信号待核对，共 ${reviewItems.length} 人）</h2>
            <p>以下账号虽然在列表里像已注销，但未同时满足双信号（或拥有真实小红书号），系统已自动保护未删除。</p>
          </div>
          <div class="cards-stack">
            ${reviewItems.map((it, i) => renderAccountCard(it, i, '已保护未删', 'pill-amber', isPrecheck)).join('\n')}
          </div>
        </section>`
      : '';

  // Full searchable blacklist data for the interactive table + CSV export
  const fullListRows = allItems.map((it, idx) => {
    const cat = classifyItem(it);
    return {
      seq: idx + 1,
      name: it.displayName || '(未命名)',
      loc: it.locationHint || '',
      cat,
      catLabel:
        cat === 'deleted'
          ? '已删除'
          : cat === 'to_delete'
          ? '建议删除（已注销）'
          : cat === 'review'
          ? '已保护（待核对/防伪装）'
          : '继续保留（正常账号）',
      redId: it.signals?.redIdValue || it.signals?.redIdRawText || '',
      action: buildStatusLabelZh(it, isPrecheck),
    };
  });

  const debugDetailsHtml = dbg
    ? `<details class="debug-box">
        <summary>🔧 展开开发者排障信息（正常核对无需查看）</summary>
        <pre>插件版本: v${escapeHtml(opts.pluginVersion || 'local')} | 停止码: ${escapeHtml(safeJob.stopReason || '-')} | 任务ID: ${escapeHtml(safeJob.jobId || '-')}
唯一去重人数: ${dbg.uniqueListed ?? '-'} | 拼接流长度: ${dbg.streamLen ?? '-'} | 滚动次数: ${dbg.scrolls ?? '-'} | 跳行告警: ${dbg.overlapZeroGaps ?? 0} | 自动回顶续扫: ${dbg.topResets ?? 0} | 慢分页等待: ${dbg.paginationWaits ?? 0}（最慢 ${dbg.maxPageLoadMs ?? 0}ms）
异常告警: ${(dbg.anomalies || []).length ? escapeHtml(dbg.anomalies.map((a) => `${a.code}(${a.detail})`).join('; ')) : '无'}
结构化日志: ${escapeHtml(dbg.debugLogPath || safeJob.debugLogPath || '无')}</pre>
      </details>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>小红书黑名单核对报告（共 ${totalScanned} 人 · 已注销 ${toDeleteItems.length + deletedItems.length} 人）</title>
<style>
  :root{--bg:#f4f6f9;--card:#ffffff;--text:#111827;--muted:#4b5563;--line:#e5e7eb;--green:#15803d;--green-bg:#dcfce7;--red:#be123c;--red-bg:#ffe4e6;--amber:#b45309;--amber-bg:#fef3c7;--blue:#1d4ed8;--blue-bg:#dbeafe}
  *{box-sizing:border-box}
  body{margin:0;padding:24px 16px 64px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;line-height:1.55}
  .wrap{max-width:1120px;margin:0 auto}
  .hero{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px 24px;box-shadow:0 2px 8px rgba(15,23,42,.04)}
  .hero h1{margin:0 0 6px;font-size:24px;letter-spacing:-.2px}
  .hero-sub{color:var(--muted);font-size:13.5px;display:flex;flex-wrap:wrap;gap:14px}
  .conclusion{margin-top:16px;padding:14px 16px;border-radius:12px;font-size:14.5px;line-height:1.65;background:${isPrecheck ? '#eff6ff' : '#fff1f2'};border:1px solid ${isPrecheck ? '#bfdbfe' : '#fecdd3'};color:${isPrecheck ? '#1e3a8a' : '#881337'}}
  .tip-mac{margin-top:10px;padding:10px 14px;border-radius:10px;background:#f8fafc;border:1px dashed #cbd5e1;color:#475569;font-size:12.5px}
  .summary-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin:18px 0}
  .sum-card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  .sum-card .label{font-size:13px;color:var(--muted);font-weight:600}
  .sum-card .num{font-size:32px;font-weight:800;margin:4px 0}
  .sum-card .desc{font-size:12px;color:#6b7280}
  .panel{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px 22px;margin-top:18px;box-shadow:0 1px 4px rgba(15,23,42,.03)}
  .panel-head h2{margin:0 0 4px;font-size:18px}
  .panel-head p{margin:0;color:var(--muted);font-size:13px}
  .cards-stack{display:flex;flex-direction:column;gap:14px;margin-top:16px}
  .account-card{border:1px solid var(--line);border-radius:14px;padding:16px;background:#fcfdff}
  .card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding-bottom:12px;border-bottom:1px solid #eef2f7}
  .card-title-wrap{display:flex;align-items:center;gap:12px}
  .seq-badge{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:10px;background:#111827;color:#fff;font-weight:700;font-size:13px;flex:none}
  .card-name{font-size:16px;font-weight:700}
  .card-loc{font-size:13px;color:var(--muted);margin-top:2px}
  .pill{display:inline-block;padding:4px 11px;border-radius:999px;font-size:12px;font-weight:700;white-space:nowrap}
  .pill-green{background:var(--green-bg);color:var(--green)}
  .pill-red{background:var(--red-bg);color:var(--red)}
  .pill-amber{background:var(--amber-bg);color:var(--amber)}
  .pill-gray{background:#f3f4f6;color:#374151}
  .card-body{display:grid;grid-template-columns:1.05fr 1fr;gap:18px;margin-top:14px;align-items:start}
  @media (max-width:780px){.card-body{grid-template-columns:1fr}}
  .info-row{display:flex;gap:10px;margin-bottom:8px;font-size:13.5px}
  .info-k{color:#6b7280;width:64px;flex:none;font-weight:600}
  .info-v{color:#111827}
  .info-v.strong{font-weight:700}
  .info-v.err{color:#dc2626}
  .thumb-strip{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
  .thumb-btn{border:1px solid var(--line);border-radius:10px;background:#fff;padding:6px;cursor:pointer;text-align:center;transition:transform .12s,box-shadow .12s}
  .thumb-btn:hover{transform:translateY(-1px);box-shadow:0 4px 12px rgba(0,0,0,.08);border-color:#94a3b8}
  .thumb-btn img{display:block;max-width:160px;height:78px;object-fit:contain;border-radius:6px;background:#111827;margin:0 auto}
  .thumb-btn span{display:block;font-size:11px;color:#4b5563;margin-top:5px}
  .hero-shot-btn{display:block;width:100%;border:1px solid #cbd5e1;border-radius:12px;overflow:hidden;padding:0;background:#111827;cursor:pointer;text-align:left;transition:box-shadow .12s}
  .hero-shot-btn:hover{box-shadow:0 6px 18px rgba(15,23,42,.15)}
  .hero-shot-btn img{display:block;width:100%;max-height:260px;object-fit:contain;background:#1f2937}
  .zoom-tip{padding:8px 12px;background:#f8fafc;color:#1d4ed8;font-size:12px;font-weight:600;border-top:1px solid var(--line)}
  .no-shot{padding:28px;text-align:center;border:1px dashed #cbd5e1;border-radius:12px;color:#9ca3af;font-size:13px}
  .toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin:14px 0 12px}
  .filter-group{display:flex;flex-wrap:wrap;gap:8px}
  .fbtn{border:1px solid var(--line);background:#fff;color:#374151;padding:6px 12px;border-radius:999px;font-size:12.5px;font-weight:600;cursor:pointer}
  .fbtn.active{background:#111827;color:#fff;border-color:#111827}
  .search-wrap{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .search-input{padding:7px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:13px;min-width:210px}
  .csv-btn{padding:7px 14px;border:1px solid #1d4ed8;background:#eff6ff;color:#1d4ed8;border-radius:10px;font-size:12.5px;font-weight:700;cursor:pointer}
  .csv-btn:hover{background:#dbeafe}
  table.data-table{width:100%;border-collapse:collapse;font-size:13px}
  table.data-table th,table.data-table td{border-bottom:1px solid #eef2f7;padding:9px 10px;text-align:left}
  table.data-table th{background:#f8fafc;color:#475569;font-weight:700;position:sticky;top:0}
  table.data-table tr:hover{background:#f8fafc}
  .pager{display:flex;align-items:center;justify-content:space-between;margin-top:12px;font-size:12.5px;color:var(--muted)}
  .pager button{padding:5px 12px;border:1px solid var(--line);border-radius:8px;background:#fff;cursor:pointer;font-size:12.5px}
  .pager button:disabled{opacity:.45;cursor:not-allowed}
  .empty-box{margin-top:12px;padding:20px;text-align:center;color:#6b7280;background:#f8fafc;border-radius:12px;font-size:13.5px}
  .debug-box{margin-top:20px;background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px 16px;font-size:12.5px;color:#6b7280}
  .debug-box summary{cursor:pointer;font-weight:600}
  .debug-box pre{margin:10px 0 0;padding:12px;border-radius:8px;background:#0f172a;color:#cbd5e1;overflow:auto;font-size:11.5px;white-space:pre-wrap}
  .lightbox{position:fixed;inset:0;background:rgba(15,23,42,.86);display:none;align-items:center;justify-content:center;z-index:9999;padding:20px}
  .lightbox.open{display:flex}
  .lightbox-inner{max-width:96vw;max-height:94vh;display:flex;flex-direction:column;align-items:center;gap:10px}
  .lightbox-inner img{max-width:92vw;max-height:82vh;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.45);background:#111827}
  .lightbox-bar{display:flex;align-items:center;gap:16px;color:#f8fafc;font-size:13.5px}
  .lightbox-close{border:none;background:#fff;color:#111827;border-radius:999px;padding:6px 16px;font-weight:700;cursor:pointer}
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <h1>小红书黑名单核对报告</h1>
    <div class="hero-sub">
      <span><b>运行模式：</b>${escapeHtml(modeLabel)}</span>
      <span><b>使用设备：</b>${escapeHtml(driverLabel)}</span>
      <span><b>生成时间：</b>${escapeHtml(new Date().toLocaleString())}</span>
      <span><b>耗时：</b>${escapeHtml(elapsedSec)}</span>
      <span><b>结果说明：</b>${escapeHtml(finishSummaryZh)}</span>
    </div>
    <div class="conclusion">
      ${
        isPrecheck
          ? `🔒 <b>结论一目了然：</b>本次从你的黑名单中共提取核对了 <b>${totalScanned} 人</b>；其中 <b>${toDeleteItems.length} 人已进入主页确认注销</b>（建议删除），<b>${keptNormalItems.length} 人为正常账号</b>${
              reviewItems.length > 0 ? `，另有 <b>${reviewItems.length} 人触发防伪装/单信号保护未动</b>` : ''
            }。本次为只读预检查，<b>实际删除 0 人，你的 ${totalScanned} 个黑名单账号目前全部保留未动</b>。`
          : `🧹 <b>清理结果：</b>本次共扫描 <b>${totalScanned} 人</b>，实际<b>已解除拉黑 ${deletedItems.length} 人</b>，继续保留 <b>${totalKept} 人</b>。下方已分别列出“本次已删除”“其余已注销”与“完整黑名单明细”。`
      }
    </div>
    <div class="tip-mac">💡 提示：在 Mac 版小红书里，从某人主页点返回黑名单后，App 默认只先显示前 10 条（其余账号都在，并未丢失），用力向上滑动即可加载后续全部黑名单。</div>
  </header>

  <section class="summary-grid">
    <div class="sum-card">
      <div class="label">提取的黑名单总数</div>
      <div class="num">${totalScanned}</div>
      <div class="desc">下方可查看与搜索全部明细</div>
    </div>
    <div class="sum-card">
      <div class="label">本次已删除（解除拉黑）</div>
      <div class="num" style="color:${deletedItems.length > 0 ? 'var(--red)' : '#6b7280'}">${deletedItems.length}</div>
      <div class="desc">${deletedItems.length === 0 ? '本次未删除任何人' : '已完成解除并留痕'}</div>
    </div>
    <div class="sum-card">
      <div class="label">建议删除（已确认注销）</div>
      <div class="num" style="color:var(--green)">${toDeleteItems.length}</div>
      <div class="desc">均已核验昵称与小红书号 (null)</div>
    </div>
    <div class="sum-card">
      <div class="label">继续保留（未删除）</div>
      <div class="num" style="color:var(--blue)">${keptNormalItems.length + reviewItems.length}</div>
      <div class="desc">正常账号 ${keptNormalItems.length} 人${reviewItems.length > 0 ? ` · 保护未删 ${reviewItems.length} 人` : ''}</div>
    </div>
  </section>

  ${deletedSectionHtml}
  ${toDeleteSectionHtml}
  ${reviewSectionHtml}

  <section class="panel">
    <div class="panel-head">
      <h2>📋 完整黑名单提取清单（共 ${fullListRows.length} 人，可搜索核对）</h2>
      <p>这里包含本次从你黑名单里提取出来的全部账号，方便核对人数是否一致，并可一键导出 CSV 表格。</p>
    </div>

    <div class="toolbar">
      <div class="filter-group" id="filter-group">
        <button type="button" class="fbtn active" data-cat="all">全部 (${fullListRows.length})</button>
        <button type="button" class="fbtn" data-cat="to_delete">建议删除·已注销 (${toDeleteItems.length})</button>
        ${deletedItems.length > 0 ? `<button type="button" class="fbtn" data-cat="deleted">本次已删除 (${deletedItems.length})</button>` : ''}
        ${reviewItems.length > 0 ? `<button type="button" class="fbtn" data-cat="review">已保护·待核对 (${reviewItems.length})</button>` : ''}
        <button type="button" class="fbtn" data-cat="kept">继续保留·正常账号 (${keptNormalItems.length})</button>
      </div>
      <div class="search-wrap">
        <input id="search-input" class="search-input" type="search" placeholder="输入昵称或位置搜索核对...">
        <button type="button" class="csv-btn" id="btn-export-csv">导出完整清单 CSV</button>
      </div>
    </div>

    <div style="overflow-x:auto">
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:64px">序号</th>
            <th>黑名单昵称</th>
            <th>所在位置（上下邻居）</th>
            <th style="width:170px">账号分类</th>
            <th style="width:170px">本次处理状态</th>
          </tr>
        </thead>
        <tbody id="full-list-tbody"></tbody>
      </table>
    </div>
    <div class="pager">
      <span id="pager-info"></span>
      <div style="display:flex;gap:8px">
        <button type="button" id="btn-prev">上一页</button>
        <button type="button" id="btn-next">下一页</button>
        <button type="button" id="btn-show-all">显示全部</button>
      </div>
    </div>
  </section>

  ${debugDetailsHtml}
</div>

<div class="lightbox" id="lightbox" role="dialog" aria-modal="true">
  <div class="lightbox-inner">
    <img id="lightbox-img" src="" alt="放大预览">
    <div class="lightbox-bar">
      <span id="lightbox-title"></span>
      <button type="button" class="lightbox-close" id="lightbox-close">关闭 (ESC)</button>
    </div>
  </div>
</div>

<script>
(function(){
  var ALL_ROWS = ${safeJsonForScript(fullListRows)};
  var activeCat = 'all';
  var keyword = '';
  var page = 1;
  var pageSize = 50;
  var showAll = false;

  var tbody = document.getElementById('full-list-tbody');
  var pagerInfo = document.getElementById('pager-info');
  var btnPrev = document.getElementById('btn-prev');
  var btnNext = document.getElementById('btn-next');
  var btnShowAll = document.getElementById('btn-show-all');

  function esc(s){
    return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function pillClass(cat){
    if(cat === 'deleted') return 'pill-red';
    if(cat === 'to_delete') return 'pill-green';
    if(cat === 'review') return 'pill-amber';
    return 'pill-gray';
  }

  function getFiltered(){
    var q = keyword.trim().toLowerCase();
    return ALL_ROWS.filter(function(r){
      if(activeCat !== 'all' && r.cat !== activeCat) return false;
      if(q && (r.name.toLowerCase().indexOf(q) === -1 && r.loc.toLowerCase().indexOf(q) === -1)) return false;
      return true;
    });
  }

  function render(){
    var list = getFiltered();
    var totalPages = Math.max(1, Math.ceil(list.length / pageSize));
    if(page > totalPages) page = totalPages;
    var slice = showAll ? list : list.slice((page - 1) * pageSize, page * pageSize);

    if(!slice.length){
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#6b7280;padding:24px">没有匹配的记录</td></tr>';
    } else {
      tbody.innerHTML = slice.map(function(r){
        return '<tr>' +
          '<td><b>#' + r.seq + '</b></td>' +
          '<td><b>' + esc(r.name) + '</b></td>' +
          '<td style="color:#4b5563">' + esc(r.loc || '-') + '</td>' +
          '<td><span class="pill ' + pillClass(r.cat) + '">' + esc(r.catLabel) + '</span></td>' +
          '<td>' + esc(r.action) + '</td>' +
        '</tr>';
      }).join('');
    }
    pagerInfo.textContent = showAll
      ? ('共 ' + list.length + ' 条（已全部展开）')
      : ('共 ' + list.length + ' 条 · 第 ' + page + ' / ' + totalPages + ' 页');
    btnPrev.disabled = showAll || page <= 1;
    btnNext.disabled = showAll || page >= totalPages;
    btnShowAll.textContent = showAll ? '恢复分页' : '显示全部';
  }

  document.getElementById('filter-group').addEventListener('click', function(e){
    var b = e.target.closest('.fbtn');
    if(!b) return;
    activeCat = b.getAttribute('data-cat') || 'all';
    page = 1;
    document.querySelectorAll('#filter-group .fbtn').forEach(function(x){ x.classList.toggle('active', x === b); });
    render();
  });

  document.getElementById('search-input').addEventListener('input', function(e){
    keyword = e.target.value || '';
    page = 1;
    render();
  });

  btnPrev.addEventListener('click', function(){ if(page > 1){ page--; render(); } });
  btnNext.addEventListener('click', function(){ page++; render(); });
  btnShowAll.addEventListener('click', function(){ showAll = !showAll; page = 1; render(); });

  document.getElementById('btn-export-csv').addEventListener('click', function(){
    var headers = ['序号','黑名单昵称','所在位置','账号分类','小红书号','本次处理状态'];
    var csvEsc = function(v){ return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
    var lines = [headers.map(csvEsc).join(',')].concat(ALL_ROWS.map(function(r){
      return [r.seq, r.name, r.loc, r.catLabel, r.redId, r.action].map(csvEsc).join(',');
    }));
    var blob = new Blob(['\\uFEFF' + lines.join('\\n')], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'xhs-blacklist-full-' + Date.now() + '.csv';
    a.click();
    setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
  });

  var lb = document.getElementById('lightbox');
  var lbImg = document.getElementById('lightbox-img');
  var lbTitle = document.getElementById('lightbox-title');
  function closeLb(){ lb.classList.remove('open'); lbImg.src = ''; }
  document.addEventListener('click', function(e){
    var btn = e.target.closest('[data-zoom-src]');
    if(btn){
      lbImg.src = btn.getAttribute('data-zoom-src') || '';
      lbTitle.textContent = btn.getAttribute('data-zoom-title') || '';
      lb.classList.add('open');
    }
  });
  document.getElementById('lightbox-close').addEventListener('click', closeLb);
  lb.addEventListener('click', function(e){ if(e.target === lb) closeLb(); });
  document.addEventListener('keydown', function(e){ if(e.key === 'Escape') closeLb(); });

  render();
})();
</script>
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
