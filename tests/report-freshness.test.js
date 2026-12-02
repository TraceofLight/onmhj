const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const onmhj = require('../bin/onmhj.js');
const { hasNewEvidence, reportIsCurrent } = require('../bin/cli/report-freshness');
const { acquireReportClaim, releaseReportClaim, claimRef } = require('../bin/cli/report-claim');
const { assertCleanIndex, commitArtifacts, ReportSupersededError, syncReportRepo } = require('../bin/cli/git');

const date = '2026-07-09';

function git(cwd, ...args) {
  return childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitAll(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', message);
  git(cwd, 'push', '-q', 'origin', 'HEAD:main');
}

// A bare remote plus two clones, each with an upstream, so claims and rebases behave like two devices.
function createPair() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-fresh-'));
  const remote = path.join(tmp, 'remote.git');
  childProcess.execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  const first = path.join(tmp, 'mac');
  childProcess.execFileSync('git', ['init', '-q', '-b', 'main', first]);
  git(first, 'remote', 'add', 'origin', remote);
  fs.mkdirSync(path.join(first, 'raw', 'ai-sessions'), { recursive: true });
  fs.writeFileSync(path.join(first, 'README.md'), '# repo\n');
  commitAll(first, 'init');
  git(first, 'branch', '-u', 'origin/main');
  const second = path.join(tmp, 'home');
  childProcess.execFileSync('git', ['clone', '-q', remote, second]);
  return { tmp, remote, first, second };
}

function runtime(repoPath, deviceId, stateDir) {
  return {
    repoPath,
    stateDir: stateDir || path.join(path.dirname(repoPath), `state-${deviceId}`),
    timeZone: 'Asia/Seoul',
    deviceId,
    reportLanguage: 'ko',
  };
}

function eventLine(sourceId, prompt, response = '') {
  return JSON.stringify({
    sourceId,
    tsUtc: `${date}T01:00:00.000Z`,
    localDate: date,
    event: 'AISessionTurn',
    deviceId: 'mac',
    sessionId: 's1',
    prompt,
    assistantResponse: response,
    status: 'complete',
  }) + '\n';
}

test('raw with an event the report did not have is new evidence', () => {
  const committed = eventLine('a', 'first');
  assert.equal(hasNewEvidence(committed, committed + eventLine('b', 'second')), true);
});

test('a changed outcome is new evidence, but a re-picked prompt or key order alone is not', () => {
  const committed = eventLine('a', 'first', 'short');
  assert.equal(hasNewEvidence(committed, eventLine('a', 'first', 'short and longer')), true);
  assert.equal(hasNewEvidence(committed, eventLine('a', 'first', '')), true);
  const finished = JSON.stringify({ ...JSON.parse(committed), status: 'pending' }) + '\n';
  assert.equal(hasNewEvidence(finished, committed), true);
  assert.equal(hasNewEvidence(committed, eventLine('a', 'another message of the same turn', 'short')), false);
  const reordered = JSON.stringify({ status: 'complete', sourceId: 'a', prompt: 'first', assistantResponse: 'short', sessionId: 's1', deviceId: 'mac', event: 'AISessionTurn', localDate: date, tsUtc: `${date}T01:00:00.000Z` }) + '\n';
  assert.equal(hasNewEvidence(committed, reordered), false);
});

test('removed events alone do not make a report stale', () => {
  const committed = eventLine('a', 'first') + eventLine('b', 'second');
  assert.equal(hasNewEvidence(committed, eventLine('a', 'first')), false);
});

test('a report is current only while its committed raw holds all working raw', () => {
  const pair = createPair();
  const cfg = runtime(pair.first, 'mac');
  const rawFile = path.join(pair.first, 'raw', 'ai-sessions', `${date}.jsonl`);
  fs.mkdirSync(path.join(pair.first, 'reports'), { recursive: true });
  fs.writeFileSync(rawFile, eventLine('a', 'first'));
  fs.writeFileSync(path.join(pair.first, 'reports', `${date}.md`), '# report\n');
  commitAll(pair.first, 'report');
  assert.equal(reportIsCurrent(cfg, date), true);

  fs.writeFileSync(rawFile, eventLine('a', 'first') + eventLine('b', 'later'));
  assert.equal(reportIsCurrent(cfg, date), false);
});

test('only one device holds the report claim and release frees it', () => {
  const pair = createPair();
  const mac = runtime(pair.first, 'mac');
  const home = runtime(pair.second, 'home');
  const claim = acquireReportClaim(mac, date);
  assert.ok(claim, 'first device acquires the claim');
  assert.equal(acquireReportClaim(home, date), null, 'second device is refused while the claim is live');
  assert.equal(releaseReportClaim(claim), true);
  assert.ok(acquireReportClaim(home, date), 'second device acquires after release');
  assert.equal(claimRef(date), `refs/locks/report/${date}`);
});

test('a stale claim is taken over by compare-and-swap, and a foreign blob cannot release it', () => {
  const pair = createPair();
  const mac = runtime(pair.first, 'mac');
  const home = runtime(pair.second, 'home');
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  const stale = acquireReportClaim(mac, date, old);
  assert.ok(stale);
  const takeover = acquireReportClaim(home, date);
  assert.ok(takeover, 'a stale holder is replaced');
  assert.equal(releaseReportClaim(stale), false, 'the replaced holder cannot delete the new claim');
  assert.equal(releaseReportClaim(takeover), true);
});

test('a diverged local commit is backed up and realigned when the report repo is pulled', () => {
  const pair = createPair();
  fs.writeFileSync(path.join(pair.second, 'a.txt'), 'home\n');
  commitAll(pair.second, 'home commit');
  fs.writeFileSync(path.join(pair.first, 'a.txt'), 'mac\n');
  git(pair.first, 'add', 'a.txt');
  git(pair.first, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'mac commit');
  git(pair.first, 'fetch', '-q', 'origin');
  const events = [];
  syncReportRepo(pair.first, { onRecover: info => events.push(info) });
  assert.equal(events.length, 1);
  assert.ok(events[0].backupBranch.startsWith('onmhj/recovery-'));
  assert.equal(git(pair.first, 'rev-parse', 'HEAD'), git(pair.first, 'rev-parse', '@{u}'));
  assert.equal(fs.existsSync(path.join(pair.first, '.git', 'rebase-merge')), false);
  assert.equal(git(pair.first, 'rev-parse', events[0].backupBranch) !== git(pair.first, 'rev-parse', 'HEAD'), true);
});

function validReport() {
  return `# ${date} 뭐 했지

## 오늘의 요약
- 완료 작업 요약

## 작업별 기록

### T1. 자동 보고서 구현

#### 배경과 목적
- 변경 필요

#### 수행 과정
1. 구현

#### 결정
- 계약 유지

#### 결과
- 검증 완료

#### 후속 작업
- 없음
`;
}

// Regression: a valid report must not be reused when raw gained Mac evidence after it was written.
test('a valid report is regenerated when the repo raw gained evidence after it was written', async () => {
  const pair = createPair();
  const cfgPath = path.join(pair.tmp, 'config.json');
  const stateDir = path.join(pair.tmp, 'state');
  const cfg = { configPath: cfgPath, repoPath: pair.first, stateDir, timeZone: 'Asia/Seoul', deviceId: 'mac', reportLanguage: 'ko', reportAuth: 'agent', autoReport: true, ownerName: 't', ownerEmail: 't@example.test' };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  onmhj.setConfigPath(cfgPath);
  const rawFile = path.join(pair.first, 'raw', 'ai-sessions', `${date}.jsonl`);
  fs.mkdirSync(path.join(pair.first, 'reports'), { recursive: true });
  fs.writeFileSync(rawFile, eventLine('win-1', 'windows work'));
  fs.writeFileSync(path.join(pair.first, 'reports', `${date}.md`), validReport());
  commitAll(pair.first, 'windows report');

  fs.mkdirSync(path.join(stateDir, 'events'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'events', `${date}.jsonl`), eventLine('mac-1', 'mac work'));

  let generated = null;
  await onmhj.runEjmhj(onmhj.config(), date, {
    ingestSessions: async () => {},
    generateReport: async (_cfg, _date, raw) => {
      generated = raw;
      return validReport();
    },
  });

  assert.ok(generated, 'generation ran instead of reusing the stale report');
  assert.match(generated, /mac-1/);
  assert.match(fs.readFileSync(rawFile, 'utf8'), /mac-1/);
  assert.equal(require('../bin/cli/report-freshness').reportIsCurrent(onmhj.config(), date), true);
});

test('a rejected push is rebased onto upstream and pushed without regenerating', () => {
  const pair = createPair();
  fs.writeFileSync(path.join(pair.second, 'other.txt'), 'home\n');
  commitAll(pair.second, 'home work');
  fs.writeFileSync(path.join(pair.first, 'mine.txt'), 'mac\n');
  commitArtifacts(runtime(pair.first, 'mac'), 'k', [path.join(pair.first, 'mine.txt')]);
  const files = git(pair.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  assert.deepEqual(files.filter(name => name.endsWith('.txt')).sort(), ['mine.txt', 'other.txt']);
});

test('a push that loses a same-file conflict throws superseded and keeps a backup branch', () => {
  const pair = createPair();
  fs.writeFileSync(path.join(pair.second, 'report.md'), 'home\n');
  commitAll(pair.second, 'home report');
  fs.writeFileSync(path.join(pair.first, 'report.md'), 'mac\n');
  assert.throws(
    () => commitArtifacts(runtime(pair.first, 'mac'), 'k', [path.join(pair.first, 'report.md')]),
    error => error instanceof ReportSupersededError,
  );
  assert.equal(git(pair.first, 'show', 'HEAD:report.md'), 'home');
  assert.match(git(pair.first, 'branch', '--list', 'onmhj/recovery-*'), /onmhj\/recovery-/);
});

test('a repo left mid-rebase is healed before the clean-index check', () => {
  const pair = createPair();
  fs.writeFileSync(path.join(pair.second, 'report.md'), 'home\n');
  commitAll(pair.second, 'home report');
  fs.writeFileSync(path.join(pair.first, 'report.md'), 'mac\n');
  git(pair.first, 'add', 'report.md');
  git(pair.first, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'mac report');
  assert.throws(() => git(pair.first, 'pull', '--rebase'));
  assert.equal(fs.existsSync(path.join(pair.first, '.git', 'rebase-merge')), true);
  assertCleanIndex(pair.first);
  assert.equal(fs.existsSync(path.join(pair.first, '.git', 'rebase-merge')), false);
});

test('a stuck report job is logged and notified only after repeated failures', (t) => {
  const { notifyStuck } = require('../bin/cli/report-worker');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-stuck-'));
  const cfg = { configPath: path.join(tmp, 'config.json'), stateDir: path.join(tmp, 'state'), timeZone: 'Asia/Seoul' };
  const spawned = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0 }));
  notifyStuck(cfg, date, 4, new Error('early'));
  assert.equal(spawned.mock.callCount(), 0);
  notifyStuck(cfg, date, 5, new Error('boom'));
  assert.equal(spawned.mock.callCount(), process.platform === 'darwin' ? 1 : 0);
  const logged = fs.readdirSync(path.join(tmp, 'state'), { recursive: true }).filter((name) => String(name).endsWith('.jsonl'));
  const text = logged.map((name) => fs.readFileSync(path.join(tmp, 'state', String(name)), 'utf8')).join('');
  assert.match(text, /report_job_stuck/);
  assert.match(text, /boom/);
});

test('a job deferred behind another device claim is rescheduled without counting an attempt', () => {
  const { deferJob } = require('../bin/cli/report-worker');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-defer-'));
  const cfg = { configPath: path.join(tmp, 'config.json'), stateDir: path.join(tmp, 'state'), timeZone: 'Asia/Seoul' };
  assert.equal(deferJob(cfg, date, { attempts: 2, status: 'running' }), false);
  const job = onmhj.readReportJob(cfg, date);
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 2);
  assert.ok(new Date(job.nextAttemptAt) > new Date());
});

test('a report committed with a raw file over one MiB still yields its basis', () => {
  const pair = createPair();
  const cfg = { configPath: path.join(pair.tmp, 'config.json'), repoPath: pair.first, stateDir: path.join(pair.tmp, 'state'), timeZone: 'Asia/Seoul' };
  fs.mkdirSync(path.join(pair.first, 'reports'), { recursive: true });
  const filler = 'x'.repeat(2000);
  const lines = [];
  for (let index = 0; index < 700; index += 1) lines.push(eventLine(`win-${index}`, filler).trim());
  fs.writeFileSync(path.join(pair.first, 'raw', 'ai-sessions', `${date}.jsonl`), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(pair.first, 'reports', `${date}.md`), validReport());
  commitAll(pair.first, 'big report');
  assert.ok(fs.statSync(path.join(pair.first, 'raw', 'ai-sessions', `${date}.jsonl`)).size > 1024 * 1024);
  assert.equal(reportIsCurrent(cfg, date), true);
});
