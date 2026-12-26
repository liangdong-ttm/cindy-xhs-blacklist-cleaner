'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createRollingBlacklistTracker,
  sanitizeAxControls,
  detectMacRisk,
  parseMacBlacklistRows,
  parseMacProfileDetail,
  parseMacConfirmDialog,
  parseMacChatPage,
  parseMacChatSettings,
  detectMacXiaohongshuPage,
} = require('./mac-app.cjs');
const { sortReportItems } = require('./runner.cjs');

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max, rng) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.round(lo + (hi - lo) * rng());
}

function createMacAppRunner(macClient, opts = {}) {
  const sleep = opts.sleep || defaultSleep;
  const rng = opts.rng || Math.random;
  const isMockClock = Boolean(opts.sleep);
  const debugLogDir = opts.debugLogDir || (isMockClock ? null : path.join(os.tmpdir(), 'cindy-xhs-blacklist-logs'));

  let activeJob = null;

  function pushLog(job, level, message) {
    job.logs.push({ at: new Date().toISOString(), level, message });
    if (job.logs.length > 360) job.logs.splice(0, job.logs.length - 360);
  }

  function addAnomaly(job, code, detail) {
    if (!job || !job._debug) return;
    if (!job._debug.anomalies.some((a) => a.code === code)) {
      job._debug.anomalies.push({ at: new Date().toISOString(), code, detail });
    }
  }

  function initDebugFile(job) {
    if (!debugLogDir || opts.disableDebugFile) return null;
    try {
      fs.mkdirSync(debugLogDir, { recursive: true });
      const filePath = path.join(debugLogDir, `${job.jobId}.jsonl`);
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          at: new Date().toISOString(),
          event: 'job_start',
          jobId: job.jobId,
          mode: job.mode,
          limits: job.limits,
        }) + '\n',
        'utf8'
      );
      return filePath;
    } catch {
      return null;
    }
  }

  function recordTrace(job, eventObj, compactLine) {
    if (!job || !job._debug) return;
    const entry = { at: new Date().toISOString(), ...eventObj };
    if (compactLine) {
      job._debug.tailTrace.push(compactLine);
      if (job._debug.tailTrace.length > 35) {
        job._debug.tailTrace.splice(0, job._debug.tailTrace.length - 35);
      }
    }
    if (job.debugLogPath) {
      try {
        fs.appendFileSync(job.debugLogPath, JSON.stringify(entry) + '\n', 'utf8');
      } catch {}
    }
  }

  function buildDebugSummary(job) {
    const d = job._debug || {};
    return {
      debugLogPath: job.debugLogPath || null,
      scrolls: job.stats?.scrolls || 0,
      uniqueListed: job.stats?.listedTotal || 0,
      rawRowsSeen: d.rawRowsSeen || 0,
      streamLen: d.streamLen || 0,
      overlapZeroGaps: d.overlapZeroGaps || 0,
      topResets: d.topResets || 0,
      spinnerHits: d.spinnerHits || 0,
      paginationWaits: d.paginationWaits || 0,
      maxPageLoadMs: d.maxPageLoadMs || 0,
      endBannerSeen: Boolean(d.endBannerSeen),
      currentScrollDelta: d.currentScrollDelta || -32,
      anomalies: Array.isArray(d.anomalies) ? d.anomalies.slice(-20) : [],
      tailTrace: Array.isArray(d.tailTrace) ? d.tailTrace.slice(-25) : [],
    };
  }

  function pushAuditFrame(job, frame, targetProofArr) {
    if (!job || !frame || !frame.imageDataUrl) return;
    const entry = {
      id: `mf_${++job._frameSeq}`,
      at: new Date().toISOString(),
      stage: frame.stage || 'blacklist_view',
      label: frame.label || '',
      rowKey: frame.rowKey || null,
      displayName: frame.displayName || null,
      tapRel: frame.tapRel || null,
      imageDataUrl: frame.imageDataUrl,
    };
    job.liveFrame = entry;
    job.auditFrames.push(entry);
    if (job.auditFrames.length > 80) {
      job.auditFrames.splice(0, job.auditFrames.length - 80);
    }
    if (Array.isArray(targetProofArr)) {
      targetProofArr.push(entry);
    }
  }

  function recordTiming(job, res) {
    if (!job || !res) return;
    const total = (Number(res.axMs) || 0) + (Number(res.captureMs) || 0);
    if (total > 0) {
      job._frameSamples++;
      job._frameTotalMs += total;
    }
    if (res.backend) job._backend = res.backend;
  }

  async function grabShot(options = {}) {
    try {
      if (typeof macClient.cropLast === 'function') {
        const res = await macClient.cropLast({
          cropRel: options.cropRel,
          markerRel: options.markerRel,
          maxWidth: options.maxWidth || 360,
          quality: options.quality || 0.65,
        });
        if (res?.ok && res.screenshotDataUrl) return res.screenshotDataUrl;
      }
    } catch {}
    return null;
  }

  function buildSig(rows) {
    return (rows || []).map((r) => r.rowKey).join('|');
  }

  function snapshotJob(job) {
    if (!job) return { status: 'idle', jobId: null };
    const elapsedSec = Math.max(1, Math.round((Date.now() - job._startedMs) / 1000));
    const avgFrameMs = job._frameSamples > 0 ? Math.round(job._frameTotalMs / job._frameSamples) : 0;
    const rowsPerMin = Math.round(((job.stats.listedTotal || 0) * 60) / elapsedSec);
    return {
      jobId: job.jobId,
      driver: 'mac_app',
      mode: job.mode,
      readOnlyPrecheck: job.mode === 'precheck' || job.mode === 'scan',
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      stopReason: job.stopReason,
      error: job.error,
      currentTarget: job.currentTarget,
      stats: { ...job.stats },
      limits: { ...job.limits },
      metrics: {
        backend: job._backend || 'ax+sck',
        avgFrameMs,
        rowsPerMin,
        elapsedSec,
      },
      liveFrame: job.liveFrame || null,
      auditFrames: job.auditFrames.slice(-120),
      items: sortReportItems(job.items),
      newActiveKeys: [...job.newActiveKeys],
      debugLogPath: job.debugLogPath || null,
      debugSummary: buildDebugSummary(job),
      logs: job.logs.slice(-150),
    };
  }

  async function inspectScreen(params = {}) {
    const res = await macClient.inspect({
      includeShot: params.includeScreenshot !== false,
      maxWidth: 420,
      quality: 0.7,
    });
    if (!res.ok) {
      const err = new Error(res.message || res.error || 'Mac 版小红书探测失败');
      err.code = res.error || 'MAC_APP_INSPECT_FAILED';
      throw err;
    }
    const nodes = res.nodes || [];
    const route = detectMacXiaohongshuPage(nodes, params);
    const listInfo = parseMacBlacklistRows(nodes, params);
    const profile = parseMacProfileDetail(nodes, params);
    const chatPage = parseMacChatPage(nodes);
    const chatSettings = parseMacChatSettings(nodes);

    return {
      driver: 'mac_app',
      backend: res.backend || 'ax+sck',
      axMs: res.axMs,
      captureMs: res.captureMs,
      window: res.window,
      detectedPage: route.page,
      risk: detectMacRisk(nodes),
      blacklist: {
        isBlacklistPage: listInfo.isBlacklistPage,
        hasBlacklistHeader: listInfo.hasBlacklistHeader,
        isEmptyList: listInfo.isEmptyList,
        rowCount: listInfo.rows.length,
        rows: listInfo.rows,
      },
      profile,
      chatPage,
      chatSettings,
      screenshotDataUrl: res.screenshotDataUrl || null,
      axNodeCount: nodes.length,
      sanitizedControls: sanitizeAxControls(nodes, 40),
    };
  }

  async function clickBack(backButton) {
    if (backButton?.absTap) {
      await macClient.clickAbs(backButton.absTap.x, backButton.absTap.y);
      return;
    }
    await macClient.clickRel(0.04, 0.08);
  }

  async function waitForAxCondition(predicateFn, params, job, timeoutMs = 2600, needShotOnReady = false) {
    const started = Date.now();
    let lastRes = null;
    let lastMatch = null;
    while (Date.now() - started < timeoutMs) {
      if (job && job.stopRequested) return { stopped: true };
      const res = await macClient.inspect({ includeShot: false });
      if (!res.ok) throw new Error(res.message || res.error || '读取 Mac 小红书界面失败');
      recordTiming(job, res);
      lastRes = res;
      const risk = detectMacRisk(res.nodes || []);
      if (risk.triggered) return { stopped: false, risk, res };
      const match = predicateFn(res.nodes || []);
      lastMatch = match;
      if (match && match.ready) {
        if (needShotOnReady) {
          const withShot = await macClient.inspect({ includeShot: true, maxWidth: 420, quality: 0.68 });
          recordTiming(job, withShot);
          return { stopped: false, res: withShot, match: predicateFn(withShot.nodes || []) || match };
        }
        return { stopped: false, res, match };
      }
      await sleep(160);
    }
    return { stopped: false, res: lastRes, match: lastMatch, timedOut: true };
  }

  /**
   * Self-healing navigation back to「黑名单」using exact AX element rects (resolution-independent!).
   */
  async function navigateToBlacklist(params, job, maxSteps = 10) {
    const captureScreenshots = params.captureScreenshots !== false;
    let lastRouteSig = '';
    let sameRouteCount = 0;
    for (let step = 0; step < maxSteps; step++) {
      if (job && job.stopRequested) return { ok: false, stopped: true };
      const res = await macClient.inspect({ includeShot: captureScreenshots, maxWidth: 380, quality: 0.62 });
      if (!res.ok) throw new Error(res.message || res.error || '读取 Mac 小红书界面失败');
      recordTiming(job, res);
      const route = detectMacXiaohongshuPage(res.nodes || [], params);
      if (route.page === 'risk_control') return { ok: false, risk: route.risk };
      if (route.page === 'blacklist_list') {
        if (step > 0) pushLog(job, 'info', `[Mac 寻路容错] 已自动回到「黑名单」列表页（共 ${step} 步）`);
        return { ok: true, listInfo: route.listInfo, res };
      }

      const routeSig = `${route.page}|${route.action || ''}|${route.label || ''}|${(res.nodes || []).length}`;
      if (routeSig === lastRouteSig) {
        sameRouteCount++;
        if (sameRouteCount >= 2 && route.action !== 'scroll_down') {
          pushLog(job, 'warn', `[Mac 寻路容错] 页面连续停留在 ${route.page} 无变化（可能存在未登录页或未知弹窗），已停止盲点`);
          return { ok: false, reason: 'NAV_STALLED', page: route.page };
        }
      } else {
        sameRouteCount = 0;
        lastRouteSig = routeSig;
      }

      if (route.action === 'click' && route.absTap) {
        pushLog(job, 'info', `[Mac 寻路容错] 当前在 ${route.page} → ${route.label}`);
        if (captureScreenshots && job) {
          const shot = await grabShot({ markerRel: [route.relTap.x, route.relTap.y], maxWidth: 340 });
          pushAuditFrame(job, { stage: 'nav_recover', label: `自动寻路：${route.label}`, tapRel: route.relTap, imageDataUrl: shot });
        }
        await macClient.clickAbs(route.absTap.x, route.absTap.y);
        await sleep(550);
        continue;
      }

      if (route.action === 'click_rel' && route.relTap) {
        pushLog(job, 'info', `[Mac 寻路容错] 当前在 ${route.page} → ${route.label}`);
        await macClient.clickRel(route.relTap.x, route.relTap.y);
        await sleep(550);
        continue;
      }

      if (route.action === 'scroll_down') {
        pushLog(job, 'info', `[Mac 寻路容错] ${route.label}`);
        await macClient.scroll(-32, 10);
        await sleep(450);
        continue;
      }

      await clickBack(route.backButton);
      await sleep(520);
    }

    const finalRes = await macClient.inspect({ includeShot: false });
    const listInfo = parseMacBlacklistRows(finalRes.nodes || [], params);
    if (listInfo.isBlacklistPage) return { ok: true, listInfo, res: finalRes };
    return { ok: false, reason: 'FAILED_TO_RETURN_TO_BLACKLIST' };
  }

  async function unblockViaDirectButton(profile, params, job, targetRow, proofShots) {
    if (!profile?.directUnblockButton?.absTap) return { ok: false, reason: 'DIRECT_UNBLOCK_NOT_FOUND' };
    const captureScreenshots = params.captureScreenshots !== false;
    const btn = profile.directUnblockButton;

    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [btn.relTap.x, btn.relTap.y], maxWidth: 360 });
      pushAuditFrame(job, {
        stage: 'unblock_before',
        label: `点击主页「${btn.label}」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: btn.relTap,
        imageDataUrl: img,
      }, proofShots);
    }

    pushLog(job, 'info', `点击主页「${btn.label}」按钮 (${targetRow.displayName})`);
    await macClient.clickAbs(btn.absTap.x, btn.absTap.y);
    await sleep(500);

    let postRes = await macClient.inspect({ includeShot: captureScreenshots, maxWidth: 360 });
    recordTiming(job, postRes);
    const dlg = parseMacConfirmDialog(postRes.nodes || []);
    if (dlg.isDialog && dlg.confirmButton?.absTap) {
      if (captureScreenshots) {
        const dlgImg = await grabShot({ markerRel: [dlg.confirmButton.relTap.x, dlg.confirmButton.relTap.y], maxWidth: 360 });
        pushAuditFrame(job, {
          stage: 'tap_confirm_dialog',
          label: `二次弹窗点击「${dlg.confirmButton.label}」(${targetRow.displayName})`,
          rowKey: targetRow.rowKey,
          displayName: targetRow.displayName,
          tapRel: dlg.confirmButton.relTap,
          imageDataUrl: dlgImg,
        }, proofShots);
      }
      await macClient.clickAbs(dlg.confirmButton.absTap.x, dlg.confirmButton.absTap.y);
      await sleep(600);
      postRes = await macClient.inspect({ includeShot: captureScreenshots, maxWidth: 360 });
      recordTiming(job, postRes);
    }

    const postProf = parseMacProfileDetail(postRes.nodes || [], params);
    const toast = (postRes.nodes || []).some((n) => /已解除拉黑|已移出黑名单|已取消拉黑/.test(String(n.desc || n.title || n.text || '')));
    const verifiedOff = Boolean(toast || (postProf.pageType === 'profile_detail' && !postProf.directUnblockButton && !postProf.isStillBlocked));

    if (captureScreenshots && postRes?.screenshotDataUrl) {
      pushAuditFrame(job, {
        stage: 'unblock_after',
        label: `已解除拉黑留痕 (${verifiedOff ? '已核验解除' : '待复核'}) · ${targetRow.displayName}`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        imageDataUrl: postRes.screenshotDataUrl,
      }, proofShots);
    }

    const backRes = await navigateToBlacklist(params, job, 8);
    if (!backRes.ok) return backRes;
    return { ok: true, method: 'mac_app_direct_button', verifiedOff };
  }

  async function unblockViaImSwitch(profile, params, job, targetRow, proofShots) {
    if (!profile?.messageButton?.absTap) {
      return { ok: false, reason: 'MESSAGE_BUTTON_NOT_FOUND', message: '详情页未识别到「私信 / 发私信」按钮' };
    }
    const captureScreenshots = params.captureScreenshots !== false;
    const msgBtn = profile.messageButton;

    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [msgBtn.relTap.x, msgBtn.relTap.y], maxWidth: 360 });
      pushAuditFrame(job, {
        stage: 'tap_message',
        label: `点击「${msgBtn.label}」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: msgBtn.relTap,
        imageDataUrl: img,
      }, proofShots);
    }

    pushLog(job, 'info', `点击详情页「${msgBtn.label}」进入私信页`);
    await macClient.clickAbs(msgBtn.absTap.x, msgBtn.absTap.y);
    await sleep(450);

    const chatWait = await waitForAxCondition(
      (nodes) => {
        const c = parseMacChatPage(nodes);
        return { ready: c.isChatPage, ...c };
      },
      params,
      job,
      3000,
      captureScreenshots
    );
    if (chatWait.stopped) return { ok: false, stopped: true };
    if (chatWait.risk) return { ok: false, risk: chatWait.risk };
    if (!chatWait.match?.ready || !chatWait.match?.moreButton?.absTap) {
      return { ok: false, reason: 'CHAT_PAGE_OR_MORE_NOT_FOUND', message: '未能进入私信聊天页或未找到右上角「...」按钮' };
    }

    const moreBtn = chatWait.match.moreButton;
    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [moreBtn.relTap.x, moreBtn.relTap.y], maxWidth: 360 });
      pushAuditFrame(job, {
        stage: 'tap_chat_more',
        label: `私信页点击右上角「...」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: moreBtn.relTap,
        imageDataUrl: img,
      }, proofShots);
    }

    pushLog(job, 'info', '点击私信页右上角「...」进入聊天设置');
    await macClient.clickAbs(moreBtn.absTap.x, moreBtn.absTap.y);
    await sleep(450);

    const setWait = await waitForAxCondition(
      (nodes) => {
        const s = parseMacChatSettings(nodes);
        return { ready: s.isChatSettingsPage, ...s };
      },
      params,
      job,
      3000,
      captureScreenshots
    );
    if (setWait.stopped) return { ok: false, stopped: true };
    if (setWait.risk) return { ok: false, risk: setWait.risk };
    if (!setWait.match?.ready || !setWait.match?.switchButton) {
      return { ok: false, reason: 'CHAT_SETTINGS_NOT_OPENED', message: '未能进入聊天设置页或未找到「加入黑名单」开关' };
    }

    const sw = setWait.match.switchButton;
    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [sw.relTap.x, sw.relTap.y], maxWidth: 360 });
      pushAuditFrame(job, {
        stage: 'unblock_before',
        label: `关闭「加入黑名单」开关前 (AX=${setWait.match.switchChecked ? '开' : '关'}) · ${targetRow.displayName}`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: sw.relTap,
        imageDataUrl: img,
      }, proofShots);
    }

    if (setWait.match.switchChecked === false) {
      pushLog(job, 'info', '检测到「加入黑名单」AXCheckBox 已为关闭状态 (val=0)，直接返回');
      const backRes = await navigateToBlacklist(params, job, 8);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'mac_app_im_switch_already_off', verifiedOff: true };
    }

    pushLog(job, 'info', '关闭「加入黑名单」开关（AXCheckBox val: 1 → 0）');
    if (sw.absTap) await macClient.clickAbs(sw.absTap.x, sw.absTap.y);
    else await macClient.clickRel(sw.relTap.x, sw.relTap.y);
    await sleep(550);

    const postRes = await macClient.inspect({ includeShot: captureScreenshots, maxWidth: 360 });
    recordTiming(job, postRes);
    const postSettings = parseMacChatSettings(postRes.nodes || []);
    const verifiedOff = Boolean(postSettings.unblockedToastVisible || postSettings.switchChecked === false);

    if (captureScreenshots && postRes?.screenshotDataUrl) {
      pushAuditFrame(job, {
        stage: 'unblock_after',
        label: `已解除拉黑留痕 (${verifiedOff ? 'AX已核验关闭' : '待复核'}) · ${targetRow.displayName}`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        imageDataUrl: postRes.screenshotDataUrl,
      }, proofShots);
    }

    const backRes = await navigateToBlacklist(params, job, 8);
    if (!backRes.ok) return backRes;
    return { ok: true, method: 'mac_app_im_switch', verifiedOff };
  }

  /**
   * Smart dynamic-pagination wait after scrolling:
   * - Always lets scroll inertia & dynamic list render settle (default 1.1s~1.8s).
   * - Actively detects "进行中 / 加载中" spinner and extends wait up to ~5.5s until new rows arrive.
   * - Stops early as soon as new rows appear and spinner finishes, avoiding blind over-waiting.
   */
  async function waitForScrollArrival(job, params, prevRawSig, waitOpts = {}) {
    const minSettleMs = Number(waitOpts.minSettleMs ?? 1100);
    const maxWaitMs = Number(waitOpts.maxWaitMs ?? 2600);
    const spinnerExtraMs = Number(waitOpts.spinnerExtraMs ?? 3200);
    const pollStepMs = 400;
    const t0 = Date.now();

    await sleep(minSettleMs);

    const maxNormalPolls = Math.max(1, Math.ceil(Math.max(0, maxWaitMs - minSettleMs) / pollStepMs));
    const maxSpinnerPolls = Math.max(maxNormalPolls + 2, Math.ceil(Math.max(0, maxWaitMs + spinnerExtraMs - minSettleMs) / pollStepMs));
    let sawSpinner = false;
    let isEndBanner = false;
    let changed = false;
    let loggedSpinner = false;

    for (let p = 0; p < maxSpinnerPolls; p++) {
      if (job && job.stopRequested) break;
      const probe = await macClient.inspect({ includeShot: false });
      if (!probe || !probe.ok) break;
      const parsed = parseMacBlacklistRows(probe.nodes || [], params);
      const rawSig = (parsed.rows || []).map((r) => r.displayName).join('|');
      if (parsed.isEndBanner) isEndBanner = true;
      if (parsed.isLoading) {
        sawSpinner = true;
        if (job && job._debug) job._debug.spinnerHits++;
        if (!loggedSpinner) {
          loggedSpinner = true;
          pushLog(job, 'info', `[DEBUG·动态加载] 第 ${job.stats.scrolls} 次下滑检测到列表加载中（进行中），继续等待服务端返回...`);
        }
      }
      if (rawSig && rawSig !== prevRawSig) {
        changed = true;
        if (!parsed.isLoading) break;
      }
      if (isEndBanner && !parsed.isLoading) break;
      if (!sawSpinner && p + 1 >= maxNormalPolls) break;
      if (!isMockClock && !sawSpinner && Date.now() - t0 >= maxWaitMs) break;
      if (!isMockClock && sawSpinner && Date.now() - t0 >= maxWaitMs + spinnerExtraMs) break;
      await sleep(pollStepMs);
    }

    const waitMs = Math.max(0, Date.now() - t0);
    if (job && job._debug) {
      if (sawSpinner || waitMs >= 1600) job._debug.paginationWaits++;
      if (waitMs > job._debug.maxPageLoadMs) job._debug.maxPageLoadMs = waitMs;
      if (isEndBanner) job._debug.endBannerSeen = true;
    }
    return { changed, waitMs, sawSpinner, isEndBanner };
  }

  /**
   * Fast O(1) rewind to Row #1 of Blacklist on Mac Xiaohongshu:
   * Clicking "navi back" -> "黑名单" in Privacy Settings resets even a 1,500-row list back to Row #1 in <1s!
   * Falls back to upward scrolling if the previous page wasn't Privacy Settings.
   */
  async function reenterBlacklistAtTop(params, job, backButton) {
    if (!backButton) return false;
    await clickBack(backButton);
    await sleep(450);
    const mid = await macClient.inspect({ includeShot: false });
    if (!mid || !mid.ok) return false;
    const route = detectMacXiaohongshuPage(mid.nodes || [], params);
    if (route.page === 'privacy_settings' && route.action === 'click' && route.absTap) {
      await macClient.clickAbs(route.absTap.x, route.absTap.y);
      await sleep(700);
      return true;
    }
    if (route.page !== 'blacklist_list') {
      await navigateToBlacklist(params, job, 8);
    }
    return false;
  }

  async function scrollBackToTop(params, job, maxUpScrolls = 45) {
    if (!isMockClock) {
      const curSnap = await macClient.inspect({ includeShot: false });
      if (curSnap && curSnap.ok) {
        const curInfo = parseMacBlacklistRows(curSnap.nodes || [], params);
        if (curInfo.isBlacklistPage && curInfo.backButton) {
          const reentered = await reenterBlacklistAtTop(params, job, curInfo.backButton);
          if (reentered) return true;
        }
      }
    }
    let prevTopSig = '';
    let sameCount = 0;
    for (let i = 0; i < maxUpScrolls; i++) {
      if (job && job.stopRequested) return false;
      const snap = await macClient.inspect({ includeShot: false });
      if (!snap.ok) break;
      const info = parseMacBlacklistRows(snap.nodes || [], params);
      if (!info.isBlacklistPage) break;
      const topSig = (info.rows || []).slice(0, 4).map((r) => r.displayName).join('|');
      if (topSig && topSig === prevTopSig) {
        sameCount++;
        if (sameCount >= 2) return true;
      } else {
        sameCount = 0;
      }
      prevTopSig = topSig;
      await macClient.scroll(90, 14);
      await sleep(260);
    }
    return true;
  }

  async function runJobLoop(job, params) {
    const rawMode = String(params.mode || 'precheck');
    const mode = rawMode === 'clean' || rawMode === 'delete_selected' ? rawMode : 'precheck';
    const isReadOnlyPrecheck = mode === 'precheck';
    const scanScope = params.scanScope === 'full' ? 'full' : 'fast_named';
    // Two-phase Mac precheck:
    //   Phase 1: Single uninterrupted top-to-bottom list scan (0 profile clicks on normal users, 0 top-resets, exact listedTotal).
    //   Phase 2: Automatically click into every "用户已注销" candidate profile (default ON unless verifyProfilesInPrecheck === false)
    //            to strictly verify dual-signal (用户已注销 + 小红书号：(null)) and capture profile screenshots (read-only, 0 unblocks)!
    const twoPhasePrecheck = isReadOnlyPrecheck && scanScope === 'fast_named';
    const listOnlyPrecheck = twoPhasePrecheck;
    const verifyCandidatesInPhase2 = twoPhasePrecheck && params.verifyProfilesInPrecheck !== false;
    const phase2Candidates = [];
    let pendingPhase2 = false;
    let phase1StopReason = null;
    const captureScreenshots = params.captureScreenshots !== false;
    const maxInspect = Math.max(1, Math.min(1500, Number(params.maxInspect || 200)));
    const batchRemoveLimit = Math.max(1, Math.min(50, Number(params.batchRemoveLimit || 5)));
    const maxScrolls = Math.max(1, Math.min(600, Number(params.maxScrolls || 420)));
    const targetTimeoutMs = Math.max(5000, Math.min(120000, Number(params.targetTimeoutMs || 25000)));
    const minDelayMs = Math.max(400, Number(params.minDelayMs || 1500));
    const maxDelayMs = Math.max(minDelayMs, Number(params.maxDelayMs || 3000));
    const skipCachedActive = params.skipCachedActive !== false;

    const remainingKeys = new Set(Array.isArray(params.selectedRowKeys) ? params.selectedRowKeys : []);
    const selectedItemMap = new Map(
      (Array.isArray(params.selectedItems) ? params.selectedItems : [])
        .filter((it) => it && it.rowKey)
        .map((it) => [it.rowKey, it])
    );
    const removedAnchorGroups = new Set(); // "prevName|displayName" where an earlier duplicate was removed in this run
    const seenActiveKeys = new Set(Array.isArray(params.cachedActiveKeys) ? params.cachedActiveKeys : []);
    const visitedInRun = new Set();
    const uniqueListedKeys = new Set();
    const tracker = createRollingBlacklistTracker();

    let scrollCount = 0;
    let consecutiveSameScreen = 0;
    let prevScrollSig = '';
    let lastLoggedPageSig = '';
    let loggedFastForwardOnCurrentReset = false;
    let emptyLoadingRetries = 0;
    let normalScrollDelta = -32;
    let lastScrollWaitMs = 0;
    let lastScrollSawSpinner = false;
    let lastScreenEndBanner = false;
    let orderCounter = 0;
    let didRewindToTop = false;
    const initialSelectedCount = remainingKeys.size;
    job.debugLogPath = initDebugFile(job);

    pushLog(
      job,
      'info',
      listOnlyPrecheck
        ? (verifyCandidatesInPhase2
            ? `[Mac 版小红书 · 两阶段预检查（只读零删除）] 阶段 1/2：单趟零回顶扫全表定位「用户已注销」候选；阶段 2/2：自动逐个进详情页核验双信号（用户已注销 + 小红书号：(null)）并截图留痕`
            : `[Mac 版小红书 · 单趟零回顶预检查（只读零删除）] 一趟扫完黑名单全部条目并提取「用户已注销」候选与位置锚点（清理前自动双信号复核）`)
        : isReadOnlyPrecheck
        ? `[Mac 版小红书 · 预检查模式（只读零删除）] 开始提取黑名单数据与已注销核对清单（范围：${scanScope === 'fast_named' ? '极速精准' : '全量核验'}，上限 ${maxInspect} 人）`
        : mode === 'delete_selected'
        ? `[Mac 版小红书 · 清理模式] 开始精准定位并解除勾选的 ${initialSelectedCount} 个已注销账号拉黑（本批上限 ${batchRemoveLimit} 人，解除前硬校验双信号）`
        : `[Mac 版小红书 · 边查边清] 开始核验并清理已注销账号（本批上限 ${batchRemoveLimit} 人）`
    );

    try {
      await macClient.focus();
      await sleep(220);

      // For a fresh precheck, if Mac Xiaohongshu is ALREADY on blacklist_list (possibly scrolled to bottom from a prior run!),
      // do an O(1) back-to-Privacy-Settings -> re-enter Blacklist so we ALWAYS start cleanly from Row #1!
      if (isReadOnlyPrecheck && !isMockClock) {
        const initSnap = await macClient.inspect({ includeShot: false });
        if (initSnap && initSnap.ok) {
          const initInfo = parseMacBlacklistRows(initSnap.nodes || [], params);
          if (initInfo.isBlacklistPage && initInfo.backButton) {
            const resetOk = await reenterBlacklistAtTop(params, job, initInfo.backButton);
            if (resetOk) {
              pushLog(job, 'info', '[DEBUG·从头校准] 已自动重进黑名单页，确保从第 1 人开始完整预检查');
            }
          }
        }
      }

      while (!job.stopRequested) {
        if (job.stats.checked >= maxInspect) {
          job.status = 'completed';
          job.stopReason = 'MAX_INSPECT_REACHED';
          pushLog(job, 'info', `已达本轮核验上限（${maxInspect} 人），暂停并保留核对清单`);
          break;
        }
        if (!isReadOnlyPrecheck && job.stats.unblocked >= batchRemoveLimit) {
          job.status = 'completed';
          job.stopReason = 'BATCH_REMOVE_LIMIT_REACHED';
          pushLog(job, 'info', `已达单批安全移除上限（${batchRemoveLimit} 人），自动暂停防误操作与风控`);
          break;
        }
        if (mode === 'delete_selected' && initialSelectedCount > 0 && remainingKeys.size === 0) {
          job.status = 'completed';
          job.stopReason = 'ALL_SELECTED_DELETED';
          pushLog(job, 'success', `勾选的 ${job.stats.unblocked} 个已注销账号已全部解除拉黑`);
          break;
        }

        const snap = await macClient.inspect({ includeShot: captureScreenshots, maxWidth: 400, quality: 0.62 });
        if (!snap.ok) throw new Error(snap.message || snap.error || '读取 Mac 版小红书窗口失败');
        recordTiming(job, snap);

        const risk = detectMacRisk(snap.nodes || []);
        if (risk.triggered) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `检测到风控提示「${risk.matchedText}」，已立即停机`);
          break;
        }

        const rawListInfo = parseMacBlacklistRows(snap.nodes || [], params);
        if (!rawListInfo.isBlacklistPage) {
          pushLog(job, 'warn', 'Mac 版小红书当前不在「黑名单」列表页，启动自动寻路容错...');
          const navRes = await navigateToBlacklist(params, job, 10);
          if (navRes.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
          if (navRes.risk) { job.status = 'stopped'; job.stopReason = 'RISK_CONTROL_DETECTED'; break; }
          if (!navRes.ok) {
            job.status = 'stopped';
            job.stopReason = 'NOT_ON_BLACKLIST_PAGE';
            pushLog(job, 'error', '未能自动进入「黑名单」列表页，请先在 Mac 版小红书打开 设置 → 隐私设置 → 黑名单');
            break;
          }
          continue;
        }

        if (rawListInfo.isEmptyList || rawListInfo.rows.length === 0) {
          // After returning from a profile, Mac Xiaohongshu briefly shows an empty "黑名单" + "进行中" spinner
          // for 300-1500ms while re-fetching Page 1 from server — wait up to 5 retries before treating as empty!
          if (!rawListInfo.isEmptyList && emptyLoadingRetries < 5) {
            emptyLoadingRetries++;
            await sleep(500);
            continue;
          }
          if (mode === 'delete_selected' && remainingKeys.size > 0) {
            job.status = 'stopped';
            job.stopReason = 'SELECTED_TARGET_NOT_FOUND';
            pushLog(job, 'warn', `黑名单为空，未能定位到已勾选的 ${remainingKeys.size} 个目标账号`);
          } else {
            job.status = 'completed';
            job.stopReason = 'EMPTY_OR_END_OF_LIST';
            pushLog(job, 'info', '黑名单为空或已扫描到底部');
          }
          break;
        }
        emptyLoadingRetries = 0;

        // Stitch current screen into rolling global list so duplicate "用户已注销" rows across screens keep distinct context-anchored rowKeys,
        // and returning to top after a profile view / unblock re-syncs without double-counting or false END_OF_LIST!
        const stitchedRows = tracker.resolveScreen(rawListInfo.rows);
        const matchMeta = tracker.getLastMatchMeta();
        const listInfo = { ...rawListInfo, rows: stitchedRows };
        const isFastForwardingResync = tracker.wasResynced();
        job._debug.rawRowsSeen += rawListInfo.rows.length;
        job._debug.streamLen = matchMeta.streamLen;
        if (rawListInfo.isEndBanner) {
          lastScreenEndBanner = true;
          job._debug.endBannerSeen = true;
        }

        const curPageSig = buildSig(listInfo.rows);
        if (curPageSig !== lastLoggedPageSig) {
          const compactTrace = `S${scrollCount} mode=${matchMeta.matchMode} rows=${listInfo.rows.length} ov=${matchMeta.overlap} uniq=${uniqueListedKeys.size} stream=${matchMeta.streamLen} wait=${lastScrollWaitMs}ms spin=${lastScrollSawSpinner ? 1 : 0} end=${rawListInfo.isEndBanner ? 1 : 0}`;
          recordTrace(
            job,
            {
              event: 'screen',
              scroll: scrollCount,
              matchMode: matchMeta.matchMode,
              overlap: matchMeta.overlap,
              earlierStart: matchMeta.earlierStart,
              rowCount: listInfo.rows.length,
              uniqueTotal: uniqueListedKeys.size,
              streamLen: matchMeta.streamLen,
              waitMs: lastScrollWaitMs,
              sawSpinner: lastScrollSawSpinner,
              isLoading: Boolean(rawListInfo.isLoading),
              isEndBanner: Boolean(rawListInfo.isEndBanner),
              firstRowKey: listInfo.rows[0]?.rowKey || null,
              lastRowKey: listInfo.rows[listInfo.rows.length - 1]?.rowKey || null,
            },
            compactTrace
          );

          // Live Self-Check #1: Zero-overlap scroll gap detection -> shrink stride automatically!
          if (matchMeta.matchMode === 'gap_new' && !isFastForwardingResync) {
            job._debug.overlapZeroGaps++;
            normalScrollDelta = Math.min(-22, normalScrollDelta + 4);
            job._debug.currentScrollDelta = normalScrollDelta;
            addAnomaly(job, 'GAP_DETECTED', `第 ${scrollCount} 屏与上一屏重叠 0 行，已将步长收敛为 ${normalScrollDelta}`);
            pushLog(
              job,
              'warn',
              `[DEBUG·跳行自检] 第 ${scrollCount} 屏与上一屏重叠 0 行（疑似动态加载跳跃或滚动过猛），已自动调小下次步长至 ${normalScrollDelta}`
            );
          }

          // Live Self-Check #2: Periodic checkpoint every 10 scrolls for 1500-user observability
          if (scrollCount > 0 && scrollCount % 10 === 0 && !isFastForwardingResync) {
            pushLog(
              job,
              'info',
              `[进度·自检] 第 ${scrollCount} 屏 · 已去重 ${uniqueListedKeys.size} 人 · 已发现已注销 ${job.stats.deactivated} 人 · 跳行告警 ${job._debug.overlapZeroGaps} 次 · 慢分页等待 ${job._debug.paginationWaits} 次（最慢 ${job._debug.maxPageLoadMs}ms）`
            );
          }
        }

        if (isFastForwardingResync && !loggedFastForwardOnCurrentReset && visitedInRun.size >= 4) {
          loggedFastForwardOnCurrentReset = true;
          job._debug.topResets++;
          recordTrace(
            job,
            { event: 'top_reset_resync', earlierStart: matchMeta.earlierStart, uniqueTotal: uniqueListedKeys.size, topResets: job._debug.topResets },
            `RESYNC#${job._debug.topResets} alignedIdx=${matchMeta.earlierStart} skip=${uniqueListedKeys.size}`
          );
          pushLog(
            job,
            'info',
            `[DEBUG·回顶自检] 检测到返回黑名单后列表自动刷新回顶部（对齐历史第 ${matchMeta.earlierStart + 1} 条），自动跳过已浏览的 ${uniqueListedKeys.size} 人接续...`
          );
        }

        if (uniqueListedKeys.size > 1600) {
          addAnomaly(job, 'COUNT_EXCEEDS_1500', `去重行数达到 ${uniqueListedKeys.size}（超过常规 1500 上限）`);
          if (uniqueListedKeys.size === 1601) {
            pushLog(
              job,
              'warn',
              `[DEBUG·异常自检] 去重行数已超过小红书常规 1500 上限（当前 ${uniqueListedKeys.size}），请检查调试日志：${job.debugLogPath || '(内存)'}`
            );
          }
        }

        if (captureScreenshots && curPageSig !== lastLoggedPageSig && !isFastForwardingResync) {
          lastLoggedPageSig = curPageSig;
          const pageShot = await grabShot({ maxWidth: 340, quality: 0.6 });
          pushAuditFrame(job, {
            stage: 'blacklist_view',
            label: `黑名单第 ${scrollCount + 1} 屏（AX 精确识别 ${listInfo.rows.length} 行）`,
            imageDataUrl: pageShot,
          });
        } else if (curPageSig !== lastLoggedPageSig) {
          lastLoggedPageSig = curPageSig;
        }

        let nextRow = null;
        let matchedTargetKey = null;
        for (const row of listInfo.rows) {
          if (visitedInRun.has(row.rowKey)) continue;

          if (mode === 'delete_selected') {
            let hitKey = null;
            if (remainingKeys.has(row.rowKey)) {
              hitKey = row.rowKey;
            } else if (row.anchor?.prevName) {
              // Safe same-anchor fallback ONLY when an earlier consecutive row in this exact neighbor group was already unblocked in this batch
              const grp = `${row.anchor.prevName}|${row.displayName}`;
              if (removedAnchorGroups.has(grp)) {
                for (const k of remainingKeys) {
                  const meta = selectedItemMap.get(k);
                  if (meta && meta.displayName === row.displayName && meta.anchor?.prevName === row.anchor.prevName) {
                    hitKey = k;
                    break;
                  }
                }
              }
            }
            if (!hitKey) {
              visitedInRun.add(row.rowKey);
              uniqueListedKeys.add(row.rowKey);
              job.stats.listedTotal = uniqueListedKeys.size;
              continue;
            }
            matchedTargetKey = hitKey;
            nextRow = row;
            break;
          }

          if (scanScope === 'fast_named' && !row.listLooksDeactivated) {
            visitedInRun.add(row.rowKey);
            uniqueListedKeys.add(row.rowKey);
            job.stats.listedTotal = uniqueListedKeys.size;
            job.stats.active++;
            job.items.push({
              orderIndex: orderCounter++,
              rowKey: row.rowKey,
              displayName: row.displayName,
              anchor: row.anchor,
              locationHint: row.locationHint,
              listLooksDeactivated: false,
              verdict: 'ACTIVE',
              reason: 'list_name_normal_fast_mode',
              signals: {},
              actionTaken: 'kept',
            });
            continue;
          }

          // Phase 1 of two-phase precheck: record every "用户已注销" row with list screenshot + neighbor anchor WITHOUT clicking yet
          // (avoids Mac Xiaohongshu's forced jump-back-to-Row-#1 reload during full-list scanning!).
          // Right after Phase 1 reaches the bottom, Phase 2 automatically clicks into each candidate profile for strict dual-signal verification!
          if (listOnlyPrecheck && row.listLooksDeactivated) {
            visitedInRun.add(row.rowKey);
            uniqueListedKeys.add(row.rowKey);
            job.stats.listedTotal = uniqueListedKeys.size;
            job.stats.deactivated++;
            let listRowShot = null;
            if (captureScreenshots) {
              listRowShot = await grabShot({ cropRel: row.cropRel, maxWidth: 520, quality: 0.78 });
            }
            const itemIndex = job.items.length;
            job.items.push({
              orderIndex: orderCounter++,
              rowKey: row.rowKey,
              displayName: row.displayName,
              anchor: row.anchor,
              locationHint: row.locationHint,
              listLooksDeactivated: true,
              verdict: 'CANDIDATE_DEACTIVATED',
              reason: 'list_deactivated_single_pass_pending_dual_check_on_unblock',
              signals: { matchedNameText: row.displayName },
              listScreenshot: listRowShot,
              profileScreenshot: null,
              proofShots: [],
              actionTaken: 'pending_review',
            });
            phase2Candidates.push({
              itemIndex,
              rowKey: row.rowKey,
              displayName: row.displayName,
              anchor: row.anchor,
              locationHint: row.locationHint,
              listScreenshot: listRowShot,
            });
            pushLog(
              job,
              'info',
              verifyCandidatesInPhase2
                ? `[预检查·阶段1/2] 发现「用户已注销」候选（第 ${phase2Candidates.length} 个 · ${row.locationHint || ''}），扫完列表后将自动进详情页核验双信号`
                : `[预检查·单趟零回顶] 发现疑似已注销：「${row.displayName}」（${row.locationHint || ''}）— 未删除，解除前将自动进详情页双信号复核`
            );
            continue;
          }

          if (skipCachedActive && seenActiveKeys.has(row.rowKey)) {
            visitedInRun.add(row.rowKey);
            uniqueListedKeys.add(row.rowKey);
            job.stats.listedTotal = uniqueListedKeys.size;
            job.stats.skippedCached++;
            continue;
          }
          nextRow = row;
          break;
        }

        if (!nextRow) {
          const sig = curPageSig;
          const rawNameSig = (rawListInfo.rows || []).map((r) => r.displayName).join('|');
          // True bottom check: ONLY count stall when a downward scroll leaves the EXACT SAME screen unchanged AND spinner is NOT active!
          if (sig && sig === prevScrollSig && !rawListInfo.isLoading) consecutiveSameScreen++;
          else if (sig !== prevScrollSig) consecutiveSameScreen = 0;
          prevScrollSig = sig;

          // Require 3 unchanged screens (1 normal scroll + 2 strong pagination pull-ups with 1.4s~4.5s dynamic load waits),
          // OR explicit end-of-list banner with unchanged screen, before declaring TRUE END_OF_LIST!
          const confirmedBottom =
            (lastScreenEndBanner && consecutiveSameScreen >= 1) ||
            consecutiveSameScreen >= 3 ||
            scrollCount >= maxScrolls;
          if (confirmedBottom) {
            // In delete_selected mode, if we started mid-list / at bottom after precheck and haven't searched from the very top yet, rewind to top once!
            if (mode === 'delete_selected' && remainingKeys.size > 0 && !didRewindToTop && scrollCount < maxScrolls) {
              didRewindToTop = true;
              pushLog(job, 'info', `当前位置向下未定位到剩余 ${remainingKeys.size} 个目标，自动滚回黑名单顶部从头检索...`);
              await scrollBackToTop(params, job, 45);
              visitedInRun.clear();
              tracker.reset();
              consecutiveSameScreen = 0;
              prevScrollSig = '';
              lastLoggedPageSig = '';
              lastScreenEndBanner = false;
              loggedFastForwardOnCurrentReset = false;
              continue;
            }

            if (mode === 'delete_selected' && remainingKeys.size > 0) {
              job.status = job.stats.unblocked > 0 ? 'completed' : 'stopped';
              job.stopReason = 'SELECTED_TARGET_NOT_FOUND';
              pushLog(
                job,
                'warn',
                `已从头至尾浏览 ${job.stats.listedTotal} 行，未能定位到剩余 ${remainingKeys.size} 个已勾选目标（可能列表位置已变化或已在其他设备解除），建议重新运行一次预检查刷新清单`
              );
              break;
            }

            phase1StopReason = scrollCount >= maxScrolls ? 'MAX_SCROLLS_REACHED' : 'END_OF_LIST';
            if (verifyCandidatesInPhase2 && phase2Candidates.length > 0 && !job.stopRequested) {
              pendingPhase2 = true;
            } else {
              job.status = 'completed';
              job.stopReason = phase1StopReason;
            }
            pushLog(
              job,
              'info',
              `已扫描至黑名单底部（共去重浏览 ${job.stats.listedTotal} 条，发现已注销候选 ${job.stats.deactivated} 人 · 滚动 ${scrollCount} 次 · 跳行告警 ${job._debug.overlapZeroGaps} 次 · 慢分页等待 ${job._debug.paginationWaits} 次）`
            );
            break;
          }

          // Adaptive scroll + smart 1.1s~5.5s dynamic pagination wait:
          // - Normal/fast-forward scroll uses overlap-preserving stride (-32 or shrunk -24) and waits >= 1.1s for dynamic load.
          // - When screen didn't move (Page 1 10-row floor or slow 1500-user server pagination), escalate to strong pull-up + extended wait!
          let waitRes;
          if (consecutiveSameScreen === 1) {
            pushLog(job, 'info', `[DEBUG·分页拉取] 第 ${scrollCount} 屏暂未出现新数据，执行强力上拉并等待动态加载（1.4s~3.6s）...`);
            await macClient.scroll(-68, 20);
            scrollCount++;
            job.stats.scrolls = scrollCount;
            waitRes = await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 1400,
              maxWaitMs: 3600,
              spinnerExtraMs: 3000,
            });
          } else if (consecutiveSameScreen >= 2) {
            pushLog(job, 'info', `[DEBUG·分页拉取] 再次执行双强拉确认是否还有下一页动态加载（1.8s~4.5s）...`);
            await macClient.scroll(-68, 20);
            await sleep(260);
            await macClient.scroll(-68, 20);
            scrollCount++;
            job.stats.scrolls = scrollCount;
            waitRes = await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 1800,
              maxWaitMs: 4500,
              spinnerExtraMs: 3000,
            });
          } else {
            const scrollDelta = isFastForwardingResync ? -34 : normalScrollDelta;
            await macClient.scroll(scrollDelta, 12);
            scrollCount++;
            job.stats.scrolls = scrollCount;
            waitRes = await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: isFastForwardingResync ? 900 : 1100,
              maxWaitMs: isFastForwardingResync ? 1800 : 2400,
              spinnerExtraMs: 3200,
            });
          }
          lastScrollWaitMs = waitRes.waitMs;
          lastScrollSawSpinner = waitRes.sawSpinner;
          if (waitRes.isEndBanner) lastScreenEndBanner = true;
          continue;
        }

        loggedFastForwardOnCurrentReset = false;
        consecutiveSameScreen = 0;
        prevScrollSig = '';
        visitedInRun.add(nextRow.rowKey);
        uniqueListedKeys.add(nextRow.rowKey);
        job.stats.listedTotal = uniqueListedKeys.size;
        job.currentTarget = { rowKey: nextRow.rowKey, displayName: nextRow.displayName, locationHint: nextRow.locationHint };

        const proofShots = [];
        let listRowShot = null;
        if (captureScreenshots) {
          listRowShot = await grabShot({ cropRel: nextRow.cropRel, maxWidth: 380, quality: 0.68 });
          const tapFullShot = await grabShot({
            markerRel: [nextRow.relTap.x, nextRow.relTap.y],
            maxWidth: 360,
            quality: 0.65,
          });
          pushAuditFrame(job, {
            stage: 'tap_row',
            label: `点击黑名单行「${nextRow.displayName}」核验详情`,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            tapRel: nextRow.relTap,
            imageDataUrl: tapFullShot,
          }, proofShots);
        }

        await macClient.clickAbs(nextRow.absTap.x, nextRow.absTap.y);
        await sleep(360);

        let loaded = await waitForAxCondition(
          (nodes) => {
            const prof = parseMacProfileDetail(nodes, params);
            return { ready: prof.pageType === 'profile_detail', profile: prof };
          },
          params,
          job,
          1600,
          captureScreenshots
        );

        if (!loaded.stopped && !loaded.risk && loaded.match?.profile?.verdict === 'STILL_ON_LIST') {
          await macClient.clickAbs(nextRow.absTap.x + 30, nextRow.absTap.y);
          await sleep(400);
          loaded = await waitForAxCondition(
            (nodes) => {
              const prof = parseMacProfileDetail(nodes, params);
              return { ready: prof.pageType === 'profile_detail', profile: prof };
            },
            params,
            job,
            2400,
            captureScreenshots
          );
        }

        if (loaded.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
        if (loaded.risk) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `详情页触发风控「${loaded.risk.matchedText}」，已停机`);
          break;
        }

        const profile = loaded.match?.profile;
        if (!profile || profile.pageType !== 'profile_detail') {
          job.stats.errors++;
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'LOAD_TIMEOUT',
            reason: 'LOAD_TIMEOUT',
            listScreenshot: listRowShot,
            proofShots,
            actionTaken: 'skipped',
          });
          await navigateToBlacklist(params, job, 6);
          continue;
        }

        job.stats.checked++;

        let profileShot = null;
        if (captureScreenshots) {
          profileShot = await grabShot({ cropRel: profile.headerCropRel, maxWidth: 420, quality: 0.68 });
          const fullProfShot = await grabShot({ maxWidth: 360, quality: 0.65 });
          const verdictLabel =
            profile.verdict === 'CONFIRMED_DEACTIVATED'
              ? '确认已注销（双信号）'
              : profile.verdict === 'SUSPECTED_REVIEW'
              ? '单信号待核对'
              : '活跃账号';
          pushAuditFrame(job, {
            stage: 'profile_verified',
            label: `详情核验：${nextRow.displayName} → ${verdictLabel}`,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            imageDataUrl: fullProfShot,
          }, proofShots);
        }

        if (profile.verdict === 'CONFIRMED_DEACTIVATED') {
          job.stats.deactivated++;
          const record = {
            orderIndex: orderCounter++,
            rowKey: matchedTargetKey || nextRow.rowKey,
            displayName: nextRow.displayName,
            anchor: nextRow.anchor,
            locationHint: nextRow.locationHint,
            listLooksDeactivated: nextRow.listLooksDeactivated,
            verdict: 'CONFIRMED_DEACTIVATED',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            proofShots,
            actionTaken: 'pending_review',
          };

          // HARD READ-ONLY LOCK: precheck mode NEVER unblocks anyone!
          if (!isReadOnlyPrecheck && (mode === 'clean' || mode === 'delete_selected')) {
            const targetStartedAt = Date.now();
            const runUnblock = () =>
              profile.directUnblockButton
                ? unblockViaDirectButton(profile, params, job, nextRow, proofShots)
                : unblockViaImSwitch(profile, params, job, nextRow, proofShots);
            let stallTimer = null;
            const res = await Promise.race([
              runUnblock().finally(() => { if (stallTimer) clearTimeout(stallTimer); }),
              new Promise((resolve) => {
                stallTimer = setTimeout(() => {
                  resolve({
                    ok: false,
                    stalled: true,
                    reason: 'TARGET_STALLED_OR_CAPTCHA',
                    message: `单条解除操作超过 ${Math.round(targetTimeoutMs / 1000)} 秒无进展（疑似遇到纯图形滑块验证码或页面卡死），已紧急停机保护`,
                  });
                }, targetTimeoutMs);
              }),
            ]);
            if (res.stalled || Date.now() - targetStartedAt > targetTimeoutMs * 1.5) {
              record.actionTaken = 'unblock_failed';
              record.error = res.message || '操作超时卡死';
              job.stats.errors++;
              job.items.push(record);
              job.status = 'stopped';
              job.stopReason = 'TARGET_STALLED_OR_CAPTCHA';
              pushLog(job, 'error', `${record.error}（请检查小红书窗口是否弹出验证码或网络卡顿后再继续）`);
              break;
            }
            if (!res.ok) {
              if (res.risk) { job.status = 'stopped'; job.stopReason = 'RISK_CONTROL_DETECTED'; break; }
              record.actionTaken = 'unblock_failed';
              record.error = res.message || res.reason;
              job.stats.errors++;
              job.items.push(record);
              pushLog(job, 'warn', `解除拉黑失败「${nextRow.displayName}」：${record.error}`);
              await navigateToBlacklist(params, job, 6);
              continue;
            }
            record.actionTaken = 'unblocked';
            record.unblockMethod = res.method;
            record.verifiedOff = res.verifiedOff;
            job.stats.unblocked++;
            if (matchedTargetKey) remainingKeys.delete(matchedTargetKey);
            if (nextRow.anchor?.prevName) removedAnchorGroups.add(`${nextRow.anchor.prevName}|${nextRow.displayName}`);
            job.items.push(record);
            pushLog(job, 'success', `已解除拉黑并留痕「${nextRow.displayName}」（${nextRow.locationHint || ''}，已保存 ${proofShots.length} 张全过程截图）`);
            await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          } else {
            job.items.push(record);
            pushLog(job, 'success', `[预检查·只读] 确认已注销（双信号）：「${nextRow.displayName}」（${nextRow.locationHint || ''} · ${profile.signals.redIdRawText || '小红书号：(null)'}）— 未删除，已列入核对清单`);
            await clickBack(profile.backButton);
            await sleep(380);
          }
          continue;
        }

        if (profile.verdict === 'SUSPECTED_REVIEW') {
          job.stats.suspected++;
          if (matchedTargetKey) remainingKeys.delete(matchedTargetKey);
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: matchedTargetKey || nextRow.rowKey,
            displayName: nextRow.displayName,
            anchor: nextRow.anchor,
            locationHint: nextRow.locationHint,
            listLooksDeactivated: nextRow.listLooksDeactivated,
            verdict: 'SUSPECTED_REVIEW',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            proofShots,
            actionTaken: 'needs_review',
          });
          pushLog(job, 'warn', `单信号待人工核对（已保护未删）：「${nextRow.displayName}」(${profile.reason})`);
          await clickBack(profile.backButton);
          await sleep(360);
          continue;
        }

        job.stats.active++;
        if (matchedTargetKey) remainingKeys.delete(matchedTargetKey);
        seenActiveKeys.add(nextRow.rowKey);
        job.newActiveKeys.push(nextRow.rowKey);
        job.items.push({
          orderIndex: orderCounter++,
          rowKey: matchedTargetKey || nextRow.rowKey,
          displayName: nextRow.displayName,
          anchor: nextRow.anchor,
          locationHint: nextRow.locationHint,
          listLooksDeactivated: nextRow.listLooksDeactivated,
          verdict: 'ACTIVE',
          reason: profile.reason,
          signals: profile.signals,
          listScreenshot: listRowShot,
          profileScreenshot: profileShot,
          proofShots,
          actionTaken: 'kept',
        });
        if (profile.reason === 'spoofed_name_blocked_by_real_red_id') {
          pushLog(job, 'warn', `已拦截改名伪装账号「${nextRow.displayName}」（检测到真实小红书号 ${profile.signals?.redIdValue || ''}），保留未删`);
        }
        await clickBack(profile.backButton);
        await sleep(320);
      }

      // Phase 2 of Two-Phase Precheck:
      // After Phase 1 completes a single zero-reset pass over the entire list (locking exact listedTotal),
      // automatically click into each "用户已注销" candidate profile (up to maxInspect) to verify strict dual-signal
      // (用户已注销 + 小红书号：(null)) and capture profile screenshots — strictly read-only, ZERO unblocks!
      if (
        pendingPhase2 &&
        verifyCandidatesInPhase2 &&
        phase2Candidates.length > 0 &&
        !job.stopRequested &&
        job.status === 'running'
      ) {
        const toVerify = phase2Candidates.slice(0, maxInspect);
        const pendingMap = new Map(toVerify.map((c) => [c.rowKey, c]));
        let p2Scrolls = 0;
        let p2SameScreen = 0;
        let p2PrevSig = '';
        let p2TopRetryDone = false;
        let p2VerifiedSeq = 0;
        const p2MaxScrolls = Math.max(80, maxScrolls * 2);

        pushLog(
          job,
          'info',
          `[预检查·阶段2/2] 扫表完成（共 ${job.stats.listedTotal} 人），开始逐个点进 ${toVerify.length} 个「用户已注销」候选详情页核验双信号（用户已注销 + 小红书号：(null)）与留痕截图（只读零删除）...`
        );
        recordTrace(
          job,
          { event: 'phase2_start', candidateCount: toVerify.length, listedTotal: job.stats.listedTotal },
          `PHASE2_START candidates=${toVerify.length} listed=${job.stats.listedTotal}`
        );

        while (pendingMap.size > 0 && !job.stopRequested && p2Scrolls < p2MaxScrolls) {
          const nav = await navigateToBlacklist(params, job, 6);
          if (nav.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
          if (nav.risk) { job.status = 'stopped'; job.stopReason = 'RISK_CONTROL_DETECTED'; break; }
          if (!nav.ok) {
            pushLog(job, 'warn', `[预检查·阶段2/2] 返回黑名单失败：${nav.message || nav.reason}`);
            break;
          }

          const snap = await macClient.inspect({ includeShot: false });
          if (!snap.ok) {
            await sleep(450);
            continue;
          }
          const rawInfo = parseMacBlacklistRows(snap.nodes || [], params);
          if (!rawInfo.isBlacklistPage) {
            await sleep(450);
            continue;
          }
          if (rawInfo.rows.length === 0) {
            await sleep(600);
            continue;
          }

          const resolvedRows = tracker.resolveScreen(rawInfo.rows, { readOnly: true });
          const meta = tracker.getLastMatchMeta();

          // Prefer verifying any candidate already visible on the current screen (0 extra scroll!)
          const hitRow = resolvedRows.find((r) => r.rowKey && pendingMap.has(r.rowKey));
          if (hitRow) {
            p2SameScreen = 0;
            p2PrevSig = '';
            const cand = pendingMap.get(hitRow.rowKey);
            pendingMap.delete(hitRow.rowKey);
            p2VerifiedSeq++;
            job.currentTarget = { rowKey: cand.rowKey, displayName: cand.displayName, locationHint: cand.locationHint };

            const proofShots = [];
            if (captureScreenshots) {
              const tapFullShot = await grabShot({
                markerRel: [hitRow.relTap.x, hitRow.relTap.y],
                maxWidth: 640,
                quality: 0.8,
              });
              pushAuditFrame(
                job,
                {
                  stage: 'tap_row',
                  label: `[双信号核验 ${p2VerifiedSeq}/${toVerify.length}] 点击「${cand.displayName}」（${cand.locationHint || ''}）`,
                  rowKey: cand.rowKey,
                  displayName: cand.displayName,
                  tapRel: hitRow.relTap,
                  imageDataUrl: tapFullShot,
                },
                proofShots
              );
            }

            await macClient.clickAbs(hitRow.absTap.x, hitRow.absTap.y);
            await sleep(380);

            let loaded = await waitForAxCondition(
              (nodes) => {
                const prof = parseMacProfileDetail(nodes, params);
                return { ready: prof.pageType === 'profile_detail', profile: prof };
              },
              params,
              job,
              1800,
              captureScreenshots
            );
            if (!loaded.stopped && !loaded.risk && loaded.match?.profile?.verdict === 'STILL_ON_LIST') {
              await macClient.clickAbs(hitRow.absTap.x + 30, hitRow.absTap.y);
              await sleep(400);
              loaded = await waitForAxCondition(
                (nodes) => {
                  const prof = parseMacProfileDetail(nodes, params);
                  return { ready: prof.pageType === 'profile_detail', profile: prof };
                },
                params,
                job,
                2400,
                captureScreenshots
              );
            }

            if (loaded.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
            if (loaded.risk) {
              job.status = 'stopped';
              job.stopReason = 'RISK_CONTROL_DETECTED';
              pushLog(job, 'error', `[预检查·阶段2/2] 详情页触发风控「${loaded.risk.matchedText}」，已停机`);
              break;
            }

            const profile = loaded.match?.profile;
            const rec = job.items[cand.itemIndex];
            if (!profile || profile.pageType !== 'profile_detail') {
              job.stats.errors++;
              job.stats.deactivated = Math.max(0, job.stats.deactivated - 1);
              if (rec) {
                rec.verdict = 'LOAD_TIMEOUT';
                rec.reason = 'LOAD_TIMEOUT';
                rec.proofShots = proofShots;
                rec.actionTaken = 'skipped';
              }
              await navigateToBlacklist(params, job, 6);
              continue;
            }

            job.stats.checked++;
            let profileShot = null;
            if (captureScreenshots) {
              profileShot = await grabShot({ cropRel: profile.headerCropRel, maxWidth: 720, quality: 0.85 });
              const fullProfShot = await grabShot({ maxWidth: 640, quality: 0.8 });
              const verdictLabel =
                profile.verdict === 'CONFIRMED_DEACTIVATED'
                  ? '确认已注销（双信号）'
                  : profile.verdict === 'SUSPECTED_REVIEW'
                  ? '单信号待核对'
                  : '活跃/防伪装拦截';
              pushAuditFrame(
                job,
                {
                  stage: 'profile_verified',
                  label: `[双信号核验 ${p2VerifiedSeq}/${toVerify.length}] ${cand.displayName} → ${verdictLabel}`,
                  rowKey: cand.rowKey,
                  displayName: cand.displayName,
                  imageDataUrl: fullProfShot,
                },
                proofShots
              );
            }

            if (profile.verdict === 'CONFIRMED_DEACTIVATED') {
              if (rec) {
                rec.verdict = 'CONFIRMED_DEACTIVATED';
                rec.reason = profile.reason;
                rec.signals = profile.signals;
                rec.profileScreenshot = profileShot;
                rec.proofShots = proofShots;
                rec.actionTaken = 'pending_review';
              }
              pushLog(
                job,
                'success',
                `[预检查·双信号确认 ${p2VerifiedSeq}/${toVerify.length}] ✅ 确认已注销：「${cand.displayName}」（${cand.locationHint || ''} · ${profile.signals?.redIdRawText || '小红书号：(null)'}）— 只读未删除`
              );
            } else if (profile.verdict === 'SUSPECTED_REVIEW') {
              job.stats.deactivated = Math.max(0, job.stats.deactivated - 1);
              job.stats.suspected++;
              if (rec) {
                rec.verdict = 'SUSPECTED_REVIEW';
                rec.reason = profile.reason;
                rec.signals = profile.signals;
                rec.profileScreenshot = profileShot;
                rec.proofShots = proofShots;
                rec.actionTaken = 'needs_review';
              }
              pushLog(
                job,
                'warn',
                `[预检查·单信号保护 ${p2VerifiedSeq}/${toVerify.length}] ⚠️ 仅命中单信号，移入待人工核对：「${cand.displayName}」（${profile.reason}）`
              );
            } else {
              job.stats.deactivated = Math.max(0, job.stats.deactivated - 1);
              job.stats.active++;
              seenActiveKeys.add(cand.rowKey);
              job.newActiveKeys.push(cand.rowKey);
              if (rec) {
                rec.verdict = 'ACTIVE';
                rec.reason = profile.reason;
                rec.signals = profile.signals;
                rec.profileScreenshot = profileShot;
                rec.proofShots = proofShots;
                rec.actionTaken = 'kept';
              }
              pushLog(
                job,
                'warn',
                `[预检查·防伪装拦截 ${p2VerifiedSeq}/${toVerify.length}] 🛡️ 「${cand.displayName}」（${cand.locationHint || ''}）存在真实小红书号 ${profile.signals?.redIdValue || ''}，已排除出已注销名单！`
              );
            }

            recordTrace(
              job,
              {
                event: 'phase2_verified',
                seq: p2VerifiedSeq,
                total: toVerify.length,
                rowKey: cand.rowKey,
                verdict: profile.verdict,
                reason: profile.reason,
                redIdValue: profile.signals?.redIdValue || null,
              },
              `P2#${p2VerifiedSeq}/${toVerify.length} ${profile.verdict} redId=${profile.signals?.redIdValue || 'none'}`
            );

            await clickBack(profile.backButton);
            await sleep(420);
            if (pendingMap.size > 0) {
              await waitForAxCondition(
                (nodes) => {
                  const backInfo = parseMacBlacklistRows(nodes, params);
                  return { ready: backInfo.isBlacklistPage && backInfo.rows.length > 0 };
                },
                params,
                job,
                2600,
                false
              );
            }
            continue;
          }

          // Not on current screen -> fast-forward seek toward the nearest remaining candidate!
          const curIdx = meta.earlierStart >= 0 ? meta.earlierStart : (resolvedRows[0]?.anchor?.globalIndex ?? 0);
          const curEndIdx = curIdx + resolvedRows.length;
          const remainingIndices = Array.from(pendingMap.values())
            .map((c) => c.anchor?.globalIndex ?? 0)
            .sort((a, b) => a - b);
          const belowIndices = remainingIndices.filter((idx) => idx >= curIdx);

          if (belowIndices.length === 0) {
            if (!p2TopRetryDone) {
              p2TopRetryDone = true;
              await scrollBackToTop(params, job, 45);
              p2SameScreen = 0;
              p2PrevSig = '';
              continue;
            }
            break;
          }

          const rawNameSig = (rawInfo.rows || []).map((r) => r.displayName).join('|');
          if (rawNameSig && rawNameSig === p2PrevSig && !rawInfo.isLoading) p2SameScreen++;
          else if (rawNameSig !== p2PrevSig) p2SameScreen = 0;
          p2PrevSig = rawNameSig;

          if (p2SameScreen >= 3) {
            if (!p2TopRetryDone) {
              p2TopRetryDone = true;
              pushLog(job, 'info', `[预检查·阶段2/2] 已到底部仍有 ${pendingMap.size} 个候选未核验，自动回顶补检一次...`);
              await scrollBackToTop(params, job, 45);
              p2SameScreen = 0;
              p2PrevSig = '';
              continue;
            }
            pushLog(
              job,
              'warn',
              `[预检查·阶段2/2] 剩余 ${pendingMap.size} 个候选未能重新定位（仍保留在清单中，解除前会自动复核）`
            );
            break;
          }

          const nextTargetIdx = belowIndices[0];
          const gap = nextTargetIdx - curEndIdx;
          if (p2SameScreen === 1 || (curIdx === 0 && rawInfo.rows.length <= 12 && gap > 10)) {
            await macClient.scroll(-68, 20);
            p2Scrolls++;
            job.stats.scrolls = scrollCount + p2Scrolls;
            await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 1200,
              maxWaitMs: 3200,
              spinnerExtraMs: 3000,
            });
          } else if (p2SameScreen >= 2) {
            await macClient.scroll(-68, 20);
            await sleep(240);
            await macClient.scroll(-68, 20);
            p2Scrolls++;
            job.stats.scrolls = scrollCount + p2Scrolls;
            await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 1600,
              maxWaitMs: 4000,
              spinnerExtraMs: 3000,
            });
          } else if (gap > 24) {
            await macClient.scroll(-68, 16);
            p2Scrolls++;
            job.stats.scrolls = scrollCount + p2Scrolls;
            await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 380,
              maxWaitMs: 1400,
              spinnerExtraMs: 3000,
            });
          } else if (gap > 12) {
            await macClient.scroll(-48, 12);
            p2Scrolls++;
            job.stats.scrolls = scrollCount + p2Scrolls;
            await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 520,
              maxWaitMs: 1600,
              spinnerExtraMs: 3000,
            });
          } else {
            await macClient.scroll(-28, 12);
            p2Scrolls++;
            job.stats.scrolls = scrollCount + p2Scrolls;
            await waitForScrollArrival(job, params, rawNameSig, {
              minSettleMs: 850,
              maxWaitMs: 2000,
              spinnerExtraMs: 3000,
            });
          }
        }

        // After the final candidate's Back click, Mac Xiaohongshu resets to Page 1 (10 rows only) with empty space below.
        // Pull up once so Page 2 loads cleanly and the user never sees a scary "only 10 rows left" frozen list!
        if (!isMockClock && !job.stopRequested && job.stats.listedTotal > 10) {
          try {
            const settle = await waitForAxCondition(
              (nodes) => {
                const info = parseMacBlacklistRows(nodes, params);
                return { ready: info.isBlacklistPage && info.rows.length > 0, info };
              },
              params,
              job,
              2500,
              false
            );
            const curInfo = settle.match?.info;
            if (curInfo && curInfo.isBlacklistPage && curInfo.rows.length > 0 && curInfo.rows.length <= 10) {
              const rawSig = curInfo.rows.map((r) => r.displayName).join('|');
              await macClient.scroll(-68, 20);
              await waitForScrollArrival(job, params, rawSig, {
                minSettleMs: 1200,
                maxWaitMs: 3200,
                spinnerExtraMs: 2500,
              });
              pushLog(job, 'info', '[收尾恢复] 已自动触发黑名单第 2 页加载，确保切回小红书可正常流畅滚动查看全部黑名单');
            }
          } catch {}
        }

        pushLog(
          job,
          'success',
          `[预检查·完成] 两阶段核验结束：全表去重 ${job.stats.listedTotal} 人 · 进详情双信号核验 ${job.stats.checked} 人 · 确认已注销 ${job.stats.deactivated} 人 · 待核对 ${job.stats.suspected} 人 · 实际解除拉黑 0 人（只读零删除）`
        );
        if (job.status === 'running') {
          job.status = job.stopRequested ? 'stopped' : 'completed';
          job.stopReason = job.stopRequested ? 'USER_STOPPED' : (phase1StopReason || 'END_OF_LIST');
        }
      }

      if (job.stopRequested && job.status === 'running') {
        job.status = 'stopped';
        job.stopReason = 'USER_STOPPED';
        pushLog(job, 'info', '任务已被用户手动停止');
      }
    } catch (err) {
      job.status = 'failed';
      job.stopReason = err.code || 'ERROR';
      job.error = err.message || String(err);
      pushLog(job, 'error', `执行异常：${job.error}`);
    } finally {
      job.currentTarget = null;
      job.finishedAt = new Date().toISOString();
      const summary = buildDebugSummary(job);
      recordTrace(job, { event: 'job_end', status: job.status, stopReason: job.stopReason, stats: job.stats, summary }, null);
      if (job.debugLogPath) {
        pushLog(job, 'info', `[DEBUG·日志落盘] 本轮结构化调试日志已保存至：${job.debugLogPath}`);
      }
    }
  }

  function createJobObject(params) {
    const rawMode = String(params.mode || 'precheck');
    const normalizedMode = rawMode === 'clean' || rawMode === 'delete_selected' ? rawMode : 'precheck';
    return {
      jobId: `mac_${Date.now().toString(36)}`,
      mode: normalizedMode,
      status: 'running',
      startedAt: new Date().toISOString(),
      _startedMs: Date.now(),
      _frameSeq: 0,
      _frameSamples: 0,
      _frameTotalMs: 0,
      _backend: 'ax+sck',
      debugLogPath: null,
      _debug: {
        rawRowsSeen: 0,
        streamLen: 0,
        overlapZeroGaps: 0,
        topResets: 0,
        spinnerHits: 0,
        paginationWaits: 0,
        maxPageLoadMs: 0,
        endBannerSeen: false,
        currentScrollDelta: -32,
        anomalies: [],
        tailTrace: [],
      },
      finishedAt: null,
      stopRequested: false,
      stopReason: null,
      error: null,
      currentTarget: null,
      limits: {
        maxInspect: Math.max(1, Math.min(1500, Number(params.maxInspect || 200))),
        batchRemoveLimit: Math.max(1, Math.min(50, Number(params.batchRemoveLimit || 5))),
      },
      stats: {
        listedTotal: 0,
        checked: 0,
        deactivated: 0,
        unblocked: 0,
        active: 0,
        suspected: 0,
        skippedCached: 0,
        scrolls: 0,
        errors: 0,
      },
      liveFrame: null,
      auditFrames: [],
      items: [],
      newActiveKeys: [],
      logs: [],
    };
  }

  function startJob(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      const err = new Error('已有正在运行的清理/预检查任务，请先停止当前任务');
      err.code = 'JOB_ALREADY_RUNNING';
      throw err;
    }
    const job = createJobObject(params);
    activeJob = job;
    setImmediate(() => { runJobLoop(job, params); });
    return snapshotJob(job);
  }

  async function runBatchSync(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      const err = new Error('已有正在运行的任务');
      err.code = 'JOB_ALREADY_RUNNING';
      throw err;
    }
    const job = createJobObject(params);
    activeJob = job;
    await runJobLoop(job, params);
    return snapshotJob(job);
  }

  function getJobStatus() {
    return snapshotJob(activeJob);
  }

  function stopJob() {
    if (activeJob && activeJob.status === 'running') {
      activeJob.stopRequested = true;
      pushLog(activeJob, 'warn', '已收到停止指令，等待当前步骤安全结束...');
    }
    return snapshotJob(activeJob);
  }

  return {
    inspectScreen,
    startJob,
    runBatchSync,
    getJobStatus,
    stopJob,
  };
}

module.exports = {
  createMacAppRunner,
};
