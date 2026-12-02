const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { config } = require('./config');
const { isGitRepo } = require('./git');
const { acquireLock, lockOwned, releaseLock } = require('./locks');
const { errorDetails, writeInternalLog } = require('./log');
const { publicationLockFile, reportJobLockFile, workerLockFile } = require('./paths');
const { syncRepo } = require('./report-repo');
const { runFullReport } = require('./publish');
const {
  enqueueReportJob,
  listReportJobs,
  readReportJob,
  retryDelayMs,
  writeReportJob,
} = require('./report-jobs');
const { acquireReportClaim, releaseReportClaim } = require('./report-claim');
const { reportIsCurrent } = require('./report-freshness');
const { hasValidReport, spawnWorker, tryScheduleReportJobs } = require('./report-schedule');
const { previousLocalDateKey } = require('./util');

const CLAIM_RETRY_MS = 30 * 60 * 1000;
const STUCK_ALERT_ATTEMPTS = 5;

function reuseOrRegenerate(cfg, date, opts) {
  const reportTarget = path.join(cfg.repoPath, 'reports', date + '.md');
  // Reuse only a valid report that already contains the current raw; anything else is regenerated.
  if (!hasValidReport(cfg, date) || !reportIsCurrent(cfg, date)) return opts;
  return { ...opts, generateReport: async () => fs.readFileSync(reportTarget, 'utf8') };
}

// Generation takes hours, so another device's claim defers the job instead of duplicating the work.
function claimForGeneration(cfg, date, opts) {
  if (opts.noPush) return { claim: null, busy: false };
  syncRepo(cfg);
  if (hasValidReport(cfg, date) && reportIsCurrent(cfg, date)) return { claim: null, busy: false, current: true };
  const claim = acquireReportClaim(cfg, date);
  if (!claim) return { claim: null, busy: true };
  syncRepo(cfg);
  return { claim, busy: false, current: hasValidReport(cfg, date) && reportIsCurrent(cfg, date) };
}

function notifyStuck(cfg, date, attempts, err) {
  if (attempts < STUCK_ALERT_ATTEMPTS) return;
  writeInternalLog(cfg, 'report_job_stuck', { date, attempts, message: err && err.message ? err.message : String(err) });
  if (process.platform !== 'darwin') return;
  const text = `onmhj 보고서 ${date} 실패 ${attempts}회`;
  childProcess.spawnSync('osascript', ['-e', `display notification "${text}" with title "onmhj"`], { stdio: 'ignore' });
}

function deferJob(cfg, date, current) {
  writeReportJob(cfg, {
    ...current,
    date,
    status: 'pending',
    attempts: current.attempts || 0,
    nextAttemptAt: new Date(Date.now() + CLAIM_RETRY_MS).toISOString(),
    updatedAt: new Date().toISOString(),
    lastError: 'report claimed by another device',
  });
  writeInternalLog(cfg, 'report_claim_busy', { date });
  return false;
}

async function runReportJob(cfg, date, opts = {}) {
  const lock = reportJobLockFile(cfg, date);
  if (!acquireLock(lock)) return false;
  let claim = null;
  try {
    const now = new Date().toISOString();
    const current = readReportJob(cfg, date) || enqueueReportJob(cfg, date);
    const attempts = (current.attempts || 0) + 1;
    writeReportJob(cfg, { ...current, date, status: 'running', attempts, updatedAt: now, lastStartedAt: now });
    try {
      const claimed = claimForGeneration(cfg, date, opts);
      claim = claimed.claim;
      if (claimed.busy) return deferJob(cfg, date, { ...current, attempts: current.attempts || 0 });
      const runOpts = claimed.current ? reuseOrRegenerate(cfg, date, opts) : opts;
      await runFullReport(cfg, date, runOpts);
      writeReportJob(cfg, {
        ...readReportJob(cfg, date),
        date,
        status: 'completed',
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        lastError: '',
      });
      writeInternalLog(cfg, 'report_job_completed', { date, attempts });
      return true;
    } catch (err) {
      const nextAttemptAt = new Date(Date.now() + retryDelayMs(attempts)).toISOString();
      writeReportJob(cfg, {
        ...readReportJob(cfg, date),
        date,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        nextAttemptAt,
        lastError: err && err.message ? err.message : String(err),
      });
      writeInternalLog(cfg, 'report_job_failed', { date, attempts, nextAttemptAt, ...errorDetails(err) });
      notifyStuck(cfg, date, attempts, err);
      return false;
    }
  } finally {
    releaseReportClaim(claim);
    releaseLock(lock);
  }
}

async function processReportJobs(cfg, opts = {}) {
  const publicationLock = publicationLockFile(cfg);
  if (!acquireLock(publicationLock)) return 1000;
  try {
    if (cfg.repoPath && isGitRepo(cfg.repoPath)) syncRepo(cfg);
  } catch (err) {
    writeInternalLog(cfg, 'report_repo_sync_failed', errorDetails(err));
  } finally {
    releaseLock(publicationLock);
  }
  tryScheduleReportJobs(cfg, new Date(), { spawn: false });
  const now = Date.now();
  // Confirmed dates must advance contiguously. Process independent due jobs
  // even when an earlier retry is delayed or fails validation.
  for (const job of listReportJobs(cfg)) {
    if (job.status === 'completed') continue;
    const due = Date.parse(job.nextAttemptAt || job.createdAt || new Date().toISOString());
    if (!Number.isNaN(due) && due > now) {
      continue;
    }
    await runReportJob(cfg, job.date, opts);
  }
  let nextDelay = Infinity;
  for (const job of listReportJobs(cfg)) {
    if (job.status === 'completed') continue;
    const due = Date.parse(job.nextAttemptAt || new Date().toISOString());
    nextDelay = Math.min(nextDelay, Number.isNaN(due) ? 1 : Math.max(1, due - Date.now()));
  }
  return Number.isFinite(nextDelay) ? nextDelay : 0;
}

async function runEjmhj(cfg, date, opts = {}) {
  const key = date || previousLocalDateKey(new Date(), cfg.timeZone);
  const throughDate = previousLocalDateKey(new Date(), cfg.timeZone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error(`invalid report date: ${key}`);
  if (key > throughDate) throw new Error(`report date must be on or before ${throughDate}`);
  if (opts.noPush) return runFullReport(cfg, key, opts);
  const current = readReportJob(cfg, key);
  enqueueReportJob(cfg, key, { force: current && current.status === 'completed' });
  const delay = await processReportJobs(cfg, opts);
  if (delay && opts.spawn !== false) spawnWorker(cfg);
  return delay;
}

async function worker() {
  const cfg = config();
  const lock = workerLockFile(cfg);
  if (!acquireLock(lock)) {
    writeInternalLog(cfg, 'worker_already_running');
    return;
  }
  writeInternalLog(cfg, 'worker_start');
  const tick = async () => {
    if (!lockOwned(lock)) {
      writeInternalLog(cfg, 'worker_superseded');
      return;
    }
    const nextDelay = await processReportJobs(cfg);
    if (nextDelay) {
      writeInternalLog(cfg, 'worker_sleep', { nextDelayMs: nextDelay });
      setTimeout(tick, nextDelay);
      return;
    }
    releaseLock(lock);
    writeInternalLog(cfg, 'worker_done');
  };
  process.on('exit', () => releaseLock(lock));
  tick();
}

module.exports = {
  deferJob,
  notifyStuck,
  processReportJobs,
  runEjmhj,
  runReportJob,
  worker,
};
