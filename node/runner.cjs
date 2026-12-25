'use strict';

const {
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
  analyzeChatPage,
  analyzeChatSettingsPage,
} = require('./parser.cjs');

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomBetween(min, max, rng = Math.random) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.round(lo + rng() * (hi - lo));
}

function jitterPoint(point, bounds, rng = Math.random) {
  const baseX = typeof point.x === 'number' ? point.x : point.cx;
  const baseY = typeof point.y === 'number' ? point.y : point.cy;
  const dx = Math.round((rng() - 0.5) * 6);
  const dy = Math.round((rng() - 0.5) * 6);
  let x = baseX + dx;
  let y = baseY + dy;
  if (bounds) {
    x = Math.max(bounds.left + 4, Math.min(bounds.right - 4, x));
    y = Math.max(bounds.top + 4, Math.min(bounds.bottom - 4, y));
  }
  return { x, y };
}

function buildScreenSignature(rows) {
  return rows.map((r) => `${r.rowKey}:${r.displayName}`).join('||');
}

const VERDICT_SORT_RANK = {
  CONFIRMED_DEACTIVATED: 0,
  CANDIDATE_DEACTIVATED: 0.5,
  SUSPECTED_REVIEW: 1,
  LOAD_TIMEOUT: 2,
  ACTIVE: 3,
};

function sortReportItems(items) {
  return items.slice().sort((a, b) => {
    const ra = VERDICT_SORT_RANK[a.verdict] ?? 9;
    const rb = VERDICT_SORT_RANK[b.verdict] ?? 9;
    if (ra !== rb) return ra - rb;
    return (a.orderIndex ?? 0) - (b.orderIndex ?? 0);
  });
}

function createRunner(adbClient, options = {}) {
  const sleep = options.sleep || defaultSleep;
  const rng = options.rng || Math.random;
  const now = options.now || (() => Date.now());

  let activeJob = null;

  function pushLog(job, level, message) {
    job.logs.push({ at: new Date(now()).toISOString(), level, message });
    if (job.logs.length > 250) job.logs.splice(0, job.logs.length - 250);
  }

  async function safeCaptureDataUrl(cropRect, maxWidth) {
    if (typeof adbClient.captureScreenshotDataUrl !== 'function') return null;
    try {
      return await adbClient.captureScreenshotDataUrl(cropRect, maxWidth);
    } catch {
      return null;
    }
  }

  async function inspectScreen(params = {}) {
    const fg = await adbClient.getForegroundApp();
    const xml = await adbClient.dumpUiXml();
    const parsed = parseUiXml(xml);
    const risk = detectRiskControl(parsed.nodes);
    const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
    const listInfo = extractBlacklistRows(parsed, params);
    const chatSettings = analyzeChatSettingsPage(parsed);
    const chatPage = analyzeChatPage(parsed);
    const profileInfo = analyzeProfileDetail(parsed, params);

    let screenshotDataUrl = null;
    if (params.includeScreenshot) {
      screenshotDataUrl = await safeCaptureDataUrl(null, 420);
    }

    let detectedPage = 'unknown';
    if (risk.triggered) detectedPage = 'risk_control';
    else if (dialog.isDialog) detectedPage = 'confirm_dialog';
    else if (chatSettings.isChatSettingsPage) detectedPage = 'chat_settings';
    else if (chatPage.isChatPage) detectedPage = 'chat_page';
    else if (listInfo.isBlacklistPage) detectedPage = 'blacklist_list';
    else if (profileInfo.pageType === 'profile_detail') detectedPage = 'profile_detail';

    return {
      foreground: fg,
      screenSize: parsed.screenSize,
      detectedPage,
      risk,
      dialog,
      blacklist: {
        isBlacklistPage: listInfo.isBlacklistPage,
        hasBlacklistHeader: listInfo.hasBlacklistHeader,
        isEmptyList: listInfo.isEmptyList,
        rowCount: listInfo.rows.length,
        rows: listInfo.rows,
      },
      profile: profileInfo,
      chatPage,
      chatSettings,
      screenshotDataUrl,
      xmlLength: xml.length,
      xmlPreview: params.includeXml ? xml : undefined,
    };
  }

  async function waitForPage(predicateFn, params, job, maxWaitMs = 3200) {
    const pollStepMs = Math.max(150, Number(params.profilePollMs || 350));
    const started = now();
    let lastParsed = null;
    let lastMatch = null;

    while (now() - started <= maxWaitMs) {
      if (job && job.stopRequested) return { stopped: true, parsed: lastParsed, match: lastMatch };
      const xml = await adbClient.dumpUiXml();
      const parsed = parseUiXml(xml);
      lastParsed = parsed;
      const risk = detectRiskControl(parsed.nodes);
      if (risk.triggered) return { stopped: false, risk, parsed };
      const match = predicateFn(parsed);
      lastMatch = match;
      if (match && match.ready) return { stopped: false, parsed, match };
      await sleep(pollStepMs);
    }
    return { stopped: false, parsed: lastParsed, match: lastMatch, timedOut: true };
  }

  async function returnToBlacklistList(params, job, maxPresses = 5) {
    for (let attempt = 0; attempt < maxPresses; attempt++) {
      if (job && job.stopRequested) return { ok: false, stopped: true };
      const xmlBefore = await adbClient.dumpUiXml();
      const parsedBefore = parseUiXml(xmlBefore);
      const riskBefore = detectRiskControl(parsedBefore.nodes);
      if (riskBefore.triggered) return { ok: false, risk: riskBefore };
      const listBefore = extractBlacklistRows(parsedBefore, params);
      if (listBefore.isBlacklistPage) {
        return { ok: true, parsed: parsedBefore, listInfo: listBefore };
      }

      await adbClient.pressBack();
      await sleep(randomBetween(380, 620, rng));
    }

    const xmlFinal = await adbClient.dumpUiXml();
    const parsedFinal = parseUiXml(xmlFinal);
    const listFinal = extractBlacklistRows(parsedFinal, params);
    if (listFinal.isBlacklistPage) {
      return { ok: true, parsed: parsedFinal, listInfo: listFinal };
    }
    return { ok: false, reason: 'FAILED_TO_RETURN_TO_BLACKLIST' };
  }

  /**
   * Real-world Xiaohongshu deactivated user unblock flow (proven via user screen recording):
   *   Profile Detail -> tap "发私信" -> Chat Page -> tap top-right "..." -> Chat Settings
   *   -> toggle "加入黑名单" switch OFF (toast: "已解除拉黑") -> BACK back to Blacklist List.
   */
  async function unblockViaImSwitch(profileResult, params, job) {
    if (!profileResult?.messageButton?.bounds) {
      return {
        ok: false,
        reason: 'MESSAGE_BUTTON_NOT_FOUND',
        message: '详情页未找到「发私信」按钮，无法进入私信设置关闭黑名单开关',
      };
    }

    // Step 3: Tap "发私信"
    const msgPt = jitterPoint(profileResult.messageButton.bounds, profileResult.messageButton.bounds, rng);
    pushLog(job, 'info', '点击详情页「发私信」进入私信页');
    await adbClient.tap(msgPt.x, msgPt.y);

    const chatWait = await waitForPage(
      (p) => {
        const res = analyzeChatPage(p);
        return { ready: res.isChatPage, ...res };
      },
      params,
      job,
      3500
    );
    if (chatWait.stopped) return { ok: false, stopped: true };
    if (chatWait.risk) return { ok: false, risk: chatWait.risk };
    if (!chatWait.match?.ready || !chatWait.match.topRightMoreButton) {
      return { ok: false, reason: 'CHAT_PAGE_NOT_OPENED', message: '未能进入私信聊天页或未定位右上角「...」按钮' };
    }

    // Step 4: Tap top-right "..." to open Chat Settings
    const morePt = jitterPoint(
      chatWait.match.topRightMoreButton.bounds,
      chatWait.match.topRightMoreButton.bounds,
      rng
    );
    pushLog(job, 'info', '点击私信页右上角「...」进入聊天设置');
    await adbClient.tap(morePt.x, morePt.y);

    const settingsWait = await waitForPage(
      (p) => {
        const res = analyzeChatSettingsPage(p);
        return { ready: res.isChatSettingsPage, ...res };
      },
      params,
      job,
      3500
    );
    if (settingsWait.stopped) return { ok: false, stopped: true };
    if (settingsWait.risk) return { ok: false, risk: settingsWait.risk };
    if (!settingsWait.match?.ready || !settingsWait.match.blacklistSwitch) {
      return { ok: false, reason: 'CHAT_SETTINGS_NOT_OPENED', message: '未能进入聊天设置页或未定位「加入黑名单」开关' };
    }

    const sw = settingsWait.match.blacklistSwitch;
    if (sw.checkable && sw.checked === false) {
      pushLog(job, 'info', '检测到「加入黑名单」开关已为关闭状态，直接返回');
      const backRes = await returnToBlacklistList(params, job, 5);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'im_switch_already_off' };
    }

    // Step 5: Tap "加入黑名单" switch to turn OFF
    const swPt = jitterPoint(sw.bounds, sw.bounds, rng);
    pushLog(job, 'info', '关闭「加入黑名单」开关');
    await adbClient.tap(swPt.x, swPt.y);
    await sleep(randomBetween(550, 850, rng));

    // Verify switch state / optional confirm dialog / toast
    const afterXml = await adbClient.dumpUiXml();
    const afterParsed = parseUiXml(afterXml);
    const afterRisk = detectRiskControl(afterParsed.nodes);
    if (afterRisk.triggered) return { ok: false, risk: afterRisk };

    const dialog = detectConfirmDialog(afterParsed.nodes, afterParsed.screenSize);
    if (dialog.isDialog && dialog.confirmButton) {
      const dlgPt = jitterPoint(dialog.confirmButton.bounds, dialog.confirmButton.bounds, rng);
      await adbClient.tap(dlgPt.x, dlgPt.y);
      await sleep(randomBetween(450, 700, rng));
    }

    const verifyXml = await adbClient.dumpUiXml();
    const verifyParsed = parseUiXml(verifyXml);
    const verifySettings = analyzeChatSettingsPage(verifyParsed);
    const verifiedOff =
      verifySettings.unblockedToastVisible ||
      (verifySettings.isChatSettingsPage &&
        verifySettings.blacklistSwitch?.checkable &&
        verifySettings.blacklistSwitch.checked === false);

    // Return back through Chat Settings -> Chat -> Profile -> Blacklist List
    const backRes = await returnToBlacklistList(params, job, 6);
    if (!backRes.ok) return backRes;

    return {
      ok: true,
      method: 'im_chat_settings_switch',
      verifiedOff: Boolean(verifiedOff),
    };
  }

  async function unblockConfirmedUser(row, profileResult, params, job) {
    // Primary path proven on real XHS: Profile -> 发私信 -> ... -> toggle 加入黑名单 OFF
    if (profileResult?.messageButton?.bounds) {
      return unblockViaImSwitch(profileResult, params, job);
    }

    // Fallback 1: direct unblock button on profile page (if a version shows it)
    if (profileResult?.directUnblockButton?.bounds) {
      const pt = jitterPoint(profileResult.directUnblockButton.bounds, profileResult.directUnblockButton.bounds, rng);
      await adbClient.tap(pt.x, pt.y);
      await sleep(randomBetween(450, 700, rng));
      const xml = await adbClient.dumpUiXml();
      const parsed = parseUiXml(xml);
      const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
      if (dialog.isDialog && dialog.confirmButton) {
        const dPt = jitterPoint(dialog.confirmButton.bounds, dialog.confirmButton.bounds, rng);
        await adbClient.tap(dPt.x, dPt.y);
        await sleep(randomBetween(450, 700, rng));
      }
      const backRes = await returnToBlacklistList(params, job, 5);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'profile_direct_button' };
    }

    // Fallback 2: legacy list inline button
    const backRes = await returnToBlacklistList(params, job, 5);
    if (!backRes.ok) return backRes;
    const freshRow = backRes.listInfo.rows.find((r) => r.rowKey === row.rowKey);
    if (freshRow?.actionButton?.bounds) {
      const pt = jitterPoint(freshRow.actionButton.bounds, freshRow.actionButton.bounds, rng);
      await adbClient.tap(pt.x, pt.y);
      await sleep(randomBetween(450, 700, rng));
      return { ok: true, method: 'list_row_button' };
    }

    return {
      ok: false,
      reason: 'NO_UNBLOCK_PATH',
      message: '未找到「发私信」入口，也没有可用的取消拉黑按钮',
    };
  }

  async function runJobLoop(job, params) {
    const rawMode = String(params.mode || 'precheck');
    const mode = rawMode === 'clean' || rawMode === 'delete_selected' ? rawMode : 'precheck'; // 'precheck' | 'delete_selected' | 'clean'
    const scanScope = params.scanScope || 'fast_named'; // 'fast_named' | 'full'
    const captureScreenshots = params.captureScreenshots !== false;
    const maxInspect = Math.max(1, Math.min(1500, Number(params.maxInspect || 30)));
    const batchRemoveLimit = Math.max(1, Math.min(50, Number(params.batchRemoveLimit || 5)));
    const maxScrolls = Math.max(1, Math.min(400, Number(params.maxScrolls || 220)));
    const minDelayMs = Math.max(500, Number(params.minDelayMs || 1500));
    const maxDelayMs = Math.max(minDelayMs, Number(params.maxDelayMs || 3000));
    const skipCachedActive = params.skipCachedActive !== false;
    const allowSkipAppCheck = Boolean(params.skipAppCheck);

    const selectedKeys = new Set(Array.isArray(params.selectedRowKeys) ? params.selectedRowKeys : []);
    const selectedNames = new Set(Array.isArray(params.selectedDisplayNames) ? params.selectedDisplayNames : []);
    const seenActiveKeys = new Set(Array.isArray(params.cachedActiveKeys) ? params.cachedActiveKeys : []);
    const visitedInRun = new Set();

    let scrollCount = 0;
    let consecutiveNoProgress = 0;
    let lastScreenSig = '';
    let orderCounter = 0;

    pushLog(
      job,
      'info',
      mode === 'delete_selected'
        ? `开始删除你在控制台勾选的 ${selectedKeys.size} 个账号（单批最多移除 ${batchRemoveLimit} 人）`
        : mode === 'clean'
          ? `开始边查边清（范围：${scanScope === 'fast_named' ? '仅核验列表显示已注销行' : '全量逐行核验'}，单批最多移除 ${batchRemoveLimit} 人）`
          : `开始只读扫描生成报告（范围：${scanScope === 'fast_named' ? '快速精准：优先核验列表显示已注销行' : '全量逐行点进头像核验'}，最多核验 ${maxInspect} 人）`
    );

    try {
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
          pushLog(job, 'success', `勾选的 ${job.stats.unblocked} 个已注销账号已全部解除拉黑`);
          break;
        }

        if (!allowSkipAppCheck) {
          const fg = await adbClient.getForegroundApp();
          if (fg.packageName && !fg.isXhs) {
            job.status = 'stopped';
            job.stopReason = 'LEFT_XHS_APP';
            pushLog(job, 'warn', `检测到前台已离开小红书（${fg.packageName}），已立即停机`);
            break;
          }
        }

        const xml = await adbClient.dumpUiXml();
        const parsed = parseUiXml(xml);
        const risk = detectRiskControl(parsed.nodes);
        if (risk.triggered) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `检测到风控/验证提示「${risk.matchedText}」，已立即停机`);
          break;
        }

        const listInfo = extractBlacklistRows(parsed, params);
        if (!listInfo.isBlacklistPage) {
          job.status = 'stopped';
          job.stopReason = 'NOT_ON_BLACKLIST_PAGE';
          pushLog(job, 'warn', '当前不在小红书「黑名单」列表页，请先进入 设置 → 隐私设置 → 黑名单');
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
            const matchedSelection =
              selectedKeys.has(row.rowKey) ||
              (row.listLooksDeactivated && selectedNames.has(row.displayName));
            if (!matchedSelection) {
              visitedInRun.add(row.rowKey);
              continue;
            }
            nextRow = row;
            break;
          }

          // In fast_named scan/clean mode: immediately record non-"用户已注销" rows as list-visible active without tapping in!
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
          const sig = buildScreenSignature(listInfo.rows);
          if (sig && sig === lastScreenSig) {
            consecutiveNoProgress++;
          } else {
            consecutiveNoProgress = 0;
          }
          lastScreenSig = sig;

          if (consecutiveNoProgress >= 2 || scrollCount >= maxScrolls) {
            job.status = 'completed';
            job.stopReason = scrollCount >= maxScrolls ? 'MAX_SCROLLS_REACHED' : 'END_OF_LIST';
            pushLog(job, 'info', '已滑动至黑名单底部，处理完成');
            break;
          }

          const lb = listInfo.listBounds;
          const x = Math.round((lb.left + lb.right) / 2 + randomBetween(-35, 35, rng));
          const yStart = Math.round(lb.top + lb.height * 0.78);
          const yEnd = Math.round(lb.top + lb.height * 0.24);
          await adbClient.swipe(x, yStart, x, yEnd, randomBetween(420, 620, rng));
          scrollCount++;
          job.stats.scrolls = scrollCount;
          await sleep(randomBetween(550, 850, rng));
          continue;
        }

        visitedInRun.add(nextRow.rowKey);
        job.stats.listedTotal++;
        job.currentTarget = { rowKey: nextRow.rowKey, displayName: nextRow.displayName };

        // Optional cropped list-row screenshot before tapping in
        let listRowShot = null;
        if (captureScreenshots) {
          listRowShot = await safeCaptureDataUrl(nextRow.bounds, 420);
        }

        // Tap avatar/row to enter User Profile Detail page
        const tapPt = jitterPoint(nextRow.profileTapPoint, nextRow.bounds, rng);
        await adbClient.tap(tapPt.x, tapPt.y);

        const loaded = await waitForPage(
          (p) => {
            const prof = analyzeProfileDetail(p, params);
            return { ready: prof.pageType === 'profile_detail', profile: prof };
          },
          params,
          job,
          Number(params.profileTimeoutMs || 3200)
        );

        if (loaded.stopped) {
          job.status = 'stopped';
          job.stopReason = 'USER_STOPPED';
          break;
        }
        if (loaded.risk) {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `详情页触发风控提示「${loaded.risk.matchedText}」，已停机`);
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
            reason: profile?.verdict || 'LOAD_TIMEOUT',
            listScreenshot: listRowShot,
            actionTaken: 'skipped',
          });
          pushLog(job, 'warn', `跳过「${nextRow.displayName}」：详情页加载超时`);
          await returnToBlacklistList(params, job, 4);
          continue;
        }

        job.stats.checked++;

        // Capture cropped profile header screenshot (shows "用户已注销" + "小红书号：(null)"!)
        let profileShot = null;
        if (captureScreenshots && (profile.verdict !== 'ACTIVE' || params.screenshotAllProfiles)) {
          profileShot = await safeCaptureDataUrl(profile.headerCropRect, 460);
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
            const unblockRes = await unblockConfirmedUser(nextRow, profile, params, job);
            if (!unblockRes.ok) {
              if (unblockRes.risk) {
                job.status = 'stopped';
                job.stopReason = 'RISK_CONTROL_DETECTED';
                pushLog(job, 'error', `取消拉黑时触发风控「${unblockRes.risk.matchedText}」，已停机`);
                break;
              }
              record.actionTaken = 'unblock_failed';
              record.error = unblockRes.message || unblockRes.reason;
              job.stats.errors++;
              job.items.push(record);
              pushLog(job, 'warn', `解除拉黑失败：${nextRow.displayName}（${record.error}）`);
              await returnToBlacklistList(params, job, 5);
              continue;
            }
            record.actionTaken = 'unblocked';
            record.unblockMethod = unblockRes.method;
            job.stats.unblocked++;
            job.items.push(record);
            pushLog(
              job,
              'success',
              `已解除拉黑：${nextRow.displayName}（用户已注销 + 小红书号：(null)，路径：发私信→设置→关闭黑名单开关）`
            );
            await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          } else {
            job.items.push(record);
            pushLog(
              job,
              'success',
              `[扫描命中] 已注销账号：${nextRow.displayName}（${profile.signals.matchedNameText} / ${profile.signals.redIdRawText}）`
            );
            const backRes = await returnToBlacklistList(params, job, 4);
            if (!backRes.ok) {
              job.status = 'stopped';
              job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
              break;
            }
            await sleep(randomBetween(220, 420, rng));
          }
        } else if (profile.verdict === 'SUSPECTED_REVIEW') {
          job.stats.suspected++;
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            listLooksDeactivated: nextRow.listLooksDeactivated,
            verdict: 'SUSPECTED_REVIEW',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            actionTaken: 'skipped_fail_closed',
          });
          pushLog(job, 'warn', `单信号疑似（已跳过防误删）：${nextRow.displayName}（${profile.reason}）`);
          const backRes = await returnToBlacklistList(params, job, 4);
          if (!backRes.ok) {
            job.status = 'stopped';
            job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
            break;
          }
          await sleep(randomBetween(220, 420, rng));
        } else {
          job.stats.active++;
          seenActiveKeys.add(nextRow.rowKey);
          job.newActiveKeys.push(nextRow.rowKey);
          job.items.push({
            orderIndex: orderCounter++,
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            listLooksDeactivated: nextRow.listLooksDeactivated,
            verdict: 'ACTIVE',
            reason: profile.reason,
            signals: profile.signals,
            listScreenshot: listRowShot,
            profileScreenshot: profileShot,
            actionTaken: 'kept',
          });
          pushLog(
            job,
            'debug',
            `活跃账号保留：${nextRow.displayName}${profile.signals.redIdValue ? `（小红书号：${profile.signals.redIdValue}）` : ''}`
          );
          const backRes = await returnToBlacklistList(params, job, 4);
          if (!backRes.ok) {
            job.status = 'stopped';
            job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
            break;
          }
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
    const sorted = sortReportItems(job.items);
    return {
      jobId: job.jobId,
      mode: job.mode,
      scanScope: job.scanScope,
      status: job.status,
      stopReason: job.stopReason,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      currentTarget: job.currentTarget,
      stats: { ...job.stats },
      items: sorted.slice(0, 400),
      totalItems: job.items.length,
      newActiveKeys: job.newActiveKeys.slice(),
      logs: job.logs.slice(-100),
    };
  }

  function createJobObject(params) {
    return {
      jobId: `job_${now()}`,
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

  function startJob(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      throw new Error('已有任务正在运行，请先停止当前任务');
    }
    const job = createJobObject(params);
    activeJob = job;
    setImmediate(() => {
      runJobLoop(job, params);
    });
    return snapshotJob(job);
  }

  async function runBatchSync(params = {}) {
    if (activeJob && activeJob.status === 'running') {
      throw new Error('已有任务正在运行，请先停止当前任务');
    }
    const job = createJobObject(params);
    activeJob = job;
    return runJobLoop(job, params);
  }

  function getJobStatus() {
    return snapshotJob(activeJob);
  }

  function stopJob() {
    if (activeJob && activeJob.status === 'running') {
      activeJob.stopRequested = true;
      pushLog(activeJob, 'warn', '收到停止请求，将在当前步骤完成后安全停机...');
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
  createRunner,
  sortReportItems,
};
