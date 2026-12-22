'use strict';

const {
  parseUiXml,
  detectRiskControl,
  detectConfirmDialog,
  extractBlacklistRows,
  analyzeProfileDetail,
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
  const dx = Math.round((rng() - 0.5) * 8);
  const dy = Math.round((rng() - 0.5) * 8);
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

function createRunner(adbClient, options = {}) {
  const sleep = options.sleep || defaultSleep;
  const rng = options.rng || Math.random;
  const now = options.now || (() => Date.now());

  let activeJob = null;

  function pushLog(job, level, message, extra) {
    const entry = {
      at: new Date(now()).toISOString(),
      level,
      message,
      ...(extra ? { extra } : {}),
    };
    job.logs.push(entry);
    if (job.logs.length > 200) {
      job.logs.splice(0, job.logs.length - 200);
    }
  }

  async function inspectScreen(params = {}) {
    const fg = await adbClient.getForegroundApp();
    const xml = await adbClient.dumpUiXml();
    const parsed = parseUiXml(xml);
    const risk = detectRiskControl(parsed.nodes);
    const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
    const listInfo = extractBlacklistRows(parsed, params);
    const profileInfo = analyzeProfileDetail(parsed, params);

    let screenshotBase64 = null;
    if (params.includeScreenshot) {
      try {
        screenshotBase64 = await adbClient.captureScreenshotBase64();
      } catch {
        screenshotBase64 = null;
      }
    }

    let detectedPage = 'unknown';
    if (risk.triggered) detectedPage = 'risk_control';
    else if (dialog.isDialog) detectedPage = 'confirm_dialog';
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
      screenshotBase64,
      xmlLength: xml.length,
      xmlPreview: params.includeXml ? xml : undefined,
    };
  }

  async function waitForProfileLoaded(params, job) {
    const pollStepMs = Math.max(150, Number(params.profilePollMs || 350));
    const maxWaitMs = Math.max(800, Number(params.profileTimeoutMs || 3200));
    const started = now();
    let lastProfile = null;
    let lastParsed = null;

    while (now() - started <= maxWaitMs) {
      if (job && job.stopRequested) {
        return { stopped: true, profile: lastProfile, parsed: lastParsed };
      }
      const xml = await adbClient.dumpUiXml();
      const parsed = parseUiXml(xml);
      lastParsed = parsed;
      const profile = analyzeProfileDetail(parsed, params);
      lastProfile = profile;

      if (profile.verdict === 'HALT_RISK') {
        return { stopped: false, profile, parsed };
      }
      if (profile.pageType === 'profile_detail') {
        return { stopped: false, profile, parsed };
      }
      await sleep(pollStepMs);
    }

    return { stopped: false, profile: lastProfile, parsed: lastParsed };
  }

  async function returnToBlacklistList(params, job) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (job && job.stopRequested) return { ok: false, stopped: true };
      await adbClient.pressBack();
      await sleep(randomBetween(380, 620, rng));

      const xml = await adbClient.dumpUiXml();
      const parsed = parseUiXml(xml);
      const risk = detectRiskControl(parsed.nodes);
      if (risk.triggered) {
        return { ok: false, risk };
      }
      const listInfo = extractBlacklistRows(parsed, params);
      if (listInfo.isBlacklistPage) {
        return { ok: true, parsed, listInfo };
      }
    }
    return { ok: false, reason: 'FAILED_TO_RETURN_TO_BLACKLIST' };
  }

  async function handleConfirmModalIfPresent(params) {
    await sleep(randomBetween(450, 750, rng));
    const xml = await adbClient.dumpUiXml();
    const parsed = parseUiXml(xml);
    const risk = detectRiskControl(parsed.nodes);
    if (risk.triggered) {
      return { ok: false, risk };
    }
    const dialog = detectConfirmDialog(parsed.nodes, parsed.screenSize);
    if (dialog.isDialog && dialog.confirmButton) {
      const pt = jitterPoint(dialog.confirmButton.bounds, dialog.confirmButton.bounds, rng);
      await adbClient.tap(pt.x, pt.y);
      await sleep(randomBetween(450, 700, rng));
      return { ok: true, confirmedDialog: true, confirmLabel: dialog.confirmButton.label };
    }
    return { ok: true, confirmedDialog: false };
  }

  async function unblockConfirmedUser(row, profileResult, params, job) {
    const strategy = params.unblockStrategy || 'auto';

    // Path 1: Profile page directly exposes "取消拉黑 / 解除拉黑" button
    if (strategy !== 'list_button' && profileResult?.directUnblockButton?.bounds) {
      const btn = profileResult.directUnblockButton;
      const pt = jitterPoint(btn.bounds, btn.bounds, rng);
      pushLog(job, 'info', `详情页直接点击「${btn.label}」`);
      await adbClient.tap(pt.x, pt.y);
      const modalRes = await handleConfirmModalIfPresent(params);
      if (!modalRes.ok) return modalRes;

      const backRes = await returnToBlacklistList(params, job);
      if (!backRes.ok) return backRes;
      return { ok: true, method: 'profile_direct_button', confirmLabel: modalRes.confirmLabel || null };
    }

    // Path 2: Return to blacklist list, re-dump to verify row didn't shift, tap row's action button
    const backRes = await returnToBlacklistList(params, job);
    if (!backRes.ok) return backRes;

    const freshRow = backRes.listInfo.rows.find(
      (r) => r.rowKey === row.rowKey || (row.displayName && r.displayName === row.displayName)
    );
    if (!freshRow || !freshRow.actionButton) {
      return {
        ok: false,
        reason: 'LIST_ACTION_BUTTON_NOT_FOUND',
        message: '返回黑名单列表后未找到对应行的移除/取消拉黑按钮，请先点「探测当前屏」核对按钮文案',
      };
    }

    const pt = jitterPoint(freshRow.actionButton.bounds, freshRow.actionButton.bounds, rng);
    pushLog(job, 'info', `列表页点击「${freshRow.actionButton.label}」（${freshRow.displayName || freshRow.rowKey}）`);
    await adbClient.tap(pt.x, pt.y);
    const modalRes = await handleConfirmModalIfPresent(params);
    if (!modalRes.ok) return modalRes;

    return {
      ok: true,
      method: 'list_row_button',
      buttonLabel: freshRow.actionButton.label,
      confirmLabel: modalRes.confirmLabel || null,
    };
  }

  async function runJobLoop(job, params) {
    const mode = params.mode === 'clean' ? 'clean' : 'dry_run';
    const maxInspect = Math.max(1, Math.min(1500, Number(params.maxInspect || 50)));
    const batchRemoveLimit = Math.max(1, Math.min(200, Number(params.batchRemoveLimit || 20)));
    const maxScrolls = Math.max(1, Math.min(400, Number(params.maxScrolls || 220)));
    const minDelayMs = Math.max(500, Number(params.minDelayMs || 1500));
    const maxDelayMs = Math.max(minDelayMs, Number(params.maxDelayMs || 3000));
    const skipCachedActive = params.skipCachedActive !== false;
    const allowSkipAppCheck = Boolean(params.skipAppCheck);

    const seenActiveKeys = new Set(Array.isArray(params.cachedActiveKeys) ? params.cachedActiveKeys : []);
    const visitedInRun = new Set();

    let scrollCount = 0;
    let consecutiveNoProgress = 0;
    let lastScreenSig = '';

    pushLog(
      job,
      'info',
      mode === 'clean'
        ? `开始核验并清理已注销账号（本次最多检查 ${maxInspect} 人，最多移除 ${batchRemoveLimit} 人）`
        : `开始只读探测（Dry-Run，仅进入头像核验不取消拉黑，本次最多检查 ${maxInspect} 人）`
    );

    try {
      while (!job.stopRequested) {
        if (job.stats.checked >= maxInspect) {
          job.status = 'completed';
          job.stopReason = 'MAX_INSPECT_REACHED';
          pushLog(job, 'info', `已达到本次检查上限（${maxInspect} 人），暂停保存进度`);
          break;
        }
        if (mode === 'clean' && job.stats.unblocked >= batchRemoveLimit) {
          job.status = 'completed';
          job.stopReason = 'BATCH_REMOVE_LIMIT_REACHED';
          pushLog(job, 'info', `已达到单批移除上限（${batchRemoveLimit} 人），为降低风控自动暂停`);
          break;
        }

        if (!allowSkipAppCheck) {
          const fg = await adbClient.getForegroundApp();
          if (fg.packageName && !fg.isXhs) {
            job.status = 'stopped';
            job.stopReason = 'LEFT_XHS_APP';
            pushLog(job, 'warn', `检测到前台已离开小红书（当前：${fg.packageName}），已立即停机`);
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
          pushLog(job, 'warn', '当前不在小红书「黑名单」列表页，请先手动进入 设置 → 隐私设置 → 黑名单');
          break;
        }

        if (listInfo.isEmptyList || listInfo.rows.length === 0) {
          job.status = 'completed';
          job.stopReason = 'EMPTY_OR_END_OF_LIST';
          pushLog(job, 'info', '黑名单列表为空或已到底部');
          break;
        }

        // Find the next unchecked row on the current screen
        let nextRow = null;
        for (const row of listInfo.rows) {
          if (visitedInRun.has(row.rowKey)) continue;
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
            pushLog(job, 'info', '已滑动至黑名单底部，扫描完成');
            break;
          }

          // Smooth human-like scroll down the blacklist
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

        // Mark visited for this run so we never loop endlessly on the same row
        visitedInRun.add(nextRow.rowKey);
        job.currentTarget = {
          rowKey: nextRow.rowKey,
          displayName: nextRow.displayName,
        };

        // Tap into user's avatar / profile to verify deactivated status
        const tapPt = jitterPoint(nextRow.profileTapPoint, nextRow.bounds, rng);
        await adbClient.tap(tapPt.x, tapPt.y);

        const loaded = await waitForProfileLoaded(params, job);
        if (loaded.stopped) {
          job.status = 'stopped';
          job.stopReason = 'USER_STOPPED';
          break;
        }

        const profile = loaded.profile;
        if (!profile || profile.verdict === 'HALT_RISK') {
          job.status = 'stopped';
          job.stopReason = 'RISK_CONTROL_DETECTED';
          pushLog(job, 'error', `详情页命中风控提示「${profile?.risk?.matchedText || 'unknown'}」，已停机`);
          break;
        }

        if (profile.verdict === 'STILL_ON_LIST' || profile.verdict === 'LOADING') {
          job.stats.errors++;
          job.items.push({
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'LOAD_TIMEOUT',
            reason: profile.verdict,
            actionTaken: 'skipped',
          });
          pushLog(job, 'warn', `跳过「${nextRow.displayName || nextRow.rowKey}」：未能打开详情页或加载超时`);
          if (profile.verdict === 'LOADING') {
            await returnToBlacklistList(params, job);
          }
          continue;
        }

        job.stats.checked++;

        if (profile.verdict === 'CONFIRMED_DEACTIVATED') {
          job.stats.deactivated++;
          const record = {
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'CONFIRMED_DEACTIVATED',
            reason: profile.reason,
            signals: profile.signals,
            actionTaken: 'dry_run_recorded',
          };

          if (mode === 'clean') {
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
              pushLog(job, 'warn', `已确认注销但移除失败：${nextRow.displayName}（${record.error}）`);
              // Ensure we're back on blacklist before continuing
              await returnToBlacklistList(params, job);
              continue;
            }
            record.actionTaken = 'unblocked';
            record.unblockMethod = unblockRes.method;
            job.stats.unblocked++;
            job.items.push(record);
            pushLog(
              job,
              'success',
              `已确认注销并取消拉黑：${nextRow.displayName || nextRow.rowKey}（用户已注销 + 小红书号：(null)）`
            );
            await sleep(randomBetween(minDelayMs, maxDelayMs, rng));
          } else {
            job.items.push(record);
            pushLog(
              job,
              'success',
              `[只读] 命中已注销：${nextRow.displayName || nextRow.rowKey}（${profile.signals.matchedNameText} / ${profile.signals.redIdRawText}）`
            );
            const backRes = await returnToBlacklistList(params, job);
            if (!backRes.ok) {
              job.status = 'stopped';
              job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
              pushLog(job, 'error', '未能返回黑名单列表，已停机');
              break;
            }
            await sleep(randomBetween(250, 450, rng));
          }
        } else if (profile.verdict === 'SUSPECTED_REVIEW') {
          job.stats.suspected++;
          job.items.push({
            rowKey: nextRow.rowKey,
            displayName: nextRow.displayName,
            verdict: 'SUSPECTED_REVIEW',
            reason: profile.reason,
            signals: profile.signals,
            actionTaken: 'skipped_fail_closed',
          });
          pushLog(
            job,
            'warn',
            `疑似但不满足双信号（已跳过防误删）：${nextRow.displayName || nextRow.rowKey}（${profile.reason}）`
          );
          const backRes = await returnToBlacklistList(params, job);
          if (!backRes.ok) {
            job.status = 'stopped';
            job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
            break;
          }
          await sleep(randomBetween(250, 450, rng));
        } else {
          // ACTIVE user — cache key so future resumed runs skip it immediately!
          job.stats.active++;
          seenActiveKeys.add(nextRow.rowKey);
          job.newActiveKeys.push(nextRow.rowKey);
          pushLog(
            job,
            'debug',
            `活跃账号保留：${nextRow.displayName || nextRow.rowKey}${profile.signals.redIdValue ? `（小红书号：${profile.signals.redIdValue}）` : ''}`
          );
          const backRes = await returnToBlacklistList(params, job);
          if (!backRes.ok) {
            job.status = 'stopped';
            job.stopReason = backRes.risk ? 'RISK_CONTROL_DETECTED' : 'FAILED_TO_RETURN_TO_BLACKLIST';
            break;
          }
          await sleep(randomBetween(220, 420, rng));
        }
      }

      if (job.stopRequested && job.status === 'running') {
        job.status = 'stopped';
        job.stopReason = 'USER_STOPPED';
        pushLog(job, 'info', '已按用户请求安全停止');
      }
    } catch (err) {
      job.status = 'error';
      job.stopReason = 'RUNTIME_ERROR';
      job.error = err.message || String(err);
      pushLog(job, 'error', `运行异常：${job.error}`);
    } finally {
      job.finishedAt = new Date(now()).toISOString();
      job.currentTarget = null;
    }

    return snapshotJob(job);
  }

  function snapshotJob(job) {
    if (!job) {
      return { status: 'idle', jobId: null };
    }
    return {
      jobId: job.jobId,
      mode: job.mode,
      status: job.status,
      stopReason: job.stopReason,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      currentTarget: job.currentTarget,
      stats: { ...job.stats },
      items: job.items.slice(-200),
      newActiveKeys: job.newActiveKeys.slice(),
      logs: job.logs.slice(-80),
    };
  }

  function createJobObject(params) {
    return {
      jobId: `job_${now()}`,
      mode: params.mode === 'clean' ? 'clean' : 'dry_run',
      status: 'running',
      stopRequested: false,
      stopReason: null,
      error: null,
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      currentTarget: null,
      stats: {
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
    // Launch asynchronously so panel can poll smoothly without RPC timeouts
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
};
