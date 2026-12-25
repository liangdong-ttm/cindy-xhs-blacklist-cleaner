'use strict';

const { createRollingBlacklistTracker } = require('./mac-app.cjs');
const {
  detectMirrorRisk,
  detectMirrorPaused,
  parseMirrorBlacklistRows,
  parseMirrorProfileDetail,
  parseMirrorConfirmDialog,
  detectXiaohongshuPage,
  parseMirrorChatPage,
  parseMirrorChatSettings,
} = require('./mirror.cjs');
const { sortReportItems } = require('./runner.cjs');

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max, rng = Math.random) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.round(lo + rng() * (hi - lo));
}

function buildSig(rows) {
  return rows.map((r) => `${r.rowKey}:${r.displayName}`).join('||');
}

function createMirrorRunner(mirrorClient, options = {}) {
  const sleep = options.sleep || defaultSleep;
  const rng = options.rng || Math.random;
  const now = options.now || (() => Date.now());

  let activeJob = null;
  let frameSeq = 1;

  function pushLog(job, level, message) {
    job.logs.push({ at: new Date(now()).toISOString(), level, message });
    if (job.logs.length > 260) job.logs.splice(0, job.logs.length - 260);
  }

  function recordCaptureTiming(job, cap) {
    if (!job || !cap) return;
    if (typeof cap.captureMs === 'number' || typeof cap.ocrMs === 'number') {
      const total = Number(cap.captureMs || 0) + Number(cap.ocrMs || 0);
      job._captureSamples = (job._captureSamples || 0) + 1;
      job._captureTotalMs = (job._captureTotalMs || 0) + total;
      job.metrics.avgFrameMs = Math.round(job._captureTotalMs / job._captureSamples);
      job.metrics.backend = cap.backend || job.metrics.backend || 'sck';
    }
    const elapsedSec = Math.max(1, (now() - job._startedMs) / 1000);
    job.metrics.elapsedSec = Math.round(elapsedSec);
    job.metrics.rowsPerMin = Math.round((job.stats.listedTotal / elapsedSec) * 60);
  }

  /**
   * Grab a lightweight annotated frame from the ALREADY-cached RAM CGImage (<5ms!),
   * falling back to capture({ includeShot: true }) for mocked clients in unit tests.
   */
  async function grabShot(opts = {}) {
    if (typeof mirrorClient.cropLast === 'function') {
      const res = await mirrorClient.cropLast({
        cropRel: opts.cropRel || null,
        markerRel: opts.markerRel || null,
        maxWidth: opts.maxWidth || 320,
        quality: opts.quality || 0.62,
      });
      if (res && res.ok && res.screenshotDataUrl) return res.screenshotDataUrl;
    }
    const cap = await mirrorClient.capture({
      ocr: false,
      includeShot: true,
      cropRel: opts.cropRel || null,
      markerRel: opts.markerRel || null,
      maxWidth: opts.maxWidth || 320,
      quality: opts.quality || 0.62,
    });
    return cap?.screenshotDataUrl || null;
  }

  function pushAuditFrame(job, frame, targetProofList = null) {
    if (!job || !frame || !frame.imageDataUrl) return;
    const entry = {
      id: `f_${frameSeq++}`,
      at: new Date(now()).toISOString(),
      stage: frame.stage || 'view',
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
    if (Array.isArray(targetProofList)) {
      targetProofList.push({
        id: entry.id,
        at: entry.at,
        stage: entry.stage,
        label: entry.label,
        tapRel: entry.tapRel,
        imageDataUrl: entry.imageDataUrl,
      });
    }
  }

  async function waitTransition(prevHash, timeoutMs = 1800) {
    if (typeof mirrorClient.waitChange === 'function' && prevHash) {
      await mirrorClient.waitChange(prevHash, { timeoutMs, pollMs: 60, minDiff: 0.05 });
    } else {
      await sleep(260);
    }
  }

  async function inspectScreen(params = {}) {
    const cap = await mirrorClient.capture({
      includeShot: Boolean(params.includeScreenshot),
      maxWidth: 420,
    });
    if (!cap.ok) {
      throw new Error(cap.message || cap.error || '截取 iPhone 镜像窗口失败');
    }
    const lines = cap.lines || [];
    const paused = detectMirrorPaused(lines);
    const risk = detectMirrorRisk(lines);
    const listInfo = paused.paused
      ? { isBlacklistPage: false, hasBlacklistHeader: false, isEmptyList: false, rows: [] }
      : parseMirrorBlacklistRows(lines, params);
    const chatSettings = parseMirrorChatSettings(lines);
    const chatPage = parseMirrorChatPage(lines);
    const profile = parseMirrorProfileDetail(lines, params);

    let detectedPage = 'unknown';
    if (paused.paused) detectedPage = 'mirror_paused';
    else if (risk.triggered) detectedPage = 'risk_control';
    else if (chatSettings.isChatSettingsPage) detectedPage = 'chat_settings';
    else if (chatPage.isChatPage) detectedPage = 'chat_page';
    else if (listInfo.isBlacklistPage) detectedPage = 'blacklist_list';
    else if (profile.pageType === 'profile_detail') detectedPage = 'profile_detail';

    return {
      driver: 'iphone_mirror',
      backend: cap.backend || 'sck',
      captureMs: cap.captureMs,
      ocrMs: cap.ocrMs,
      window: cap.window,
      screenSize: { width: cap.imageWidth, height: cap.imageHeight },
      detectedPage,
      paused,
      risk,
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
      screenshotDataUrl: cap.screenshotDataUrl || null,
      ocrLineCount: lines.length,
    };
  }

  async function waitForPage(predicateFn, params, job, maxWaitMs = 3000) {
    const stepMs = Math.max(100, Number(params.profilePollMs || 180));
    const started = now();
    let lastCap = null;
    let lastMatch = null;
    while (now() - started <= maxWaitMs) {
      if (job && job.stopRequested) return { stopped: true, cap: lastCap, match: lastMatch };
      const cap = await mirrorClient.capture({ maxWidth: 340 });
      if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
      recordCaptureTiming(job, cap);
      lastCap = cap;
      const paused = detectMirrorPaused(cap.lines || []);
      if (paused.paused) return { stopped: false, paused, cap };
      const risk = detectMirrorRisk(cap.lines || []);
      if (risk.triggered) return { stopped: false, risk, cap };
      const match = predicateFn(cap.lines || []);
      lastMatch = match;
      if (match && match.ready) return { stopped: false, cap, match };
      await sleep(stepMs);
    }
    return { stopped: false, cap: lastCap, match: lastMatch, timedOut: true };
  }

  /**
   * Self-healing Xiaohongshu page router:
   * Automatically detects current page (profile/chat/privacy/settings/sidebar/me/home/desktop)
   * and navigates safely back to「黑名单」, never blindly double-backing into Home.
   */
  async function navigateToBlacklist(params, job, maxSteps = 12) {
    const captureScreenshots = params.captureScreenshots !== false;
    let consecutiveBack = 0;

    for (let step = 0; step < maxSteps; step++) {
      if (job && job.stopRequested) return { ok: false, stopped: true };
      const cap = await mirrorClient.capture();
      if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
      recordCaptureTiming(job, cap);

      const route = detectXiaohongshuPage(cap.lines || [], params);
      if (route.page === 'mirror_paused') {
        if (route.paused?.resumeButton?.relTap && step === 0) {
          pushLog(job, 'warn', `[导航容错] 检测到镜像暂停，尝试自动点击「${route.paused.resumeButton.label}」唤醒...`);
          await mirrorClient.click(route.paused.resumeButton.relTap.x, route.paused.resumeButton.relTap.y);
          await sleep(2000);
          continue;
        }
        return { ok: false, paused: route.paused };
      }
      if (route.page === 'risk_control') {
        return { ok: false, risk: route.risk };
      }
      if (route.page === 'blacklist_list') {
        if (step > 0) {
          pushLog(job, 'info', `[导航容错] 已自动回到「黑名单」列表页（共 ${step} 步）`);
        }
        return { ok: true, listInfo: route.listInfo, cap };
      }

      if (route.action === 'click' && route.targetTap) {
        consecutiveBack = 0;
        pushLog(job, 'info', `[导航容错] 当前在 ${route.page} → ${route.label}`);
        if (captureScreenshots && job) {
          const shot = await grabShot({
            markerRel: [route.targetTap.x, route.targetTap.y],
            maxWidth: 320,
            quality: 0.62,
          });
          pushAuditFrame(job, {
            stage: 'nav_recover',
            label: `自动寻路：${route.label}`,
            tapRel: route.targetTap,
            imageDataUrl: shot,
          });
        }
        await mirrorClient.click(route.targetTap.x, route.targetTap.y);
        await waitTransition(cap.frameHash, 1600);
        await sleep(260);
        continue;
      }

      if (route.action === 'scroll_down') {
        consecutiveBack = 0;
        pushLog(job, 'info', `[导航容错] ${route.label}`);
        await mirrorClient.scroll(-28, 10);
        await waitTransition(cap.frameHash, 900);
        await sleep(220);
        continue;
      }

      // action === 'back'
      consecutiveBack++;
      if (consecutiveBack > 1) {
        pushLog(job, 'info', `[导航容错] ${route.label}（第 ${consecutiveBack} 次返回）`);
      }
      await mirrorClient.pressBack();
      await waitTransition(cap.frameHash, 1500);
      await sleep(300);
    }

    const finalCap = await mirrorClient.capture();
    const listInfo = parseMirrorBlacklistRows(finalCap.lines || [], params);
    if (listInfo.isBlacklistPage) return { ok: true, listInfo, cap: finalCap };
    return { ok: false, reason: 'FAILED_TO_RETURN_TO_BLACKLIST' };
  }

  async function returnToBlacklist(params, job, maxSteps = 10) {
    return navigateToBlacklist(params, job, maxSteps);
  }

  async function unblockViaImSwitch(profile, params, job, targetRow, proofShots) {
    if (!profile?.messageButton?.relTap) {
      return { ok: false, reason: 'MESSAGE_BUTTON_NOT_FOUND', message: '详情页未识别到「发私信」按钮' };
    }
    const captureScreenshots = params.captureScreenshots !== false;
    const msgTap = profile.messageButton.relTap;

    // Visual audit: Profile screen with red click crosshair on "发私信"
    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [msgTap.x, msgTap.y], maxWidth: 320 });
      pushAuditFrame(job, {
        stage: 'tap_message',
        label: `点击「发私信」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: msgTap,
        imageDataUrl: img,
      }, proofShots);
    }

    // Step 3: Tap "发私信"
    pushLog(job, 'info', '点击详情页「发私信」进入私信页');
    const preChatHash = (await mirrorClient.cropLast?.({ maxWidth: 64 }))?.frameHash || '';
    await mirrorClient.click(msgTap.x, msgTap.y);
    await waitTransition(preChatHash, 1600);

    const chatWait = await waitForPage(
      (lines) => {
        const res = parseMirrorChatPage(lines);
        return { ready: res.isChatPage, ...res };
      },
      params,
      job,
      3200
    );
    if (chatWait.stopped) return { ok: false, stopped: true };
    if (chatWait.paused) return { ok: false, paused: chatWait.paused };
    if (chatWait.risk) return { ok: false, risk: chatWait.risk };
    if (!chatWait.match?.ready) {
      return { ok: false, reason: 'CHAT_PAGE_NOT_OPENED', message: '未能进入私信聊天页' };
    }

    // Visual audit: Chat screen with red click crosshair on top-right "..."
    const moreTap = chatWait.match.topRightMoreRel;
    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [moreTap.x, moreTap.y], maxWidth: 320 });
      pushAuditFrame(job, {
        stage: 'tap_chat_more',
        label: `私信页点击右上角「...」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: moreTap,
        imageDataUrl: img,
      }, proofShots);
    }

    // Step 4: Tap top-right "..."
    pushLog(job, 'info', '点击私信页右上角「...」进入聊天设置');
    await mirrorClient.click(moreTap.x, moreTap.y);
    await waitTransition(chatWait.cap?.frameHash, 1600);

    const setWait = await waitForPage(
      (lines) => {
        const res = parseMirrorChatSettings(lines);
        return { ready: res.isChatSettingsPage, ...res };
      },
      params,
      job,
      3200
    );
    if (setWait.stopped) return { ok: false, stopped: true };
    if (setWait.paused) return { ok: false, paused: setWait.paused };
    if (setWait.risk) return { ok: false, risk: setWait.risk };
    if (!setWait.match?.ready) {
      return { ok: false, reason: 'CHAT_SETTINGS_NOT_OPENED', message: '未能进入聊天设置页' };
    }

    // Check switch pixel color directly from RAM lastImage (zero extra capture!)
    const switchTap = setWait.match.switchRelTap;
    let preSample = null;
    if (typeof mirrorClient.cropLast === 'function') {
      preSample = await mirrorClient.cropLast({
        sampleRel: setWait.match.switchSampleRel,
        markerRel: [switchTap.x, switchTap.y],
        maxWidth: 320,
      });
    } else {
      preSample = await mirrorClient.capture({
        sampleRel: setWait.match.switchSampleRel,
        includeShot: captureScreenshots,
        markerRel: [switchTap.x, switchTap.y],
        maxWidth: 320,
      });
    }

    if (captureScreenshots && preSample?.screenshotDataUrl) {
      pushAuditFrame(job, {
        stage: 'unblock_before',
        label: `关闭「加入黑名单」开关前 (${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: switchTap,
        imageDataUrl: preSample.screenshotDataUrl,
      }, proofShots);
    }

    const isRedOn = preSample?.colorSample?.isRedOn;
    if (preSample?.colorSample?.ok && isRedOn === false) {
      pushLog(job, 'info', '检测到「加入黑名单」开关已为灰色关闭状态，直接返回');
      const backRes = await returnToBlacklist(params, job, 6);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'im_switch_already_off' };
    }

    // Step 5: Tap "加入黑名单" switch to turn OFF
    pushLog(job, 'info', '关闭「加入黑名单」开关（红色 → 灰色）');
    await mirrorClient.click(switchTap.x, switchTap.y);
    await sleep(randomBetween(450, 700, rng));

    // Verify switch turned grey OR toast "已解除拉黑" appeared + capture AFTER proof screenshot!
    const postSample = await mirrorClient.capture({
      sampleRel: setWait.match.switchSampleRel,
      includeShot: captureScreenshots,
      maxWidth: 320,
    });
    recordCaptureTiming(job, postSample);
    const postSettings = parseMirrorChatSettings(postSample.lines || []);
    const verifiedOff =
      postSettings.unblockedToastVisible ||
      (postSample?.colorSample?.ok && postSample.colorSample.isRedOn === false);

    if (captureScreenshots && postSample?.screenshotDataUrl) {
      pushAuditFrame(job, {
        stage: 'unblock_after',
        label: `已解除拉黑留痕 (${verifiedOff ? '已核验关闭' : '待复核'}) · ${targetRow.displayName}`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        imageDataUrl: postSample.screenshotDataUrl,
      }, proofShots);
    }

    const backRes = await returnToBlacklist(params, job, 6);
    if (!backRes.ok) return backRes;

    return {
      ok: true,
      method: 'iphone_mirror_im_switch',
      verifiedOff: Boolean(verifiedOff),
    };
  }

  async function unblockViaDirectButton(profile, params, job, targetRow, proofShots) {
    if (!profile?.directUnblockButton?.relTap) {
      return { ok: false, reason: 'DIRECT_UNBLOCK_NOT_FOUND' };
    }
    const captureScreenshots = params.captureScreenshots !== false;
    const btnTap = profile.directUnblockButton.relTap;

    if (captureScreenshots) {
      const img = await grabShot({ markerRel: [btnTap.x, btnTap.y], maxWidth: 320, quality: 0.65 });
      pushAuditFrame(job, {
        stage: 'unblock_before',
        label: `点击主页「${profile.directUnblockButton.label}」(${targetRow.displayName})`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        tapRel: btnTap,
        imageDataUrl: img,
      }, proofShots);
    }

    pushLog(job, 'info', `点击主页「${profile.directUnblockButton.label}」按钮 (${targetRow.displayName})`);
    const preHash = (await mirrorClient.cropLast?.({ maxWidth: 64 }))?.frameHash || '';
    await mirrorClient.click(btnTap.x, btnTap.y);
    await waitTransition(preHash, 1400);
    await sleep(320);

    let postCap = await mirrorClient.capture({ includeShot: captureScreenshots, maxWidth: 320, quality: 0.65 });
    recordCaptureTiming(job, postCap);

    // Handle optional confirmation dialog ("取消" / "确定" / "解除拉黑")
    const dlg = parseMirrorConfirmDialog(postCap.lines || []);
    if (dlg.isDialog && dlg.confirmButton?.relTap) {
      const cTap = dlg.confirmButton.relTap;
      if (captureScreenshots) {
        const dlgImg = await grabShot({ markerRel: [cTap.x, cTap.y], maxWidth: 320, quality: 0.65 });
        pushAuditFrame(job, {
          stage: 'tap_confirm_dialog',
          label: `二次弹窗点击「${dlg.confirmButton.label}」(${targetRow.displayName})`,
          rowKey: targetRow.rowKey,
          displayName: targetRow.displayName,
          tapRel: cTap,
          imageDataUrl: dlgImg,
        }, proofShots);
      }
      pushLog(job, 'info', `二次确认弹窗点击「${dlg.confirmButton.label}」`);
      await mirrorClient.click(cTap.x, cTap.y);
      await waitTransition(postCap.frameHash, 1400);
      await sleep(360);
      postCap = await mirrorClient.capture({ includeShot: captureScreenshots, maxWidth: 320, quality: 0.65 });
      recordCaptureTiming(job, postCap);
    }

    const postProfile = parseMirrorProfileDetail(postCap.lines || [], params);
    const toastUnblocked = (postCap.lines || []).some((l) => /已解除拉黑|已移出黑名单|已取消拉黑/.test(String(l.text || '')));
    const verifiedOff = Boolean(toastUnblocked || (postProfile.pageType === 'profile_detail' && !postProfile.directUnblockButton && !postProfile.isStillBlocked));

    if (captureScreenshots && postCap?.screenshotDataUrl) {
      pushAuditFrame(job, {
        stage: 'unblock_after',
        label: `已解除拉黑留痕 (${verifiedOff ? '已核验解除' : '已点击待复核'}) · ${targetRow.displayName}`,
        rowKey: targetRow.rowKey,
        displayName: targetRow.displayName,
        imageDataUrl: postCap.screenshotDataUrl,
      }, proofShots);
    }

    const backRes = await returnToBlacklist(params, job, 6);
    if (!backRes.ok) return backRes;

    return {
      ok: true,
      method: 'iphone_mirror_direct_button',
      verifiedOff,
    };
  }

  async function unblockTargetUser(profile, params, job, targetRow, proofShots) {
    if (profile?.directUnblockButton?.relTap) {
      return unblockViaDirectButton(profile, params, job, targetRow, proofShots);
    }
    return unblockViaImSwitch(profile, params, job, targetRow, proofShots);
  }

  async function runJobLoop(job, params) {
    const rawMode = String(params.mode || 'precheck');
    const mode = rawMode === 'clean' || rawMode === 'delete_selected' ? rawMode : 'precheck';
    const scanScope = params.scanScope || 'fast_named';
    const captureScreenshots = params.captureScreenshots !== false;
    const maxInspect = Math.max(1, Math.min(1500, Number(params.maxInspect || 200)));
    const batchRemoveLimit = Math.max(1, Math.min(50, Number(params.batchRemoveLimit || 5)));
    const maxScrolls = Math.max(1, Math.min(500, Number(params.maxScrolls || 360)));
    const targetTimeoutMs = Math.max(5000, Math.min(120000, Number(params.targetTimeoutMs || 25000)));
    const minDelayMs = Math.max(500, Number(params.minDelayMs || 1500));
    const maxDelayMs = Math.max(minDelayMs, Number(params.maxDelayMs || 3000));
    const skipCachedActive = params.skipCachedActive !== false;
    const allowUnblockActive = Boolean(params.allowUnblockActive);

    const remainingKeys = new Set(Array.isArray(params.selectedRowKeys) ? params.selectedRowKeys : []);
    const selectedItemMap = new Map(
      (Array.isArray(params.selectedItems) ? params.selectedItems : [])
        .filter((it) => it && it.rowKey)
        .map((it) => [it.rowKey, it])
    );
    const removedAnchorGroups = new Set();
    const seenActiveKeys = new Set(Array.isArray(params.cachedActiveKeys) ? params.cachedActiveKeys : []);
    const visitedInRun = new Set();
    const uniqueListedKeys = new Set();
    const tracker = createRollingBlacklistTracker();
    const initialSelectedCount = remainingKeys.size;
    let didRewindToTop = false;

    let scrollCount = 0;
    let consecutiveSameScreen = 0;
    let prevScrollSig = '';
    let loggedFastForwardOnCurrentReset = false;
    let lastLoggedPageSig = '';
    let orderCounter = 0;

    pushLog(
      job,
      'info',
      mode === 'delete_selected'
        ? `[iPhone 镜像 · 高速留痕] 开始解除勾选的 ${initialSelectedCount} 个账号拉黑（请勿移动鼠标）`
        : mode === 'clean'
        ? `[iPhone 镜像 · 高速留痕] 开始边查边清（范围：${scanScope === 'fast_named' ? '极速精准' : '全量核验'}，单批上限 ${batchRemoveLimit} 人）`
        : `[iPhone 镜像 · 高速留痕] 开始只读扫描生成报告（范围：${scanScope === 'fast_named' ? '极速精准' : '全量核验'}，实时同步画面到控制台）`
    );

    try {
      await mirrorClient.focus();
      await sleep(160);

      while (!job.stopRequested) {
        if (job.stats.checked >= maxInspect) {
          job.status = 'completed';
          job.stopReason = 'MAX_INSPECT_REACHED';
          pushLog(job, 'info', `已达本轮核验上限（${maxInspect} 人），暂停并保留报告`);
          break;
        }
        if ((mode === 'clean' || mode === 'delete_selected') && job.stats.unblocked >= batchRemoveLimit) {
          job.status = 'completed';
          job.stopReason = 'BATCH_REMOVE_LIMIT_REACHED';
          pushLog(job, 'info', `已达单批移除上限（${batchRemoveLimit} 人），自动暂停防风控`);
          break;
        }
        if (mode === 'delete_selected' && initialSelectedCount > 0 && remainingKeys.size === 0) {
          job.status = 'completed';
          job.stopReason = 'ALL_SELECTED_DELETED';
          pushLog(job, 'success', `勾选的 ${job.stats.unblocked} 个账号已全部解除拉黑`);
          break;
        }

        const cap = await mirrorClient.capture();
        if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
        recordCaptureTiming(job, cap);

        const paused = detectMirrorPaused(cap.lines || []);
        if (paused.paused) {
          // If Apple's "连接暂停" overlay shows a "继续" button, try auto-waking once before stopping!
          if (paused.resumeButton?.relTap && !job._retriedResumeOnThisStep) {
            job._retriedResumeOnThisStep = true;
            pushLog(job, 'warn', `检测到 iPhone 镜像处于「${paused.matchedText}」，尝试自动点击「${paused.resumeButton.label}」唤醒连接...`);
            await mirrorClient.click(paused.resumeButton.relTap.x, paused.resumeButton.relTap.y);
            await sleep(2200);
            continue;
          }
          job.status = 'stopped';
          job.stopReason = paused.reason === 'SCREEN_BLANK_OR_ASLEEP' ? 'MIRROR_ASLEEP' : 'MIRROR_PAUSED';
          pushLog(
            job,
            'error',
            paused.reason === 'SCREEN_BLANK_OR_ASLEEP'
              ? '检测到 iPhone 镜像已息屏或黑屏（无文字画面），请点亮/解锁 iPhone 镜像并停留在小红书「黑名单」页后再继续'
              : `检测到 iPhone 镜像处于「${paused.matchedText}」状态且未能自动唤醒，请在镜像窗口手动点击「继续」/解锁后再运行`
          );
          break;
        }
        job._retriedResumeOnThisStep = false;
        const risk = detectMirrorRisk(cap.lines || []);
        if (risk.triggered) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `检测到风控提示「${risk.matchedText}」，已立即停机`);
          break;
        }

        let listInfo = parseMirrorBlacklistRows(cap.lines || [], params);
        if (!listInfo.isBlacklistPage) {
          pushLog(job, 'warn', '当前不在「黑名单」列表页，启动自动导航寻路（我 → 菜单 → 设置 → 隐私设置 → 黑名单）...');
          const navRes = await navigateToBlacklist(params, job, 12);
          if (navRes.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
          if (navRes.paused) { job.status = 'stopped'; job.stopReason = 'MIRROR_PAUSED'; break; }
          if (navRes.risk) { job.status = 'stopped'; job.stopReason = 'RISK_CONTROL_DETECTED'; break; }
          if (!navRes.ok) {
            job.status = 'stopped';
            job.stopReason = 'NOT_ON_BLACKLIST_PAGE';
            pushLog(job, 'error', '自动寻路未能回到「黑名单」列表页，请手动打开小红书 设置 → 隐私设置 → 黑名单');
            break;
          }
          continue;
        }
        if (listInfo.isEmptyList || listInfo.rows.length === 0) {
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

        listInfo = { ...listInfo, rows: tracker.resolveScreen(listInfo.rows) };
        const isFastForwardingResync = tracker.wasResynced();
        if (isFastForwardingResync && !loggedFastForwardOnCurrentReset && visitedInRun.size >= 4) {
          loggedFastForwardOnCurrentReset = true;
          pushLog(
            job,
            'info',
            `检测到返回黑名单后列表刷新回顶部，自动跳过已浏览的 ${uniqueListedKeys.size} 人并快速滚回上次进度继续...`
          );
        }

        const curPageSig = buildSig(listInfo.rows);
        if (captureScreenshots && curPageSig !== lastLoggedPageSig && !isFastForwardingResync) {
          lastLoggedPageSig = curPageSig;
          const pageShot = await grabShot({ maxWidth: 300, quality: 0.56 });
          pushAuditFrame(job, {
            stage: 'blacklist_view',
            label: `黑名单第 ${scrollCount + 1} 屏（识别 ${listInfo.rows.length} 行）`,
            imageDataUrl: pageShot,
          });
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
          if (sig && sig === prevScrollSig) consecutiveSameScreen++;
          else consecutiveSameScreen = 0;
          prevScrollSig = sig;

          if (consecutiveSameScreen >= 2 || scrollCount >= maxScrolls) {
            if (mode === 'delete_selected' && remainingKeys.size > 0 && !didRewindToTop && scrollCount < maxScrolls) {
              didRewindToTop = true;
              pushLog(job, 'info', `当前位置向下未定位到剩余 ${remainingKeys.size} 个目标，自动滚回黑名单顶部从头检索...`);
              for (let u = 0; u < 30; u++) {
                await mirrorClient.scroll(80, 14);
                await sleep(220);
              }
              visitedInRun.clear();
              tracker.reset();
              consecutiveSameScreen = 0;
              prevScrollSig = '';
              lastLoggedPageSig = '';
              loggedFastForwardOnCurrentReset = false;
              continue;
            }
            if (mode === 'delete_selected' && remainingKeys.size > 0) {
              job.status = job.stats.unblocked > 0 ? 'completed' : 'stopped';
              job.stopReason = 'SELECTED_TARGET_NOT_FOUND';
              pushLog(job, 'warn', `已浏览 ${job.stats.listedTotal} 行，未能定位到剩余 ${remainingKeys.size} 个已勾选目标，建议重新运行一次预检查刷新清单`);
              break;
            }
            job.status = 'completed';
            job.stopReason = scrollCount >= maxScrolls ? 'MAX_SCROLLS_REACHED' : 'END_OF_LIST';
            pushLog(job, 'info', `已滚动至黑名单底部，处理完成（共去重浏览 ${job.stats.listedTotal} 条）`);
            break;
          }

          const scrollDelta = isFastForwardingResync ? -54 : -34;
          await mirrorClient.scroll(scrollDelta, 13);
          scrollCount++;
          job.stats.scrolls = scrollCount;
          await waitTransition(cap.frameHash, isFastForwardingResync ? 450 : 750);
          continue;
        }

        loggedFastForwardOnCurrentReset = false;
        consecutiveSameScreen = 0;
        prevScrollSig = '';
        visitedInRun.add(nextRow.rowKey);
        uniqueListedKeys.add(nextRow.rowKey);
        job.stats.listedTotal = uniqueListedKeys.size;
        job.currentTarget = { rowKey: nextRow.rowKey, displayName: nextRow.displayName };

        const proofShots = [];
        let listRowShot = null;
        if (captureScreenshots) {
          // Zero-overhead RAM crops (<5ms each!) from the already-captured frame
          listRowShot = await grabShot({ cropRel: nextRow.cropRel, maxWidth: 340, quality: 0.65 });
          const tapFullShot = await grabShot({
            markerRel: [nextRow.relTap.x, nextRow.relTap.y],
            maxWidth: 320,
            quality: 0.62,
          });
          pushAuditFrame(job, {
            stage: 'tap_row',
            label: `点击黑名单行「${nextRow.displayName}」查看详情`,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            tapRel: nextRow.relTap,
            imageDataUrl: tapFullShot,
          }, proofShots);
        }

        // Tap row to enter profile detail (with 1-time safe retry if focus dropped the click)
        await mirrorClient.click(nextRow.relTap.x, nextRow.relTap.y);
        await waitTransition(cap.frameHash, 1300);

        let loaded = await waitForPage(
          (lines) => {
            const prof = parseMirrorProfileDetail(lines, params);
            return { ready: prof.pageType === 'profile_detail', profile: prof };
          },
          params,
          job,
          1200
        );

        if (!loaded.stopped && !loaded.paused && !loaded.risk && loaded.match?.profile?.verdict === 'STILL_ON_LIST') {
          // Focus transition or hover bar occasionally eats a top-row click; retry once in row center
          await mirrorClient.click(0.45, nextRow.relTap.y);
          await waitTransition(loaded.cap?.frameHash || cap.frameHash, 1300);
          loaded = await waitForPage(
            (lines) => {
              const prof = parseMirrorProfileDetail(lines, params);
              return { ready: prof.pageType === 'profile_detail', profile: prof };
            },
            params,
            job,
            Number(params.profileTimeoutMs || 2600)
          );
        }

        if (loaded.stopped) { job.status = 'stopped'; job.stopReason = 'USER_STOPPED'; break; }
        if (loaded.paused) {
          job.status = 'stopped';
          job.stopReason = 'MIRROR_PAUSED';
          pushLog(job, 'warn', 'iPhone 镜像在加载详情页时暂停连接，已安全停机');
          break;
        }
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
            rowKey: matchedTargetKey || nextRow.rowKey,
            displayName: nextRow.displayName,
            anchor: nextRow.anchor,
            locationHint: nextRow.locationHint,
            verdict: 'LOAD_TIMEOUT',
            reason: 'LOAD_TIMEOUT',
            listScreenshot: listRowShot,
            proofShots,
            actionTaken: 'skipped',
          });
          await returnToBlacklist(params, job, 4);
          continue;
        }

        job.stats.checked++;

        // Always capture profile header + full audit frame from RAM (<5ms!) for every checked profile
        let profileShot = null;
        if (captureScreenshots) {
          profileShot = await grabShot({
            cropRel: profile.headerCropRel,
            maxWidth: 400,
            quality: 0.66,
          });
          const fullProfShot = await grabShot({ maxWidth: 320, quality: 0.62 });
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

          if (mode === 'clean' || mode === 'delete_selected') {
            let stallTimer = null;
            const res = await Promise.race([
              unblockTargetUser(profile, params, job, nextRow, proofShots).finally(() => {
                if (stallTimer) clearTimeout(stallTimer);
              }),
              new Promise((resolve) => {
                stallTimer = setTimeout(() => {
                  resolve({
                    ok: false,
                    stalled: true,
                    reason: 'TARGET_STALLED_OR_CAPTCHA',
                    message: `单条解除操作超过 ${Math.round(targetTimeoutMs / 1000)} 秒无进展（疑似遇到图形滑块验证码或页面卡死），已紧急停机保护`,
                  });
                }, targetTimeoutMs);
              }),
            ]);
            if (res.stalled) {
              record.actionTaken = 'unblock_failed';
              record.error = res.message || '操作超时卡死';
              job.stats.errors++;
              job.items.push(record);
              job.status = 'stopped';
              job.stopReason = 'TARGET_STALLED_OR_CAPTCHA';
              pushLog(job, 'error', `${record.error}（请检查小红书界面是否弹出验证码后再继续）`);
              break;
            }
            if (!res.ok) {
              if (res.paused) {
                job.status = 'stopped';
                job.stopReason = 'MIRROR_PAUSED';
                break;
              }
              if (res.risk) {
                job.status = 'stopped';
                job.stopReason = 'RISK_CONTROL_DETECTED';
                break;
              }
              record.actionTaken = 'unblock_failed';
              record.error = res.message || res.reason;
              job.stats.errors++;
              job.items.push(record);
              pushLog(job, 'warn', `解除拉黑失败「${nextRow.displayName}」：${record.error}`);
              await returnToBlacklist(params, job, 6);
              continue;
            }
            record.actionTaken = 'unblocked';
            record.unblockMethod = res.method;
            record.verifiedOff = res.verifiedOff;
            job.stats.unblocked++;
            if (matchedTargetKey) remainingKeys.delete(matchedTargetKey);
            if (nextRow.anchor?.prevName) {
              removedAnchorGroups.add(`${nextRow.anchor.prevName}|${nextRow.displayName}`);
            }
            job.items.push(record);
            pushLog(job, 'success', `已解除拉黑并留痕「${nextRow.displayName}」（已保存 ${proofShots.length} 张全过程截图）`);
            await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          } else {
            job.items.push(record);
            pushLog(job, 'success', `[预检查] 确认已注销（双信号）：「${nextRow.displayName}」${nextRow.locationHint ? `（${nextRow.locationHint}）` : ''}`);
            await returnToBlacklist(params, job, 4);
            await sleep(randomBetween(180, 320, rng));
          }
          continue;
        }

        if (profile.verdict === 'SUSPECTED_REVIEW') {
          job.stats.suspected++;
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
          pushLog(job, 'warn', `单信号待核对（已保留未删）：「${nextRow.displayName}」(${profile.reason})`);
          await returnToBlacklist(params, job, 4);
          await sleep(randomBetween(180, 320, rng));
          continue;
        }

        job.stats.active++;
        const activeRecord = {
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
        };
        if (allowUnblockActive && (mode === 'clean' || mode === 'delete_selected')) {
          const res = await unblockTargetUser(profile, params, job, nextRow, proofShots);
          if (!res.ok) {
            if (res.paused) { job.status = 'stopped'; job.stopReason = 'MIRROR_PAUSED'; break; }
            if (res.risk) { job.status = 'stopped'; job.stopReason = 'RISK_CONTROL_DETECTED'; break; }
            activeRecord.actionTaken = 'unblock_failed';
            activeRecord.error = res.message || res.reason;
            job.stats.errors++;
            job.items.push(activeRecord);
            pushLog(job, 'warn', `解除拉黑失败「${nextRow.displayName}」：${activeRecord.error}`);
            await returnToBlacklist(params, job, 6);
            continue;
          }
          activeRecord.actionTaken = 'unblocked';
          activeRecord.unblockMethod = res.method;
          activeRecord.verifiedOff = res.verifiedOff;
          job.stats.unblocked++;
          if (matchedTargetKey) remainingKeys.delete(matchedTargetKey);
          if (nextRow.anchor?.prevName) {
            removedAnchorGroups.add(`${nextRow.anchor.prevName}|${nextRow.displayName}`);
          }
          job.items.push(activeRecord);
          pushLog(job, 'success', `已解除拉黑并留痕「${nextRow.displayName}」（方法：${res.method}，已保存 ${proofShots.length} 张全过程截图）`);
          await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          continue;
        }
        seenActiveKeys.add(nextRow.rowKey);
        job.newActiveKeys.push(nextRow.rowKey);
        job.items.push(activeRecord);
        await returnToBlacklist(params, job, 4);
        await sleep(randomBetween(160, 280, rng));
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
      pushLog(job, 'error', `运行异常：${job.error}`);
    } finally {
      job.items = sortReportItems(job.items);
      job.currentTarget = null;
      job.finishedAt = new Date(now()).toISOString();
    }
  }

  function createJobObject(params) {
    return {
      jobId: `mjob_${now()}_${Math.floor(rng() * 1e5)}`,
      driver: 'iphone_mirror',
      mode: params.mode || 'scan',
      scanScope: params.scanScope || 'fast_named',
      status: 'running',
      stopRequested: false,
      stopReason: null,
      error: null,
      startedAt: new Date(now()).toISOString(),
      _startedMs: now(),
      finishedAt: null,
      currentTarget: null,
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
      metrics: {
        backend: 'sck',
        avgFrameMs: 0,
        rowsPerMin: 0,
        elapsedSec: 0,
      },
      liveFrame: null,
      auditFrames: [],
      items: [],
      newActiveKeys: [],
      logs: [],
    };
  }

  function snapshotJob(job) {
    if (!job) return { status: 'idle', jobId: null };
    return {
      jobId: job.jobId,
      driver: job.driver,
      mode: job.mode,
      scanScope: job.scanScope,
      status: job.status,
      stopReason: job.stopReason,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      currentTarget: job.currentTarget,
      stats: { ...job.stats },
      metrics: { ...job.metrics },
      liveFrame: job.liveFrame,
      auditFrames: job.auditFrames.slice(-60),
      items: sortReportItems(job.items),
      newActiveKeys: job.newActiveKeys.slice(),
      logs: job.logs.slice(-120),
    };
  }

  function startJob(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      throw new Error('已有正在运行的扫描/清理任务，请先停止当前任务');
    }
    activeJob = createJobObject(params);
    runJobLoop(activeJob, params);
    return snapshotJob(activeJob);
  }

  async function runBatchSync(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      throw new Error('已有正在运行的任务');
    }
    activeJob = createJobObject(params);
    await runJobLoop(activeJob, params);
    return snapshotJob(activeJob);
  }

  function getJobStatus() {
    return snapshotJob(activeJob);
  }

  function stopJob() {
    if (activeJob && activeJob.status === 'running') {
      activeJob.stopRequested = true;
      pushLog(activeJob, 'warn', '已收到停止指令，将在当前步骤安全收尾...');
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
  createMirrorRunner,
};
