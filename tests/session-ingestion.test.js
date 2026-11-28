const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const onmhj = require('../bin/onmhj');
const dsh = require('./dsh-records');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-sessions-'));
}

function cfg(stateDir) {
  return { stateDir, timeZone: 'UTC', deviceId: 'test-device' };
}

function readEvents(stateDir, date = '2026-07-13') {
  const file = path.join(stateDir, 'events', `${date}.jsonl`);
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
}

function git(repo, args) {
  return childProcess.execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function initRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
}

test('parser upgrade replays compressed user items and clears version-12 quarantine', async () => {
  const stateDir = tempDir();
  const source = path.join(stateDir, 'transcript.jsonl.zst');
  const records = [
    { type: 'session_meta', payload: { id: 'item-session', cli_version: '0.148.0-alpha.9', cwd: 'D:\\work\\repo' } },
    { type: 'event_msg', timestamp: '2026-07-13T01:00:00Z', payload: { type: 'task_started', turn_id: 'item-turn' } },
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'item-turn', item: {
      type: 'UserMessage', content: [{ type: 'text', text: 'recovered request' }, { type: 'local_image', path: 'private.png' }],
    } } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } },
  ];
  const prefix = records.slice(0, -1).map(JSON.stringify).join('\n') + '\n';
  fs.writeFileSync(source, zlib.zstdCompressSync(Buffer.from(prefix + JSON.stringify(records.at(-1)) + '\n')));
  const ingestDir = path.join(stateDir, 'session-ingest');
  const quarantine = path.join(ingestDir, 'quarantine');
  fs.mkdirSync(quarantine, { recursive: true });
  const failure = path.join(quarantine, crypto.createHash('sha256').update(source).digest('hex').slice(0, 16) + '.json');
  fs.writeFileSync(failure, JSON.stringify({ affectedDate: '2026-07-13', code: 'codex_missing_user_message', parserVersion: 12 }));
  fs.writeFileSync(path.join(ingestDir, 'cursors.json'), JSON.stringify({ files: {
    [source]: { parserVersion: 12, offset: Buffer.byteLength(prefix), state: {
      sessionId: 'item-session', cwd: 'D:\\work\\repo', turn: {
        sessionId: 'item-session', turnId: 'item-turn', tsUtc: '2026-07-13T01:00:00Z', cwd: 'D:\\work\\repo',
        prompt: '', sawIntermediate: true,
      },
    } },
  } }));
  const result = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: source }]);
  assert.equal(result.failures, 0);
  assert.equal(readEvents(stateDir)[0].prompt, 'recovered request');
  assert.equal(fs.existsSync(failure), false);
  const cursor = JSON.parse(fs.readFileSync(path.join(ingestDir, 'cursors.json'))).files[source];
  assert.equal(cursor.parserVersion, 13);
});

test('Windows source aliases replay once and retire obsolete cursor and quarantine keys',
  { skip: process.platform !== 'win32' }, async () => {
    const stateDir = tempDir();
    const source = path.join(stateDir, 'transcript.jsonl');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), source);
    const alias = path.toNamespacedPath(source);
    const ingestDir = path.join(stateDir, 'session-ingest');
    fs.mkdirSync(path.join(ingestDir, 'quarantine'), { recursive: true });
    fs.writeFileSync(path.join(ingestDir, 'sources.json'), JSON.stringify([
      { provider: 'codex', path: alias }, { provider: 'codex', path: source },
    ]));
    fs.writeFileSync(path.join(ingestDir, 'cursors.json'), JSON.stringify({ files: {
      [alias]: { parserVersion: 0, offset: 0, state: {} },
    } }));
    const oldFailure = path.join(ingestDir, 'quarantine', crypto.createHash('sha256').update(alias).digest('hex').slice(0, 16) + '.json');
    fs.writeFileSync(oldFailure, JSON.stringify({ affectedDate: '2026-07-13' }));
    const result = await onmhj.ingestKnownSessions(cfg(stateDir));
    assert.equal(result.failures, 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(ingestDir, 'cursors.json'))).files), [source]);
    assert.equal(fs.existsSync(oldFailure), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ingestDir, 'sources.json'))), [{ provider: 'codex', path: source }]);
    assert.equal(readEvents(stateDir).length, 1);
  });

test('completed source event replaces pending local event', () => {
  const stateDir = tempDir();
  const base = {
    schemaVersion: 1,
    event: 'AISessionTurn',
    source: 'codex-transcript',
    sourceId: 'codex:session:turn',
    provider: 'codex',
    sessionId: 'session',
    turnId: 'turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    localDate: '2026-07-13',
    cwd: 'D:\\work\\repo',
    prompt: 'task',
  };

  assert.equal(onmhj.upsertEventRecord(cfg(stateDir), { ...base, status: 'pending' }), true);
  assert.equal(onmhj.upsertEventRecord(cfg(stateDir), {
    ...base,
    assistantResponse: 'done',
    status: 'complete',
  }), true);

  const events = readEvents(stateDir);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'complete');
  assert.equal(events[0].assistantResponse, 'done');
});

test('unfinished continuation replay retains the original pending human event', async () => {
  const stateDir = tempDir();
  const source = path.join(stateDir, 'pending.jsonl');
  const records = [
    { type: 'session_meta', payload: { id: 'session', cwd: 'repo' } },
    { type: 'event_msg', timestamp: '2026-07-13T01:00:00Z', payload: { type: 'task_started', turn_id: 'original' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } },
  ];
  fs.writeFileSync(source, records.map(JSON.stringify).join('\n') + '\n');
  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: source }]);
  const cursorPath = path.join(stateDir, 'session-ingest', 'cursors.json');
  const cursors = JSON.parse(fs.readFileSync(cursorPath));
  cursors.files[source].parserVersion = 0;
  fs.writeFileSync(cursorPath, JSON.stringify(cursors));
  fs.appendFileSync(source, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'continuation' } }) + '\n');
  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: source }]);
  const events = readEvents(stateDir);
  assert.equal(events.length, 1);
  assert.equal(events[0].turnId, 'original');
  assert.equal(events[0].prompt, 'human request');
  assert.equal(events[0].status, 'pending');
});

test('merge uses latest sourceId and removes only superseded prompt previews', () => {
  const stored = [{
    event: 'UserPromptSubmit',
    sessionId: 'session-1',
    tsUtc: '2026-07-13T00:00:00.000Z',
    promptPreview: 'ambient preview',
  }, {
    event: 'AISessionTurn',
    sourceId: 'codex:session-1:turn-1',
    sessionId: 'session-1',
    tsUtc: '2026-07-13T00:00:01.000Z',
    prompt: 'real task',
    status: 'pending',
  }, {
    event: 'GitCommit',
    sourceId: 'git:1',
    tsUtc: '2026-07-13T00:00:02.000Z',
  }];
  const local = [{
    event: 'AISessionTurn',
    sourceId: 'codex:session-1:turn-1',
    sessionId: 'session-1',
    tsUtc: '2026-07-13T00:00:01.000Z',
    prompt: 'real task',
    assistantResponse: 'final answer',
    status: 'complete',
  }, {
    event: 'UserPromptSubmit',
    sessionId: 'session-2',
    tsUtc: '2026-07-13T00:00:03.000Z',
    promptPreview: 'keep me',
  }, {
    event: 'ManualImport',
    sourceId: 'manual:1',
    tsUtc: '2026-07-13T00:00:04.000Z',
  }];

  const merged = onmhj.mergeEvents(stored, local);

  assert.equal(merged.find(event => event.sourceId === 'codex:session-1:turn-1').status, 'complete');
  assert.equal(merged.some(event => event.event === 'UserPromptSubmit' && event.sessionId === 'session-1'), false);
  assert.equal(merged.some(event => event.event === 'UserPromptSubmit' && event.sessionId === 'session-2'), true);
  assert.equal(merged.some(event => event.event === 'GitCommit'), true);
  assert.equal(merged.some(event => event.event === 'ManualImport'), true);
});

test('assistant responses are redacted during merge', () => {
  const [event] = onmhj.mergeEvents([{
    event: 'AISessionTurn',
    sourceId: 'turn:1',
    tsUtc: '2026-07-13T00:00:00.000Z',
    assistantResponse: 'token=super-secret-value',
  }]);

  assert.equal(event.assistantResponse.includes('super-secret-value'), false);
  assert.match(event.assistantResponse, /\[REDACTED\]/);
});

test('collects only public references from final assistant responses', () => {
  const [event] = onmhj.mergeEvents([{
    event: 'AISessionTurn',
    sourceId: 'turn:references',
    tsUtc: '2026-07-13T00:00:00.000Z',
    assistantResponse: [
      '공식 문서는 [OpenAI docs](https://platform.openai.com/docs/?utm_source=test#intro)에서 확인했다.',
      '중복 링크 https://platform.openai.com/docs/ 와 논문 DOI: 10.1000/xyz123을 참고했다.',
      '내부 자료 http://localhost:3000/run, http://192.168.0.2/wiki, https://notes.local/page는 제외한다.',
      'IPv6 내부 자료 [loopback](https://[::1]/wiki)도 제외한다.',
      '서명 URL https://docs.onmhj.dev/private?token=secret-value도 제외한다.',
    ].join('\n'),
  }]);

  assert.deepEqual(event.references, [{
    title: 'OpenAI docs',
    url: 'https://platform.openai.com/docs/',
  }, {
    title: '',
    url: 'https://doi.org/10.1000/xyz123',
  }]);
});

test('session ingestion advances its cursor once and does not duplicate events', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), transcript);

  const first = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  const second = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);

  assert.deepEqual(first, { changed: 1, failures: 0 });
  assert.deepEqual(second, { changed: 0, failures: 0 });
  assert.equal(readEvents(stateDir).length, 1);
  const cursors = JSON.parse(fs.readFileSync(path.join(stateDir, 'session-ingest', 'cursors.json'), 'utf8'));
  assert.equal(cursors.files[path.resolve(transcript)].offset, fs.statSync(transcript).size);
});

test('legacy prompt modes cannot truncate canonical turns', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  const prompt = `task-${'p'.repeat(400)}`;
  const assistantResponse = `answer-${'a'.repeat(400)}`;
  fs.writeFileSync(transcript, [{
    type: 'session_meta',
    timestamp: '2026-07-13T01:00:00.000Z',
    payload: { session_id: 'lossless-session', cwd: 'D:\\work\\repo' },
  }, {
    type: 'event_msg',
    timestamp: '2026-07-13T01:00:01.000Z',
    payload: { type: 'task_started', turn_id: 'lossless-turn' },
  }, {
    type: 'event_msg',
    timestamp: '2026-07-13T01:00:02.000Z',
    payload: { type: 'user_message', message: prompt },
  }, {
    type: 'event_msg',
    timestamp: '2026-07-13T01:00:03.000Z',
    payload: { type: 'task_complete', last_agent_message: assistantResponse },
  }].map(JSON.stringify).join('\n') + '\n');

  await onmhj.ingestSessionFiles({ ...cfg(stateDir), promptMode: 'off' }, [{
    provider: 'codex',
    path: transcript,
  }]);

  const [event] = readEvents(stateDir);
  assert.equal(event.prompt, prompt);
  assert.equal(event.assistantResponse, assistantResponse);
  assert.equal(Object.hasOwn(event, 'promptPreview'), false);
  assert.equal(Object.hasOwn(event, 'assistantResponsePreview'), false);
});

test('a parser version change restarts stale cursor state', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  const records = [{
    type: 'event_msg',
    timestamp: '2026-07-13T01:00:00.000Z',
    payload: { type: 'task_started', turn_id: 'internal-context' },
  }, {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<codex_internal_context>internal</codex_internal_context>' }],
    },
  }, {
    type: 'event_msg',
    payload: { type: 'task_complete', last_agent_message: 'internal result' },
  }];
  const lines = records.map(JSON.stringify);
  const prefix = lines.slice(0, 2).join('\n') + '\n';
  fs.writeFileSync(transcript, lines.join('\n') + '\n');

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 1,
    files: {
      [path.resolve(transcript)]: {
        provider: 'codex',
        offset: Buffer.byteLength(prefix),
        parserVersion: 1,
        state: {
          turn: {
            sessionId: '',
            turnId: 'internal-context',
            tsUtc: '2026-07-13T01:00:00.000Z',
            cwd: '',
            prompt: '',
            assistantResponse: '',
          },
        },
      },
    },
  }));

  const result = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  const cursors = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));

  assert.deepEqual(result, { changed: 0, failures: 0 });
  assert.equal(cursors.files[path.resolve(transcript)].offset, fs.statSync(transcript).size);
  assert.equal(cursors.files[path.resolve(transcript)].parserVersion, 13);
});

test('a successful parser replay replaces stale local turns in its session scope', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'claude.jsonl');
  const records = [{
    type: 'user',
    sessionId: 'claude-replayed-session',
    uuid: 'real-turn',
    timestamp: '2026-07-13T02:00:00.000Z',
    cwd: 'D:\\work\\repo',
    message: { content: 'real human task' },
  }, {
    type: 'assistant',
    sessionId: 'claude-replayed-session',
    message: {
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'real final answer' }],
    },
  }];
  fs.writeFileSync(transcript, records.map(JSON.stringify).join('\n') + '\n');

  const eventDir = path.join(stateDir, 'events');
  fs.mkdirSync(eventDir, { recursive: true });
  const staleTranscript = {
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:claude-replayed-session:synthetic-turn',
    provider: 'claude',
    sessionId: 'claude-replayed-session',
    turnId: 'synthetic-turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    localDate: '2026-07-13',
    deviceId: 'test-device',
    prompt: 'Base directory for this skill: C:\\skill',
    status: 'complete',
  };
  const independentCapture = {
    ...staleTranscript,
    source: 'openai-capture',
    sourceId: 'openai:claude-replayed-session:independent-turn',
    turnId: 'independent-turn',
    prompt: 'independently captured task',
  };
  fs.writeFileSync(
    path.join(eventDir, '2026-07-13.jsonl'),
    [staleTranscript, independentCapture].map(event => JSON.stringify(event)).join('\n') + '\n',
  );

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 4,
    files: {
      [path.resolve(transcript)]: {
        provider: 'claude',
        offset: fs.statSync(transcript).size,
        parserVersion: 4,
        state: {},
      },
    },
  }));

  const stagedModes = [];
  const writeFileSync = fs.writeFileSync;
  const renameSync = fs.renameSync;
  const replayLocks = [];
  fs.writeFileSync = (file, data, options) => {
    if (String(file).startsWith(eventDir + path.sep) && String(file).includes('.replay-')) {
      stagedModes.push(options && options.mode);
    }
    return writeFileSync(file, data, options);
  };
  fs.renameSync = (oldPath, newPath) => {
    if (String(oldPath).startsWith(eventDir + path.sep) && String(newPath).endsWith('.jsonl')) {
      replayLocks.push(fs.existsSync(path.join(stateDir, 'session-ingest', 'event-spool.lock')));
    }
    return renameSync(oldPath, newPath);
  };
  try {
    await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'claude', path: transcript }]);
  } finally {
    fs.writeFileSync = writeFileSync;
    fs.renameSync = renameSync;
  }

  const events = readEvents(stateDir);
  const cursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8')).files[path.resolve(transcript)];
  assert.deepEqual(events.map(event => event.sourceId).sort(), [
    'claude:claude-replayed-session:real-turn',
    'openai:claude-replayed-session:independent-turn',
  ]);
  assert.equal(events.find(event => event.sourceId.startsWith('claude:')).prompt, 'real human task');
  assert.ok(stagedModes.length > 0);
  assert.ok(stagedModes.every(mode => mode === 0o600));
  assert.ok(replayLocks.length > 0);
  assert.ok(replayLocks.every(Boolean));
  assert.equal(cursor.parserVersion, 13);
  assert.deepEqual(cursor.sessionIds, ['claude-replayed-session']);
});

test('a failed parser replay preserves the old canonical scope and remains replayable', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'claude.jsonl');
  fs.writeFileSync(transcript, '{broken json}\n');

  const staleEvent = {
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:claude-replayed-session:old-turn',
    provider: 'claude',
    sessionId: 'claude-replayed-session',
    turnId: 'old-turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    localDate: '2026-07-13',
    deviceId: 'test-device',
    prompt: 'previously collected task',
    status: 'complete',
  };
  const eventDir = path.join(stateDir, 'events');
  fs.mkdirSync(eventDir, { recursive: true });
  fs.writeFileSync(path.join(eventDir, '2026-07-13.jsonl'), JSON.stringify(staleEvent) + '\n');

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 4,
    files: {
      [path.resolve(transcript)]: {
        provider: 'claude',
        offset: fs.statSync(transcript).size,
        parserVersion: 4,
        state: {},
      },
    },
  }));

  const result = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'claude', path: transcript }]);

  const cursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8')).files[path.resolve(transcript)];
  assert.deepEqual(result, { changed: 0, failures: 1 });
  assert.deepEqual(readEvents(stateDir), [staleEvent]);
  assert.equal(cursor.parserVersion, 4);
  assert.equal(fs.readdirSync(path.join(stateDir, 'session-ingest', 'quarantine')).length, 1);
});

test('a replay storage failure rolls back the previous canonical scope', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'claude.jsonl');
  fs.writeFileSync(transcript, [{
    type: 'user',
    sessionId: 'rollback-session',
    uuid: 'new-turn',
    timestamp: '2026-07-13T02:00:00.000Z',
    message: { content: 'new task' },
  }, {
    type: 'assistant',
    sessionId: 'rollback-session',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'new answer' }] },
  }].map(JSON.stringify).join('\n') + '\n');

  const oldEvent = {
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:rollback-session:old-turn',
    provider: 'claude',
    sessionId: 'rollback-session',
    turnId: 'old-turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    localDate: '2026-07-13',
    deviceId: 'test-device',
    prompt: 'old task',
  };
  const eventDir = path.join(stateDir, 'events');
  fs.mkdirSync(eventDir, { recursive: true });
  fs.writeFileSync(path.join(eventDir, '2026-07-13.jsonl'), JSON.stringify(oldEvent) + '\n');

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 4,
    files: {
      [path.resolve(transcript)]: {
        provider: 'claude',
        offset: fs.statSync(transcript).size,
        parserVersion: 4,
        state: {},
      },
    },
  }));

  const writeFileSync = fs.writeFileSync;
  const appendFileSync = fs.appendFileSync;
  const storageFailure = file => String(file).startsWith(eventDir + path.sep);
  fs.writeFileSync = (file, ...args) => {
    if (storageFailure(file)) throw new Error('injected replay storage failure');
    return writeFileSync(file, ...args);
  };
  fs.appendFileSync = (file, ...args) => {
    if (storageFailure(file)) throw new Error('injected replay storage failure');
    return appendFileSync(file, ...args);
  };
  try {
    await assert.rejects(
      () => onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'claude', path: transcript }]),
      /injected replay storage failure/,
    );
  } finally {
    fs.writeFileSync = writeFileSync;
    fs.appendFileSync = appendFileSync;
  }

  assert.deepEqual(readEvents(stateDir), [oldEvent]);
  const cursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8')).files[path.resolve(transcript)];
  assert.equal(cursor.parserVersion, 4);
});

test('a parser replay creates a missing private event directory', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'claude.jsonl');
  fs.writeFileSync(transcript, [{
    type: 'user',
    sessionId: 'new-event-directory',
    uuid: 'new-turn',
    timestamp: '2026-07-13T02:00:00.000Z',
    message: { content: 'new task' },
  }, {
    type: 'assistant',
    sessionId: 'new-event-directory',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'new answer' }] },
  }].map(JSON.stringify).join('\n') + '\n');
  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 4,
    files: {
      [path.resolve(transcript)]: {
        provider: 'claude',
        offset: fs.statSync(transcript).size,
        parserVersion: 4,
        state: {},
      },
    },
  }));

  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'claude', path: transcript }]);

  assert.equal(readEvents(stateDir).length, 1);
});

test('session ingestion recovers an interrupted replay transaction before parsing', async () => {
  const stateDir = tempDir();
  const eventDir = path.join(stateDir, 'events');
  const ingestDir = path.join(stateDir, 'session-ingest');
  fs.mkdirSync(eventDir, { recursive: true });
  fs.mkdirSync(ingestDir, { recursive: true });
  const target = path.join(eventDir, '2026-07-13.jsonl');
  const backup = path.join(eventDir, '.2026-07-13.jsonl.replay-backup');
  const temporary = path.join(eventDir, '.2026-07-13.jsonl.replay-next');
  const oldRaw = JSON.stringify({ sourceId: 'old-canonical' }) + '\n';
  fs.writeFileSync(target, JSON.stringify({ sourceId: 'partially-installed' }) + '\n');
  fs.writeFileSync(backup, oldRaw);
  fs.writeFileSync(temporary, JSON.stringify({ sourceId: 'staged-next' }) + '\n');
  fs.writeFileSync(path.join(ingestDir, 'replay-journal.json'), JSON.stringify({
    files: [{ target, backup, temporary, existed: true }],
  }));

  await onmhj.ingestSessionFiles(cfg(stateDir), []);

  assert.equal(fs.readFileSync(target, 'utf8'), oldRaw);
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(temporary), false);
  assert.equal(fs.existsSync(path.join(ingestDir, 'replay-journal.json')), false);
});

test('the first event writer after a crash recovers replay before appending', async () => {
  const stateDir = tempDir();
  const eventDir = path.join(stateDir, 'events');
  const ingestDir = path.join(stateDir, 'session-ingest');
  fs.mkdirSync(eventDir, { recursive: true });
  fs.mkdirSync(ingestDir, { recursive: true });
  const target = path.join(eventDir, '2026-07-13.jsonl');
  const backup = path.join(eventDir, '.2026-07-13.jsonl.replay-backup');
  const temporary = path.join(eventDir, '.2026-07-13.jsonl.replay-next');
  const oldEvent = { sourceId: 'old-canonical' };
  fs.writeFileSync(target, JSON.stringify({ sourceId: 'partially-installed' }) + '\n');
  fs.writeFileSync(backup, JSON.stringify(oldEvent) + '\n');
  fs.writeFileSync(temporary, JSON.stringify({ sourceId: 'staged-next' }) + '\n');
  fs.writeFileSync(path.join(ingestDir, 'replay-journal.json'), JSON.stringify({
    files: [{ target, backup, temporary, existed: true }],
  }));

  onmhj.upsertEventRecord(cfg(stateDir), {
    event: 'ManualImport',
    sourceId: 'manual:after-crash',
    tsUtc: '2026-07-13T03:00:00.000Z',
    localDate: '2026-07-13',
    deviceId: 'test-device',
    prompt: 'evidence after crash',
  });
  await onmhj.ingestSessionFiles(cfg(stateDir), []);

  assert.deepEqual(readEvents(stateDir).map(event => event.sourceId), [
    'old-canonical',
    'manual:after-crash',
  ]);
  assert.equal(fs.existsSync(path.join(ingestDir, 'replay-journal.json')), false);
});

test('an active ingestion lock prevents another process from recovering its journal', async () => {
  const stateDir = tempDir();
  const eventDir = path.join(stateDir, 'events');
  const ingestDir = path.join(stateDir, 'session-ingest');
  fs.mkdirSync(eventDir, { recursive: true });
  fs.mkdirSync(ingestDir, { recursive: true });
  const target = path.join(eventDir, '2026-07-13.jsonl');
  const journal = path.join(ingestDir, 'replay-journal.json');
  fs.writeFileSync(target, JSON.stringify({ sourceId: 'active-transaction' }) + '\n');
  fs.writeFileSync(journal, JSON.stringify({
    files: [{ target, backup: '', temporary: '', existed: false }],
  }));
  fs.writeFileSync(path.join(ingestDir, 'ingestion.lock'), JSON.stringify({
    pid: process.pid,
    ts: new Date().toISOString(),
  }));

  await assert.rejects(
    () => onmhj.ingestSessionFiles(cfg(stateDir), []),
    /session ingestion already running/,
  );

  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.existsSync(journal), true);
});

test('an event writer waits for the replay spool lock instead of losing its event', async () => {
  const stateDir = tempDir();
  const ingestDir = path.join(stateDir, 'session-ingest');
  const lock = path.join(ingestDir, 'event-spool.lock');
  fs.mkdirSync(ingestDir, { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }) + '\n');
  const event = {
    event: 'ManualImport',
    sourceId: 'manual:concurrent-writer',
    tsUtc: '2026-07-13T03:00:00.000Z',
    localDate: '2026-07-13',
    deviceId: 'test-device',
    prompt: 'concurrent evidence',
  };
  const script = [
    "const onmhj = require(process.argv[1]);",
    'onmhj.upsertEventRecord(JSON.parse(process.argv[2]), JSON.parse(process.argv[3]));',
  ].join('');
  const child = childProcess.spawn(process.execPath, [
    '-e',
    script,
    path.join(__dirname, '..', 'bin', 'onmhj.js'),
    JSON.stringify(cfg(stateDir)),
    JSON.stringify(event),
  ], { stdio: 'ignore' });
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`writer exited ${code}`)));
  });

  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(fs.existsSync(path.join(stateDir, 'events', '2026-07-13.jsonl')), false);
  fs.unlinkSync(lock);
  await completed;

  assert.equal(readEvents(stateDir)[0].sourceId, 'manual:concurrent-writer');
});

test('pending turn is replaced after transcript completion is appended', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), 'utf8').trim().split('\n');
  fs.writeFileSync(transcript, lines.slice(0, 4).join('\n') + '\n');

  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  assert.equal(readEvents(stateDir)[0].status, 'pending');

  fs.appendFileSync(transcript, lines.slice(4).join('\n') + '\n');
  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  const events = readEvents(stateDir);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'complete');
  assert.equal(events[0].assistantResponse, 'completed answer');
});

test('parse failure stops the cursor, stores metadata only, and clears after retry', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), 'utf8').trim().split('\n');
  const prefix = lines.slice(0, 4).join('\n') + '\n';
  const rawSecret = 'token=must-not-enter-quarantine';
  fs.writeFileSync(transcript, prefix + `{broken:${rawSecret}}\n`);

  const failed = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  const failedCursor = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
  const quarantineDir = path.join(stateDir, 'session-ingest', 'quarantine');
  const quarantineFile = path.join(quarantineDir, fs.readdirSync(quarantineDir)[0]);
  const quarantine = fs.readFileSync(quarantineFile, 'utf8');

  assert.deepEqual(failed, { changed: 1, failures: 1 });
  assert.equal(failedCursor.files[path.resolve(transcript)].offset, Buffer.byteLength(prefix));
  assert.equal(quarantine.includes(rawSecret), false);
  assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), true);

  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);
  fs.writeFileSync(transcript, prefix + lines.slice(4).join('\n') + '\n');
  const retried = await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);

  assert.deepEqual(retried, { changed: 1, failures: 0 });
  assert.equal(fs.readdirSync(quarantineDir).length, 0);
  assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), false);
  assert.equal(readEvents(stateDir)[0].status, 'complete');
  const logDir = path.join(stateDir, 'internal');
  const logText = fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
  const logs = logText.trim().split('\n').map(JSON.parse);
  assert.equal(logText.includes(rawSecret), false);
  assert.equal(logText.includes(transcript), false);
  assert.equal(logText.includes('actual user task'), false);
  assert.equal(logs.filter(item => item.action === 'session_ingest_failed').length, 1);
  const recovered = logs.filter(item => item.action === 'session_ingest_recovered');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].previousCode, 'invalid_json');
  assert.equal(recovered[0].pathHash, JSON.parse(quarantine).pathHash);
  const completed = logs.filter(item => item.action === 'session_ingest_completed');
  assert.deepEqual(completed.map(item => item.failures), [1, 1, 0]);
  assert.equal(completed.at(-1).files, 1);
  assert.equal(completed.at(-1).changed, 1);
});

test('replaying one Codex thread keeps turns recorded from sibling threads of the same session', async () => {
  const stateDir = tempDir();
  const parentId = '01a0c7b0-0000-7000-8000-000000000001';
  const childId = '01a11005-0000-7000-8000-000000000002';
  const parent = path.join(stateDir, `rollout-2026-07-13T01-00-00-${parentId}.jsonl`);
  const child = path.join(stateDir, `rollout-2026-07-13T02-00-00-${childId}.jsonl`);
  const turn = (id, prompt) => [
    { timestamp: '2026-07-13T01:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } },
  ];
  const write = (file, records) => fs.writeFileSync(file, records.map(item => JSON.stringify(item)).join('\n') + '\n');
  write(parent, [{ type: 'session_meta', payload: { id: parentId } }, ...turn('forked-turn', 'parent task'),
    ...turn('after-fork', 'later parent task')]);
  const copiedUnfinished = [
    { timestamp: '2026-07-13T01:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'after-fork' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'later parent task' } },
  ];
  write(child, [{ type: 'session_meta', payload: { session_id: parentId, id: childId, parent_thread_id: parentId } },
    ...turn('forked-turn', 'parent task'), ...copiedUnfinished, ...turn('child-turn', 'child task')]);
  const sources = [{ provider: 'codex', path: parent }, { provider: 'codex', path: child }];
  await onmhj.ingestSessionFiles(cfg(stateDir), sources);
  assert.deepEqual(readEvents(stateDir).map(event => event.turnId).sort(), ['after-fork', 'child-turn', 'forked-turn']);

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  const cursors = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
  for (const entry of Object.values(cursors.files)) entry.parserVersion = 0;
  fs.writeFileSync(cursorFile, JSON.stringify(cursors));
  await onmhj.ingestSessionFiles(cfg(stateDir), sources);
  assert.deepEqual(readEvents(stateDir).map(event => event.turnId).sort(), ['after-fork', 'child-turn', 'forked-turn']);
});

test('an unfinished retry at the end of a transcript keeps the errored turn result', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  fs.writeFileSync(transcript, [
    { type: 'session_meta', payload: { id: 'retry-session' } },
    { timestamp: '2026-07-13T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'original' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } },
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'partial' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null, error: { codex_error_info: 'server_overloaded' } } },
    { timestamp: '2026-07-13T01:00:10.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'retry' } },
    { type: 'event_msg', payload: { type: 'token_count' } },
  ].map(item => JSON.stringify(item)).join('\n') + '\n');
  assert.deepEqual(await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]),
    { changed: 1, failures: 0 });
  const events = readEvents(stateDir);
  assert.deepEqual(events.map(event => [event.turnId, event.status, event.assistantResponse]),
    [['original', 'complete', 'partial']]);
});

function codexTurnRecords(sessionId, turnId, prompt, complete = true) {
  return [
    { type: 'session_meta', payload: { id: sessionId } },
    { timestamp: '2026-07-13T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
    ...(complete ? [{ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done' } }] : []),
  ];
}

function writeRecords(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map(item => JSON.stringify(item)).join('\n') + '\n');
}

test('a truncated copy never downgrades a completed turn, in upsert or replay', async () => {
  const stateDir = tempDir();
  const full = path.join(stateDir, 'full.jsonl');
  const truncated = path.join(stateDir, 'truncated.jsonl');
  writeRecords(full, codexTurnRecords('shared', 'turn', 'task'));
  writeRecords(truncated, codexTurnRecords('shared', 'turn', 'task', false));
  const sources = [{ provider: 'codex', path: full }, { provider: 'codex', path: truncated }];
  await onmhj.ingestSessionFiles(cfg(stateDir), sources);
  assert.deepEqual(readEvents(stateDir).map(event => event.status), ['complete']);

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  const cursors = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
  for (const entry of Object.values(cursors.files)) entry.parserVersion = 0;
  fs.writeFileSync(cursorFile, JSON.stringify(cursors));
  await onmhj.ingestSessionFiles(cfg(stateDir), sources);
  assert.deepEqual(readEvents(stateDir).map(event => [event.status, event.assistantResponse]), [['complete', 'done']]);
});

test('discovery follows compressed and archived Codex rollouts and skips unchanged compressed files',
  { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
    const stateDir = tempDir();
    const codexHome = path.join(stateDir, 'codex');
    const home = path.join(stateDir, 'home');
    fs.mkdirSync(home, { recursive: true });
    await withCodexHome(codexHome, async () => {
      const previousHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const live = path.join(codexHome, 'sessions', '2026', '07', '13', 'rollout-2026-07-13T01-00-00-live.jsonl');
        writeRecords(live, codexTurnRecords('live', 'live-turn', 'live task'));
        const compressed = path.join(codexHome, 'sessions', '2026', '07', '12', 'rollout-2026-07-12T01-00-00-old.jsonl.zst');
        fs.mkdirSync(path.dirname(compressed), { recursive: true });
        fs.writeFileSync(compressed, zlib.zstdCompressSync(Buffer.from(
          codexTurnRecords('old', 'old-turn', 'old task').map(item => JSON.stringify(item)).join('\n') + '\n')));
        writeRecords(path.join(codexHome, 'archived_sessions', 'rollout-2026-07-11T01-00-00-archived.jsonl'),
          codexTurnRecords('archived', 'archived-turn', 'archived task'));
        await onmhj.ingestKnownSessions(cfg(stateDir), true);
        assert.deepEqual(readEvents(stateDir).map(event => event.prompt).sort(), ['archived task', 'live task', 'old task']);

        const compressedLive = live + '.zst';
        fs.writeFileSync(compressedLive, zlib.zstdCompressSync(fs.readFileSync(live)));
        fs.unlinkSync(live);
        await onmhj.ingestKnownSessions(cfg(stateDir));
        const sources = JSON.parse(fs.readFileSync(path.join(stateDir, 'session-ingest', 'sources.json'))).map(item => item.path);
        assert.ok(sources.includes(path.resolve(compressedLive)));
        assert.ok(!sources.includes(path.resolve(live)));

        const opened = [];
        const original = fs.createReadStream;
        fs.createReadStream = (file, ...rest) => { opened.push(String(file)); return original(file, ...rest); };
        try {
          await onmhj.ingestKnownSessions(cfg(stateDir));
        } finally {
          fs.createReadStream = original;
        }
        assert.deepEqual(opened.filter(file => file.endsWith('.zst')), []);

        // A quarantined compressed file is retried even when unchanged, so a transient read error can clear.
        const quarantineDir = path.join(stateDir, 'session-ingest', 'quarantine');
        fs.mkdirSync(quarantineDir, { recursive: true });
        const failed = path.join(quarantineDir, crypto.createHash('sha256').update(path.resolve(compressed)).digest('hex').slice(0, 16) + '.json');
        fs.writeFileSync(failed, JSON.stringify({ affectedDate: '2026-07-12', code: 'session_read_error' }));
        await onmhj.ingestKnownSessions(cfg(stateDir));
        assert.equal(fs.existsSync(failed), false);
      } finally {
        process.env.HOME = previousHome;
      }
    });
  });

async function quarantineMovedTranscript(stateDir, codexHome) {
  const original = path.join(codexHome, 'sessions', '2026', '07', '13', 'rollout-2026-07-13T01-00-00-moved.jsonl');
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), 'utf8').trim().split('\n');
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, lines.slice(0, 4).join('\n') + '\n{"truncated":\n');
  const ingestDir = path.join(stateDir, 'session-ingest');
  fs.mkdirSync(ingestDir, { recursive: true });
  fs.writeFileSync(path.join(ingestDir, 'sources.json'), JSON.stringify([{ provider: 'codex', path: original }]));
  const failed = await onmhj.ingestKnownSessions(cfg(stateDir));
  assert.equal(failed.failures, 1);
  fs.unlinkSync(original);
  return { original, complete: lines.join('\n') + '\n' };
}

function withCodexHome(codexHome, fn) {
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  return Promise.resolve().then(fn).finally(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
}

for (const [name, successor, encode] of [
  ['compressed in place', original => original + '.zst', text => zlib.zstdCompressSync(Buffer.from(text))],
  ['moved to archived_sessions', (original, codexHome) => path.join(codexHome, 'archived_sessions', path.basename(original)),
    text => text],
]) {
  test(`quarantined transcript ${name} replays once from its successor and clears the block`,
    { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
      const stateDir = tempDir();
      const codexHome = path.join(stateDir, 'codex');
      await withCodexHome(codexHome, async () => {
        const { original, complete } = await quarantineMovedTranscript(stateDir, codexHome);
        const target = successor(original, codexHome);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, encode(complete));
        assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), true);

        const result = await onmhj.ingestKnownSessions(cfg(stateDir));
        const ingestDir = path.join(stateDir, 'session-ingest');
        assert.equal(result.failures, 0);
        assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), false);
        assert.deepEqual(fs.readdirSync(path.join(ingestDir, 'quarantine')), []);
        assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(ingestDir, 'cursors.json'))).files),
          [path.resolve(target)]);
        // The vanished live path is replaced by its successor so later ingests keep following it.
        assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ingestDir, 'sources.json'))),
          [{ provider: 'codex', path: path.resolve(target) }]);
        const events = readEvents(stateDir);
        assert.equal(events.length, 1);
        assert.equal(events[0].prompt, 'actual user task');
        assert.equal(events[0].status, 'complete');
      });
    });
}

test('quarantine without a successor keeps blocking, and a failed successor is not re-read until it changes',
  { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
    const stateDir = tempDir();
    const codexHome = path.join(stateDir, 'codex');
    await withCodexHome(codexHome, async () => {
      const { original } = await quarantineMovedTranscript(stateDir, codexHome);
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 1);
      assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), true);

      fs.writeFileSync(original + '.zst', Buffer.from('not zstd data'));
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 1);
      fs.writeFileSync(original + '.zst', zlib.zstdCompressSync(Buffer.from('{"still broken"\n')));
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 1);
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 1);
      assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), true);
      const logDir = path.join(stateDir, 'internal');
      const logs = fs.readdirSync(logDir).flatMap(name => fs.readFileSync(path.join(logDir, name), 'utf8').trim().split('\n'))
        .map(JSON.parse);
      assert.deepEqual(logs.filter(item => item.action === 'session_successor_attempted').map(item => item.code),
        ['session_read_error', 'invalid_json']);
      assert.equal(JSON.stringify(logs).includes(original), false);
    });
  });

test('compressed successor keeps the block when the runtime lacks zstd',
  { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
    const stateDir = tempDir();
    const codexHome = path.join(stateDir, 'codex');
    const original = Object.getOwnPropertyDescriptor(zlib, 'createZstdDecompress');
    await withCodexHome(codexHome, async () => {
      const moved = await quarantineMovedTranscript(stateDir, codexHome);
      fs.writeFileSync(moved.original + '.zst', zlib.zstdCompressSync(Buffer.from(moved.complete)));
      Object.defineProperty(zlib, 'createZstdDecompress', { ...original, value: undefined });
      try {
        assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 1);
      } finally {
        Object.defineProperty(zlib, 'createZstdDecompress', original);
      }
      assert.equal(onmhj.hasSessionFailure(cfg(stateDir), '2026-07-13'), true);
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir))).failures, 0);
    });
  });

test('raw session publish merges multiple dates in one commit without report changes', () => {
  const root = tempDir();
  const stateDir = path.join(root, 'state');
  const repoPath = path.join(root, 'repo');
  const runtime = { ...cfg(stateDir), repoPath };
  initRepo(repoPath);

  const sentinels = {
    daily: path.join(repoPath, 'daily', '2026-07-12.md'),
    report: path.join(repoPath, 'reports', '2026-07-12.md'),
    remoteConfirmation: path.join(repoPath, 'state', 'devices', 'test-device.json'),
    localConfirmation: path.join(stateDir, 'jobs', 'reports', 'confirmed.json'),
  };
  for (const [name, file] of Object.entries(sentinels)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${name}\n`);
  }
  git(repoPath, ['add', '.']);
  git(repoPath, ['commit', '-m', 'test: seed report artifacts']);
  fs.appendFileSync(sentinels.daily, 'user edit\n');

  for (const date of ['2026-07-12', '2026-07-13']) {
    const file = path.join(stateDir, 'events', `${date}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      event: 'AISessionTurn',
      sourceId: `codex:session:${date}`,
      tsUtc: `${date}T01:00:00.000Z`,
      localDate: date,
      deviceId: 'test-device',
      prompt: `task ${date}`,
    }) + '\n');
  }

  const before = Object.fromEntries(Object.entries(sentinels).map(([name, file]) => [name, fs.readFileSync(file, 'utf8')]));
  const result = onmhj.publishSessionEvents(runtime, { noPush: true });
  const committed = git(repoPath, ['show', '--pretty=format:', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort();

  assert.deepEqual(result, { changed: true, dates: 2 });
  assert.deepEqual(committed, [
    'raw/ai-sessions/2026-07-12.jsonl',
    'raw/ai-sessions/2026-07-13.jsonl',
  ]);
  assert.equal(git(repoPath, ['log', '--format=%s', '-1']), 'data(sessions): publish raw AI sessions');
  const commitBody = git(repoPath, ['log', '--format=%B', '-1']);
  assert.match(commitBody, /작업 의도:/);
  assert.match(commitBody, /현재 기기 canonical session 범위 교체/);
  assert.match(commitBody, /다른 기기.*보존/);
  assert.equal(fs.readFileSync(sentinels.daily, 'utf8'), before.daily);
  assert.equal(fs.readFileSync(sentinels.report, 'utf8'), before.report);
  assert.equal(fs.readFileSync(sentinels.remoteConfirmation, 'utf8'), before.remoteConfirmation);
  assert.equal(fs.readFileSync(sentinels.localConfirmation, 'utf8'), before.localConfirmation);
  assert.equal(git(repoPath, ['status', '--short']), 'M daily/2026-07-12.md');
});

test('raw session publish reconciles current-device sessions without touching unrelated events', () => {
  const root = tempDir();
  const stateDir = path.join(root, 'state');
  const repoPath = path.join(root, 'repo');
  const runtime = { ...cfg(stateDir), repoPath };
  initRepo(repoPath);

  const scope = {
    provider: 'claude',
    sessionId: 'reconciled-session',
    deviceId: 'test-device',
  };
  const rawDir = path.join(repoPath, 'raw', 'ai-sessions');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, '2026-07-12.jsonl'), JSON.stringify({
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:reconciled-session:stale-only-turn',
    turnId: 'stale-only-turn',
    tsUtc: '2026-07-12T01:00:00.000Z',
    localDate: '2026-07-12',
    prompt: '<task-notification>stale</task-notification>',
    ...scope,
  }) + '\n');

  const stored = [{
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:reconciled-session:synthetic-turn',
    turnId: 'synthetic-turn',
    tsUtc: '2026-07-13T00:00:00.000Z',
    localDate: '2026-07-13',
    prompt: 'Base directory for this skill: C:\\skill',
    ...scope,
  }, {
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:reconciled-session:old-real-turn',
    turnId: 'old-real-turn',
    tsUtc: '2026-07-13T00:01:00.000Z',
    localDate: '2026-07-13',
    prompt: 'old replay output',
    ...scope,
  }, {
    event: 'AISessionTurn',
    sourceId: 'claude:other-session:keep-current-device',
    provider: 'claude',
    sessionId: 'other-session',
    turnId: 'keep-current-device',
    deviceId: 'test-device',
    tsUtc: '2026-07-13T00:02:00.000Z',
    localDate: '2026-07-13',
    prompt: 'other local session',
  }, {
    event: 'AISessionTurn',
    sourceId: 'claude:reconciled-session:keep-other-device',
    provider: 'claude',
    sessionId: 'reconciled-session',
    turnId: 'keep-other-device',
    deviceId: 'other-device',
    tsUtc: '2026-07-13T00:03:00.000Z',
    localDate: '2026-07-13',
    prompt: 'other device session',
  }, {
    event: 'ManualImport',
    sourceId: 'manual:keep',
    deviceId: 'test-device',
    tsUtc: '2026-07-13T00:04:00.000Z',
    localDate: '2026-07-13',
    prompt: 'manual evidence',
  }, {
    event: 'AISessionTurn',
    source: 'openai-capture',
    sourceId: 'openai:keep-independent-capture',
    turnId: 'keep-independent-capture',
    tsUtc: '2026-07-13T00:04:30.000Z',
    localDate: '2026-07-13',
    prompt: 'independent canonical evidence',
    ...scope,
  }, {
    event: 'GitCommit',
    sourceId: 'git:keep',
    deviceId: 'test-device',
    tsUtc: '2026-07-13T00:05:00.000Z',
    localDate: '2026-07-13',
  }];
  fs.writeFileSync(
    path.join(rawDir, '2026-07-13.jsonl'),
    stored.map(event => JSON.stringify(event)).join('\n') + '\n',
  );
  git(repoPath, ['add', '.']);
  git(repoPath, ['commit', '-m', 'test: seed reconciled raw sessions']);

  const localDir = path.join(stateDir, 'events');
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, '2026-07-13.jsonl'), JSON.stringify({
    event: 'AISessionTurn',
    source: 'claude-transcript',
    sourceId: 'claude:reconciled-session:new-real-turn',
    turnId: 'new-real-turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    localDate: '2026-07-13',
    prompt: 'new canonical task',
    status: 'pending',
    ...scope,
  }) + '\n');

  const cursorFile = path.join(stateDir, 'session-ingest', 'cursors.json');
  fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
  fs.writeFileSync(cursorFile, JSON.stringify({
    version: 6,
    files: {
      'claude-transcript.jsonl': {
        provider: 'claude',
        parserVersion: 13,
        sessionIds: ['reconciled-session'],
      },
    },
  }));

  const result = onmhj.publishSessionEvents(runtime, { noPush: true });

  const published = fs.readFileSync(path.join(rawDir, '2026-07-13.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  assert.deepEqual(result, { changed: true, dates: 2 });
  assert.equal(fs.existsSync(path.join(rawDir, '2026-07-12.jsonl')), false);
  assert.deepEqual(published.map(event => event.sourceId).sort(), [
    'claude:other-session:keep-current-device',
    'claude:reconciled-session:keep-other-device',
    'claude:reconciled-session:new-real-turn',
    'git:keep',
    'manual:keep',
    'openai:keep-independent-capture',
  ]);
});

test('raw session publish stops before touching the repo when quarantine exists', () => {
  const root = tempDir();
  const stateDir = path.join(root, 'state');
  const repoPath = path.join(root, 'repo');
  initRepo(repoPath);
  const quarantine = path.join(stateDir, 'session-ingest', 'quarantine', 'failure.json');
  fs.mkdirSync(path.dirname(quarantine), { recursive: true });
  fs.writeFileSync(quarantine, '{}\n');

  assert.throws(
    () => onmhj.publishSessionEvents({ ...cfg(stateDir), repoPath }, { noPush: true }),
    /unresolved transcript parse failure/,
  );
  assert.equal(git(repoPath, ['status', '--short']), '');
});

test('import normalizes GLM, DeepSeek, and vLLM captures without reasoning or arguments', () => {
  const stateDir = tempDir();
  const configFile = path.join(stateDir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    stateDir,
    timeZone: 'UTC',
    deviceId: 'test-device',
  }));

  childProcess.execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'onmhj.js'),
    'import',
    path.join(__dirname, 'fixtures', 'openai-captures.jsonl'),
  ], { env: { ...process.env, ONMHJ_CONFIG: configFile } });

  const serialized = JSON.stringify(readEvents(stateDir));
  const events = readEvents(stateDir);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(event => event.provider), ['glm', 'deepseek', 'vllm']);
  assert.deepEqual(events[0].toolNames, ['inspect']);
  assert.equal(events[2].assistantResponse, 'vllm answer');
  assert.equal(serialized.includes('private'), false);
  assert.equal(serialized.includes('arguments'), false);
});

test('manual import never truncates supplied work evidence', () => {
  const stateDir = tempDir();
  const configFile = path.join(stateDir, 'config.json');
  const importFile = path.join(stateDir, 'import.jsonl');
  const text = `task-${'t'.repeat(400)}`;
  const legacyPreview = `legacy-${'p'.repeat(400)}`;
  fs.writeFileSync(configFile, JSON.stringify({
    stateDir,
    timeZone: 'UTC',
    deviceId: 'test-device',
  }));
  fs.writeFileSync(importFile, [{
    tsUtc: '2026-07-13T01:00:00.000Z',
    sourceId: 'manual:full-text',
    text,
  }, {
    tsUtc: '2026-07-13T01:00:01.000Z',
    sourceId: 'manual:legacy-preview',
    promptPreview: legacyPreview,
  }].map(JSON.stringify).join('\n') + '\n');

  childProcess.execFileSync(process.execPath, [
    path.join(__dirname, '..', 'bin', 'onmhj.js'),
    'import',
    importFile,
  ], { env: { ...process.env, ONMHJ_CONFIG: configFile } });

  const events = readEvents(stateDir);
  assert.equal(events[0].prompt, text);
  assert.equal(events[1].promptPreview, legacyPreview);
});

test('ingestion drops stale cursors of vanished transcripts but keeps current, quarantined, and live ones', async () => {
  const stateDir = tempDir();
  const transcript = path.join(stateDir, 'codex.jsonl');
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'codex-transcript.jsonl'), transcript);
  const gone = name => path.join(stateDir, 'gone', name);
  const ingestDir = path.join(stateDir, 'session-ingest');
  fs.mkdirSync(path.join(ingestDir, 'quarantine'), { recursive: true });
  const cursor = parserVersion => ({ provider: 'codex', parserVersion, offset: 1, sessionIds: ['s'], state: {} });
  fs.writeFileSync(path.join(ingestDir, 'cursors.json'), JSON.stringify({ files: {
    [gone('stale.jsonl')]: cursor(9),
    [gone('current.jsonl')]: cursor(13),
    [gone('quarantined.jsonl')]: cursor(9),
  } }));
  const quarantine = crypto.createHash('sha256').update(gone('quarantined.jsonl')).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(ingestDir, 'quarantine', quarantine + '.json'), JSON.stringify({ affectedDate: '2026-07-13' }));

  await onmhj.ingestSessionFiles(cfg(stateDir), [{ provider: 'codex', path: transcript }]);

  const files = JSON.parse(fs.readFileSync(path.join(ingestDir, 'cursors.json'), 'utf8')).files;
  assert.deepEqual(Object.keys(files).sort(),
    [gone('current.jsonl'), gone('quarantined.jsonl'), path.resolve(transcript)].sort());
  assert.equal(readEvents(stateDir).length, 1);
});

test('discovery ingests multi-frame DSH sessions as they grow and skips subagent sessions',
  { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
    const stateDir = tempDir();
    await dsh.withSessionHomes(stateDir, async () => {
      const sessions = path.join(stateDir, 'dsh', 'sessions', '--work-repo--');
      const live = path.join(sessions, 'session-a', 'session.v4.jsonl.zstd');
      dsh.appendFrames(live, [dsh.session('session-a'), ...dsh.humanTurn(1, 10, 'msg-1', 'first task', 'first answer')]);
      dsh.appendFrames(path.join(sessions, 'child', 'session.v4.jsonl.zstd'),
        [dsh.session('child', { delegationDepth: 1 }), ...dsh.humanTurn(1, 10, 'child-1', 'delegated', 'child answer')]);
      fs.writeFileSync(path.join(sessions, 'session-a', 'notes.jsonl'), '{"not":"a session"}\n');

      assert.deepEqual(await onmhj.ingestKnownSessions(cfg(stateDir), true), { changed: 1, failures: 0 });
      assert.deepEqual(readEvents(stateDir).map(event => [event.provider, event.source, event.prompt, event.assistantResponse]),
        [['dsh', 'dsh-transcript', 'first task', 'first answer']]);

      // A frame still being written is left for the next run instead of failing the file.
      dsh.appendFrames(live, dsh.humanTurn(2, 100, 'msg-2', 'second task', 'second answer'));
      const partial = zlib.zstdCompressSync(Buffer.from(JSON.stringify(dsh.userMessage(200, 'msg-3', 'third')) + '\n'));
      fs.appendFileSync(live, partial.subarray(0, partial.length - 2));
      assert.deepEqual(await onmhj.ingestKnownSessions(cfg(stateDir), true), { changed: 1, failures: 0 });
      assert.deepEqual(readEvents(stateDir).map(event => event.prompt), ['first task', 'second task']);
      assert.deepEqual(await onmhj.ingestKnownSessions(cfg(stateDir), true), { changed: 0, failures: 0 });
    });
  });

test('an unreadable DSH session is quarantined for its date',
  { skip: typeof zlib.zstdCompressSync !== 'function' }, async () => {
    const stateDir = tempDir();
    await dsh.withSessionHomes(stateDir, async () => {
      const file = path.join(stateDir, 'dsh', 'sessions', 'ws', 'broken', 'session.v4.jsonl.zstd');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'not zstd data');
      assert.equal((await onmhj.ingestKnownSessions(cfg(stateDir), true)).failures, 1);
    });
  });
