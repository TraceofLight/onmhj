const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { writeInternalLog } = require('./log');

function run(cmd, args, cwd, allowFail = false) {
  const out = childProcess.spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 1 << 30,
  });
  if (!allowFail && out.status !== 0) {
    throw new Error((out.stderr || out.stdout || `${cmd} failed`).trim());
  }
  return out;
}

function gitValue(args, cwd) {
  const out = run('git', args, cwd, true);
  return out.status === 0 ? out.stdout.trim() : '';
}

function globalGitConfig(key) {
  return gitValue(['config', '--global', '--get', key], process.cwd());
}

function findGitRoot(cwd) {
  return gitValue(['rev-parse', '--show-toplevel'], cwd);
}

function isGitRepo(dir) {
  return Boolean(findGitRoot(dir));
}

// An operation an earlier crash or conflict left half done; every later git step would fail on it.
function inProgressOperation(repoPath) {
  for (const [name, operation] of [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge']]) {
    const marker = gitValue(['rev-parse', '--git-path', name], repoPath);
    if (marker && fs.existsSync(path.resolve(repoPath, marker))) return operation;
  }
  return '';
}

function abortInProgress(repoPath) {
  const operation = inProgressOperation(repoPath);
  if (operation) run('git', [operation, '--abort'], repoPath, true);
  return operation;
}

// Keeps local-only commits reachable on a branch before the working branch is realigned with upstream.
function backupUnpushed(repoPath, now) {
  if (!Number(gitValue(['rev-list', '--count', '@{u}..HEAD'], repoPath))) return '';
  const branch = `onmhj/recovery-${now.toISOString().replace(/[-:.]/g, '').slice(0, 15)}`;
  run('git', ['branch', branch, 'HEAD'], repoPath);
  return branch;
}

// Report and raw files are derived from spooled events, so upstream wins and local work is regenerated.
function realignWithUpstream(repoPath, message, opts) {
  abortInProgress(repoPath);
  const backupBranch = backupUnpushed(repoPath, opts.now || new Date());
  run('git', ['reset', '--hard', '@{u}'], repoPath);
  if (opts.onRecover) opts.onRecover({ backupBranch, message });
}

function upstreamOf(repoPath) {
  return gitValue(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repoPath);
}

function syncReportRepo(repoPath, opts = {}) {
  if (!upstreamOf(repoPath)) return false;
  abortInProgress(repoPath);
  run('git', ['fetch'], repoPath);
  const pulled = run('git', ['pull', '--rebase', '--autostash'], repoPath, true);
  if (pulled.status === 0) return true;
  const message = (pulled.stderr || pulled.stdout || 'git pull failed').trim();
  if (!inProgressOperation(repoPath)) throw new Error(message);
  realignWithUpstream(repoPath, message, opts);
  return true;
}

function assertCleanIndex(repoPath) {
  abortInProgress(repoPath);
  const staged = gitValue(['diff', '--cached', '--name-only'], repoPath);
  if (staged) throw new Error(`report repo has staged changes:\n${staged}`);
}

class ReportSupersededError extends Error {
  constructor() {
    super('local commit was replaced by newer upstream work');
    this.code = 'REPORT_SUPERSEDED';
  }
}

function isPushRejection(message) {
  return /\[rejected\]|non-fast-forward|fetch first|stale info/.test(message);
}

// A rejected push is retried once on top of upstream; an unreachable remote keeps the commit for the next sync.
function pushOrRecover(repoPath, opts = {}) {
  const pushed = run('git', ['push'], repoPath, true);
  if (pushed.status === 0) return;
  const message = (pushed.stderr || pushed.stdout || 'git push failed').trim();
  if (!isPushRejection(message)) throw new Error(message);
  syncReportRepo(repoPath, opts);
  if (!Number(gitValue(['rev-list', '--count', '@{u}..HEAD'], repoPath))) throw new ReportSupersededError();
  run('git', ['push'], repoPath);
}

function commitArtifacts(cfg, key, targets, opts = {}) {
  run('git', ['add', ...targets], cfg.repoPath);
  const diff = run('git', ['diff', '--cached', '--quiet'], cfg.repoPath, true);
  if (diff.status !== 0) run('git', ['commit', '-m', opts.message || `log: ${key} AI worklog`], cfg.repoPath);
  if (!opts.noPush) {
    pushOrRecover(cfg.repoPath, { ...opts, onRecover: info => writeInternalLog(cfg, 'report_repo_recovered', info) });
  }
  return diff.status !== 0;
}

module.exports = {
  assertCleanIndex,
  commitArtifacts,
  findGitRoot,
  gitValue,
  globalGitConfig,
  inProgressOperation,
  isGitRepo,
  ReportSupersededError,
  run,
  syncReportRepo,
  upstreamOf,
};
