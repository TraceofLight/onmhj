const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const onmhj = require('../bin/onmhj.js');
const dsh = require('./dsh-records');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function appendEvent(stateDir, date, event) {
  const file = path.join(stateDir, 'events', date + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(event) + '\n');
}

function createConfig() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-schedule-'));
  const cfg = {
    configPath: path.join(tmp, 'config.json'),
    repoPath: path.join(tmp, 'repo'),
    stateDir: path.join(tmp, 'state'),
    timeZone: 'Asia/Seoul',
    deviceId: 'windows-device',
    reportLanguage: 'ko',
  };
  writeJson(cfg.configPath, cfg);
  return cfg;
}

test('queues local unconfirmed date even when another device confirmed through it', () => {
  const cfg = createConfig();
  appendEvent(cfg.stateDir, '2026-07-09', {
    ts: '2026-07-09T01:00:00.000Z',
    tsUtc: '2026-07-09T01:00:00.000Z',
    localDate: '2026-07-09',
    event: 'UserPromptSubmit',
    deviceId: cfg.deviceId,
  });
  writeJson(path.join(cfg.repoPath, 'state', 'devices', 'other-device.json'), {
    deviceId: 'other-device',
    confirmedThrough: '2026-07-09',
  });

  onmhj.setConfigPath(cfg.configPath);
  const runtime = onmhj.config();
  const queued = onmhj.tryScheduleReportJobs(runtime, new Date('2026-07-10T01:00:00.000Z'), { spawn: false });

  assert.equal(queued, true);
  assert.equal(onmhj.readReportJob(runtime, '2026-07-09').status, 'pending');
});

test('report schedule state accepts injected time', () => {
  const cfg = createConfig();
  onmhj.setConfigPath(cfg.configPath);

  const state = onmhj.reportScheduleState(onmhj.config(), new Date('2026-07-10T01:00:00.000Z'));

  assert.equal(state.throughDate, '2026-07-09');
  assert.equal(state.localConfirmedThrough, '');
  assert.equal(state.remoteConfirmedFloor, '');
});

test('a worker without lock ownership cannot remove another worker lock', () => {
  const cfg = createConfig();
  const lock = path.join(cfg.stateDir, 'jobs', 'reports', 'worker.lock');
  writeJson(lock, { pid: process.pid + 1, ts: new Date().toISOString() });

  onmhj.releaseLock(lock);

  assert.ok(fs.existsSync(lock));
});

test('autoReport=false prevents SessionStart from creating report jobs', () => {
  const cfg = createConfig();
  childProcess.execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'onmhj.js'),
    'config',
    '--auto-report=false',
  ], { env: { ...process.env, ONMHJ_CONFIG: cfg.configPath } });

  const configured = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
  assert.equal(configured.autoReport, false);

  childProcess.execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'onmhj.js'),
    'hook',
    'SessionStart',
  ], {
    env: { ...process.env, ONMHJ_CONFIG: cfg.configPath },
    input: JSON.stringify({ cwd: cfg.repoPath, session_id: 'session-only' }),
  });

  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  assert.equal(fs.existsSync(jobsDir), false);
});

test('requeues a completed date when its final report is missing', () => {
  const cfg = createConfig();
  appendEvent(cfg.stateDir, '2026-07-09', {
    tsUtc: '2026-07-09T01:00:00.000Z',
    localDate: '2026-07-09',
    event: 'UserPromptSubmit',
    deviceId: cfg.deviceId,
  });
  writeJson(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json'), {
    deviceId: cfg.deviceId,
    confirmedThrough: '2026-07-09',
  });
  writeJson(path.join(cfg.stateDir, 'jobs', 'reports', '2026-07-09.json'), {
    date: '2026-07-09',
    status: 'completed',
    attempts: 1,
  });

  onmhj.setConfigPath(cfg.configPath);
  const queued = onmhj.tryScheduleReportJobs(
    onmhj.config(),
    new Date('2026-07-10T01:00:00.000Z'),
    { spawn: false },
  );

  assert.equal(queued, true);
  assert.equal(onmhj.readReportJob(onmhj.config(), '2026-07-09').status, 'pending');
});

test('queues a missing report from stored raw events without a local spool', () => {
  const cfg = createConfig();
  const rawFile = path.join(cfg.repoPath, 'raw', 'ai-sessions', '2026-07-09.jsonl');
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  fs.writeFileSync(rawFile, JSON.stringify({
    tsUtc: '2026-07-09T01:00:00.000Z',
    localDate: '2026-07-09',
    event: 'UserPromptSubmit',
    deviceId: 'other-device',
  }) + '\n');
  writeJson(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json'), {
    deviceId: cfg.deviceId,
    confirmedThrough: '2026-07-09',
  });

  onmhj.setConfigPath(cfg.configPath);
  const queued = onmhj.tryScheduleReportJobs(
    onmhj.config(),
    new Date('2026-07-10T01:00:00.000Z'),
    { spawn: false },
  );

  assert.equal(queued, true);
  assert.equal(onmhj.readReportJob(onmhj.config(), '2026-07-09').status, 'pending');
});

test('does not regenerate a valid confirmed report only because another device is behind', () => {
  const cfg = createConfig();
  appendEvent(cfg.stateDir, '2026-07-09', {
    tsUtc: '2026-07-09T01:00:00.000Z',
    localDate: '2026-07-09',
    event: 'UserPromptSubmit',
    deviceId: cfg.deviceId,
  });
  writeJson(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json'), {
    deviceId: cfg.deviceId,
    confirmedThrough: '2026-07-09',
  });
  writeJson(path.join(cfg.repoPath, 'state', 'devices', 'other-device.json'), {
    deviceId: 'other-device',
    confirmedThrough: '2026-07-08',
  });
  const reportDir = path.join(cfg.repoPath, 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, '2026-07-09.md'), `# 2026-07-09 뭐 했지

## 요약
- 완료

## 작업 이유
- 필요

## 작업 과정
- 수행

## 결정 사항
- 유지

## 도출 결과
- 완료

## 남은 일
- 없음
`);

  onmhj.setConfigPath(cfg.configPath);
  const queued = onmhj.tryScheduleReportJobs(
    onmhj.config(),
    new Date('2026-07-10T01:00:00.000Z'),
    { spawn: false },
  );

  assert.equal(queued, false);
  assert.equal(onmhj.readReportJob(onmhj.config(), '2026-07-09'), null);
});

test('does not requeue a confirmed legacy report with collected references', () => {
  const cfg = createConfig();
  appendEvent(cfg.stateDir, '2026-07-09', {
    tsUtc: '2026-07-09T01:00:00.000Z',
    localDate: '2026-07-09',
    event: 'UserPromptSubmit',
    deviceId: cfg.deviceId,
  });
  writeJson(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json'), {
    deviceId: cfg.deviceId,
    confirmedThrough: '2026-07-09',
  });
  const rawDir = path.join(cfg.repoPath, 'raw', 'ai-sessions');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, '2026-07-09.jsonl'), JSON.stringify({
    event: 'AISessionTurn',
    references: [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }],
  }) + '\n');
  const reportDir = path.join(cfg.repoPath, 'reports');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, '2026-07-09.md'), `# 2026-07-09 뭐 했지

## 요약
- 완료

## 작업 이유
- 필요

## 작업 과정
- 수행

## 결정 사항
- 유지

## 도출 결과
- 완료

## 남은 일
- 없음

## 참고 자료
- [외부 자료](https://docs.onmhj.dev/article)
`);

  onmhj.setConfigPath(cfg.configPath);
  const queued = onmhj.tryScheduleReportJobs(
    onmhj.config(),
    new Date('2026-07-10T01:00:00.000Z'),
    { spawn: false },
  );

  assert.equal(queued, false);
  assert.equal(onmhj.readReportJob(onmhj.config(), '2026-07-09'), null);
});

function writeInvalidReportDate(cfg, rawEvents) {
  const rawFile = path.join(cfg.repoPath, 'raw', 'ai-sessions', '2026-07-09.jsonl');
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  fs.writeFileSync(rawFile, rawEvents.map(event => JSON.stringify(event)).join('\n') + '\n');
  const reportFile = path.join(cfg.repoPath, 'reports', '2026-07-09.md');
  fs.mkdirSync(path.dirname(reportFile), { recursive: true });
  fs.writeFileSync(reportFile, '# 2026-07-08 뭐 했지\n\n## 오늘의 요약\n- 제목 날짜가 틀린 옛 보고서\n');
}

function scheduleInvalidReportDate(cfg) {
  onmhj.setConfigPath(cfg.configPath);
  const runtime = onmhj.config();
  const queued = onmhj.tryScheduleReportJobs(runtime, new Date('2026-07-10T01:00:00.000Z'), { spawn: false });
  return { queued, job: onmhj.readReportJob(runtime, '2026-07-09') };
}

const storedTurn = {
  event: 'AISessionTurn',
  sourceId: 'codex:s1:t1',
  sessionId: 's1',
  tsUtc: '2026-07-09T01:00:00.000Z',
  localDate: '2026-07-09',
  deviceId: 'other-device',
  prompt: '이전 작업',
  assistantResponse: '완료했다.',
};

test('does not rewrite an invalid existing report without new evidence', () => {
  const cfg = createConfig();
  writeInvalidReportDate(cfg, [storedTurn]);

  const { queued, job } = scheduleInvalidReportDate(cfg);

  assert.equal(queued, false);
  assert.equal(job, null);
});

test('does not rewrite an invalid report whose local events are already published', () => {
  const cfg = createConfig();
  const published = { ...storedTurn, deviceId: cfg.deviceId };
  writeInvalidReportDate(cfg, [published]);
  appendEvent(cfg.stateDir, '2026-07-09', published);

  const { queued, job } = scheduleInvalidReportDate(cfg);

  assert.equal(queued, false);
  assert.equal(job, null);
});

test('rewrites an invalid existing report when this device adds new evidence', () => {
  const cfg = createConfig();
  writeInvalidReportDate(cfg, [storedTurn]);
  appendEvent(cfg.stateDir, '2026-07-09', {
    ...storedTurn,
    sourceId: 'codex:s2:t1',
    sessionId: 's2',
    tsUtc: '2026-07-09T02:00:00.000Z',
    deviceId: cfg.deviceId,
    prompt: '새 작업',
  });

  const { queued, job } = scheduleInvalidReportDate(cfg);

  assert.equal(queued, true);
  assert.equal(job.status, 'pending');
});

test('catchup ingests hookless DSH sessions and schedules their unreported dates', async () => {
  const cfg = createConfig();
  const sessionFile = path.join(path.dirname(cfg.configPath), 'dsh', 'sessions', 'ws', 'a', 'session.v4.jsonl.zstd');
  dsh.appendFrames(sessionFile, [dsh.session('a'), ...dsh.humanTurn(1, 10, 'msg-1', 'dsh task', 'dsh answer')]);
  onmhj.setConfigPath(cfg.configPath);
  await dsh.withSessionHomes(path.dirname(cfg.configPath), async () => {
    assert.deepEqual(await onmhj.catchup(), { changed: 1, failures: 0 });
  });
  // The registered path is not a git repo, so the scheduled job runs and records why it failed.
  const job = onmhj.readReportJob(onmhj.config(), '2026-07-13');
  assert.equal(job.status, 'failed');
  assert.match(job.lastError, /not a git repo/);
});

test('catchup with autoReport=false only ingests sessions', async () => {
  const cfg = createConfig();
  writeJson(cfg.configPath, { ...cfg, autoReport: false });
  const sessionFile = path.join(path.dirname(cfg.configPath), 'dsh', 'sessions', 'ws', 'a', 'session.v4.jsonl.zstd');
  dsh.appendFrames(sessionFile, [dsh.session('a'), ...dsh.humanTurn(1, 10, 'msg-1', 'dsh task', 'dsh answer')]);
  onmhj.setConfigPath(cfg.configPath);
  await dsh.withSessionHomes(path.dirname(cfg.configPath), async () => {
    assert.deepEqual(await onmhj.catchup(), { changed: 1, failures: 0 });
  });
  assert.equal(fs.existsSync(path.join(cfg.stateDir, 'jobs', 'reports')), false);
});
