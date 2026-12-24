'use strict';

const {
  detectMirrorRisk,
  detectMirrorPaused,
  parseMirrorBlacklistRows,
  parseMirrorProfileDetail,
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

  function pushLog(job, level, message) {
    job.logs.push({ at: new Date(now()).toISOString(), level, message });
    if (job.logs.length > 250) job.logs.splice(0, job.logs.length - 250);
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

  async function waitForPage(predicateFn, params, job, maxWaitMs = 3400) {
    const stepMs = Math.max(180, Number(params.profilePollMs || 380));
    const started = now();
    let lastCap = null;
    let lastMatch = null;
    while (now() - started <= maxWaitMs) {
      if (job && job.stopRequested) return { stopped: true, cap: lastCap, match: lastMatch };
      const cap = await mirrorClient.capture();
      if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
      lastCap = cap;
      const risk = detectMirrorRisk(cap.lines || []);
      if (risk.triggered) return { stopped: false, risk, cap };
      const match = predicateFn(cap.lines || []);
      lastMatch = match;
      if (match && match.ready) return { stopped: false, cap, match };
      await sleep(stepMs);
    }
    return { stopped: false, cap: lastCap, match: lastMatch, timedOut: true };
  }

  async function returnToBlacklist(params, job, maxPresses = 6) {
    for (let i = 0; i < maxPresses; i++) {
      if (job && job.stopRequested) return { ok: false, stopped: true };
      const cap = await mirrorClient.capture();
      if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
      const risk = detectMirrorRisk(cap.lines || []);
      if (risk.triggered) return { ok: false, risk };
      const listInfo = parseMirrorBlacklistRows(cap.lines || [], params);
      if (listInfo.isBlacklistPage) return { ok: true, listInfo };
      await mirrorClient.pressBack();
      await sleep(randomBetween(420, 680, rng));
    }
    const finalCap = await mirrorClient.capture();
    const listInfo = parseMirrorBlacklistRows(finalCap.lines || [], params);
    if (listInfo.isBlacklistPage) return { ok: true, listInfo };
    return { ok: false, reason: 'FAILED_TO_RETURN_TO_BLACKLIST' };
  }

  async function unblockViaImSwitch(profile, params, job) {
    if (!profile?.messageButton?.relTap) {
      return { ok: false, reason: 'MESSAGE_BUTTON_NOT_FOUND', message: '详情页未识别到「发私信」按钮' };
    }

    // Step 3: Tap "发私信"
    pushLog(job, 'info', '点击详情页「发私信」进入私信页');
    await mirrorClient.click(profile.messageButton.relTap.x, profile.messageButton.relTap.y);

    const chatWait = await waitForPage(
      (lines) => {
        const res = parseMirrorChatPage(lines);
        return { ready: res.isChatPage, ...res };
      },
      params,
      job,
      3600
    );
    if (chatWait.stopped) return { ok: false, stopped: true };
    if (chatWait.risk) return { ok: false, risk: chatWait.risk };
    if (!chatWait.match?.ready) {
      return { ok: false, reason: 'CHAT_PAGE_NOT_OPENED', message: '未能进入私信聊天页' };
    }

    // Step 4: Tap top-right "..."
    pushLog(job, 'info', '点击私信页右上角「...」进入聊天设置');
    await mirrorClient.click(chatWait.match.topRightMoreRel.x, chatWait.match.topRightMoreRel.y);

    const setWait = await waitForPage(
      (lines) => {
        const res = parseMirrorChatSettings(lines);
        return { ready: res.isChatSettingsPage, ...res };
      },
      params,
      job,
      3600
    );
    if (setWait.stopped) return { ok: false, stopped: true };
    if (setWait.risk) return { ok: false, risk: setWait.risk };
    if (!setWait.match?.ready) {
      return { ok: false, reason: 'CHAT_SETTINGS_NOT_OPENED', message: '未能进入聊天设置页' };
    }

    // Check switch pixel color (red = ON, grey = OFF) before tapping!
    const preSample = await mirrorClient.capture({ sampleRel: setWait.match.switchSampleRel });
    const isRedOn = preSample?.colorSample?.isRedOn;
    if (preSample?.colorSample?.ok && isRedOn === false) {
      pushLog(job, 'info', '检测到「加入黑名单」开关已为灰色关闭状态，直接返回');
      const backRes = await returnToBlacklist(params, job, 6);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'im_switch_already_off' };
    }

    // Step 5: Tap "加入黑名单" switch to turn OFF
    pushLog(job, 'info', '关闭「加入黑名单」开关（红色 → 灰色）');
    await mirrorClient.click(setWait.match.switchRelTap.x, setWait.match.switchRelTap.y);
    await sleep(randomBetween(600, 900, rng));

    // Verify switch turned grey OR toast "已解除拉黑" appeared
    const postSample = await mirrorClient.capture({ sampleRel: setWait.match.switchSampleRel });
    const postSettings = parseMirrorChatSettings(postSample.lines || []);
    const verifiedOff =
      postSettings.unblockedToastVisible ||
      (postSample?.colorSample?.ok && postSample.colorSample.isRedOn === false);

    const backRes = await returnToBlacklist(params, job, 6);
    if (!backRes.ok) return backRes;

    return {
      ok: true,
      method: 'iphone_mirror_im_switch',
      verifiedOff: Boolean(verifiedOff),
    };
  }

  async function runJobLoop(job, params) {
    const mode = params.mode || 'scan';
    const scanScope = params.scanScope || 'fast_named';
    const captureScreenshots = params.captureScreenshots !== false;
    const maxInspect = Math.max(1, Math.min(1500, Number(params.maxInspect || 100)));
    const batchRemoveLimit = Math.max(1, Math.min(200, Number(params.batchRemoveLimit || 20)));
    const maxScrolls = Math.max(1, Math.min(400, Number(params.maxScrolls || 220)));
    const minDelayMs = Math.max(500, Number(params.minDelayMs || 1500));
    const maxDelayMs = Math.max(minDelayMs, Number(params.maxDelayMs || 3000));
    const skipCachedActive = params.skipCachedActive !== false;

    const selectedKeys = new Set(Array.isArray(params.selectedRowKeys) ? params.selectedRowKeys : []);
    const selectedNames = new Set(Array.isArray(params.selectedDisplayNames) ? params.selectedDisplayNames : []);
    const seenActiveKeys = new Set(Array.isArray(params.cachedActiveKeys) ? params.cachedActiveKeys : []);
    const visitedInRun = new Set();

    let scrollCount = 0;
    let consecutiveNoProgress = 0;
    let lastSig = '';
    let orderCounter = 0;

    pushLog(
      job,
      'info',
      mode === 'delete_selected'
        ? `[iPhone 镜像] 开始解除勾选的 ${selectedKeys.size} 个已注销账号拉黑（请勿移动鼠标）`
        : `[iPhone 镜像] 开始只读扫描生成报告（范围：${scanScope === 'fast_named' ? '极速精准' : '全量核验'}，请保持 iPhone 镜像在前台）`
    );

    try {
      // Focus iPhone Mirroring window once at start so scroll & clicks land cleanly
      await mirrorClient.focus();
      await sleep(250);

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
        if (mode === 'delete_selected' && selectedKeys.size > 0 && job.stats.unblocked >= selectedKeys.size) {
          job.status = 'completed';
          job.stopReason = 'ALL_SELECTED_DELETED';
          pushLog(job, 'success', `勾选的 ${job.stats.unblocked} 个账号已全部解除拉黑`);
          break;
        }

        const cap = await mirrorClient.capture();
        if (!cap.ok) throw new Error(cap.message || cap.error || '截屏失败');
        const paused = detectMirrorPaused(cap.lines || []);
        if (paused.paused) {
          job.status = 'stopped';
          job.stopReason = 'MIRROR_PAUSED';
          pushLog(job, 'warn', `检测到 iPhone 镜像处于「${paused.matchedText}」状态，请在镜像窗口点击「继续」恢复连接后再运行`);
          break;
        }
        const risk = detectMirrorRisk(cap.lines || []);
        if (risk.triggered) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `检测到风控提示「${risk.matchedText}」，已立即停机`);
          break;
        }

        const listInfo = parseMirrorBlacklistRows(cap.lines || [], params);
        if (!listInfo.isBlacklistPage) {
          job.status = 'stopped';
          job.stopReason = 'NOT_ON_BLACKLIST_PAGE';
          pushLog(job, 'warn', 'iPhone 镜像当前不在「黑名单」列表页，请先进入小红书 设置 → 隐私设置 → 黑名单');
          break;
        }
        if (listInfo.isEmptyList || listInfo.rows.length === 0) {
          job.status = 'completed';
          job.stopReason = 'EMPTY_OR_END_OF_LIST';
          pushLog(job, 'info', '黑名单为空或已扫描到底部');
          break;
        }

        let nextRow = null;
        for (const row of listInfo.rows) {
          if (visitedInRun.has(row.rowKey)) continue;

          if (mode === 'delete_selected') {
            const matched =
              selectedKeys.has(row.rowKey) ||
              (row.listLooksDeactivated && selectedNames.has(row.displayName));
            if (!matched) {
              visitedInRun.add(row.rowKey);
              continue;
            }
            nextRow = row;
            break;
          }

          if (scanScope === 'fast_named' && !row.listLooksDeactivated) {
            visitedInRun.add(row.rowKey);
            job.stats.listedTotal++;
            job.stats.active++;
            job.items.push({
              orderIndex: orderCounter++,
              rowKey: row.rowKey,
              displayName: row.displayName,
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
            job.stats.skippedCached++;
            continue;
          }
          nextRow = row;
          break;
        }

        if (!nextRow) {
          const sig = buildSig(listInfo.rows);
          if (sig && sig === lastSig) consecutiveNoProgress++;
          else consecutiveNoProgress = 0;
          lastSig = sig;

          if (consecutiveNoProgress >= 2 || scrollCount >= maxScrolls) {
            job.status = 'completed';
            job.stopReason = scrollCount >= maxScrolls ? 'MAX_SCROLLS_REACHED' : 'END_OF_LIST';
            pushLog(job, 'info', '已滚动至黑名单底部，处理完成');
            break;
          }

          await mirrorClient.scroll(-30, 14);
          scrollCount++;
          job.stats.scrolls = scrollCount;
          await sleep(randomBetween(550, 820, rng));
          continue;
        }

        visitedInRun.add(nextRow.rowKey);
        job.stats.listedTotal++;
        job.currentTarget = { rowKey: nextRow.rowKey, displayName: nextRow.displayName };

        let listRowShot = null;
        if (captureScreenshots) {
          const rowCap = await mirrorClient.capture({ includeShot: true, cropRel: nextRow.cropRel, maxWidth: 420 });
          listRowShot = rowCap.screenshotDataUrl || null;
        }

        // Tap row to enter profile detail
        await mirrorClient.click(nextRow.relTap.x, nextRow.relTap.y);

        const loaded = await waitForPage(
          (lines) => {
            const prof = parseMirrorProfileDetail(lines, params);
            return { ready: prof.pageType === 'profile_detail', profile: prof };
          },
          params,
          job,
          Number(params.profileTimeoutMs || 3400)
        );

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
            actionTaken: 'skipped',
          });
          await returnToBlacklist(params, job, 4);
          continue;
        }

        job.stats.checked++;

        let profileShot = null;
        if (captureScreenshots && (profile.verdict !== 'ACTIVE' || params.screenshotAllProfiles)) {
          const pCap = await mirrorClient.capture({
            includeShot: true,
            cropRel: profile.headerCropRel,
            maxWidth: 460,
          });
          profileShot = pCap.screenshotDataUrl || null;
        }

        if (profile.verdict === 'CONFIRMED_DEACTIVATED') {
          job.stats.deactivated++;
          const record = {
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            listLooksDeactivated: nextRow.listLooksDeactivated,
            verdict: 'CONFIRMED_DEACTIVATED',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            actionTaken: 'pending_review',
          };

          if (mode === 'clean' || mode === 'delete_selected') {
            const res = await unblockViaImSwitch(profile, params, job);
            if (!res.ok) {
              if (res.risk) {
                job.status = 'stopped';
                job.stopReason = 'RISK_CONTROL_DETECTED';
                break;
              }
              record.actionTaken = 'unblock_failed';
              record.error = res.message || res.reason;
              job.stats.errors++;
              job.items.push(record);
              await returnToBlacklist(params, job, 6);
              continue;
            }
            record.actionTaken = 'unblocked';
            record.unblockMethod = res.method;
            job.stats.unblocked++;
            job.items.push(record);
            pushLog(job, 'success', `已解除拉黑：${nextRow.displayName}（双信号确认 + 私信开关关闭）`);
            await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          } else {
            job.items.push(record);
            pushLog(job, 'success', `[扫描命中] 已注销：${nextRow.displayName}（${profile.signals.matchedNameText} / ${profile.signals.redIdRawText}）`);
            const backRes = await returnToBlacklist(params, job, 4);
            if (!backRes.ok) { job.status = 'stopped'; job.stopReason = 'FAILED_TO_RETURN_TO_BLACKLIST'; break; }
            await sleep(randomBetween(220, 420, rng));
          }
        } else if (profile.verdict === 'SUSPECTED_REVIEW') {
          job.stats.suspected++;
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'SUSPECTED_REVIEW',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            actionTaken: 'skipped_fail_closed',
          });
          pushLog(job, 'warn', `单信号疑似（已跳过）：${nextRow.displayName}`);
          const backRes = await returnToBlacklist(params, job, 4);
          if (!backRes.ok) { job.status = 'stopped'; job.stopReason = 'FAILED_TO_RETURN_TO_BLACKLIST'; break; }
          await sleep(randomBetween(220, 400, rng));
        } else {
          job.stats.active++;
          seenActiveKeys.add(nextRow.rowKey);
          job.newActiveKeys.push(nextRow.rowKey);
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'ACTIVE',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            actionTaken: 'kept',
          });
          pushLog(job, 'debug', `活跃账号保留：${nextRow.displayName}${profile.signals.redIdValue ? `（小红书号：${profile.signals.redIdValue}）` : ''}`);
          const backRes = await returnToBlacklist(params, job, 4);
          if (!backRes.ok) { job.status = 'stopped'; job.stopReason = 'FAILED_TO_RETURN_TO_BLACKLIST'; break; }
          await sleep(randomBetween(200, 380, rng));
        }
      }

      if (job.stopRequested && job.status === 'running') {
        job.status = 'stopped';
        job.stopReason = 'USER_STOPPED';
        pushLog(job, 'info', '已按用户请求安全停止');
      }
    } catch (err) {
      job.status = 'error';
      job.stopReason = err.code || 'RUNTIME_ERROR';
      job.error = err.message || String(err);
      pushLog(job, 'error', `运行异常：${job.error}`);
    } finally {
      job.finishedAt = new Date(now()).toISOString();
      job.currentTarget = null;
    }
    return snapshotJob(job);
  }

  function snapshotJob(job) {
    if (!job) return { status: 'idle', jobId: null };
    return {
      jobId: job.jobId,
      driver: 'iphone_mirror',
      mode: job.mode,
      scanScope: job.scanScope,
      status: job.status,
      stopReason: job.stopReason,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      currentTarget: job.currentTarget,
      stats: { ...job.stats },
      items: sortReportItems(job.items).slice(0, 400),
      totalItems: job.items.length,
      newActiveKeys: job.newActiveKeys.slice(),
      logs: job.logs.slice(-100),
    };
  }

  function createJobObject(params) {
    return {
      jobId: `mjob_${now()}`,
      mode: params.mode || 'scan',
      scanScope: params.scanScope || 'fast_named',
      status: 'running',
      stopRequested: false,
      stopReason: null,
      error: null,
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      currentTarget: null,
      stats: {
        listedTotal: 0,
        checked: 0,
        deactivated: 0,
        unblocked: 0,
        suspected: 0,
        active: 0,
        skippedCached: 0,
        errors: 0,
        scrolls: 0,
      },
      items: [],
      newActiveKeys: [],
      logs: [],
    };
  }

  return {
    inspectScreen,
    startJob(params = {}) {
      if (activeJob && activeJob.status === 'running') throw new Error('已有任务正在运行，请先停止');
      const job = createJobObject(params);
      activeJob = job;
      setImmediate(() => { runJobLoop(job, params); });
      return snapshotJob(job);
    },
    async runBatchSync(params = {}) {
      if (activeJob && activeJob.status === 'running') throw new Error('已有任务正在运行，请先停止');
      const job = createJobObject(params);
      activeJob = job;
      return runJobLoop(job, params);
    },
    getJobStatus() {
      return snapshotJob(activeJob);
    },
    stopJob() {
      if (activeJob && activeJob.status === 'running') {
        activeJob.stopRequested = true;
        pushLog(activeJob, 'warn', '收到停止请求，将在当前步骤完成后安全停机...');
      }
      return snapshotJob(activeJob);
    },
  };
}

module.exports = {
  createMirrorRunner,
};
