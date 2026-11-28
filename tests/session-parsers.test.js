const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  normalizeOpenAIExchange,
  parseClaudeRecord,
  parseCodexRecord,
  parseDshRecord,
} = require('../bin/session-parsers');
const dsh = require('./dsh-records');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
}

function parse(records, parseRecord) {
  let state = {};
  const events = [];
  for (const record of records) {
    const result = parseRecord(record, state);
    state = result.state;
    events.push(...result.events);
  }
  return { events, state };
}

function codexUserItem(content, turnId = 'item-turn') {
  return { type: 'event_msg', payload: {
    type: 'item_completed', turn_id: turnId, item: { type: 'UserMessage', content },
  } };
}

test('Codex completed user items recover text and image-only requests', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'item-turn' } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };
  for (const [content, prompt] of [
    [[{ type: 'text', text: 'inspect these images' }, { type: 'local_image', path: 'private.png' }], 'inspect these images'],
    [[{ type: 'image', image_url: 'https://docs.onmhj.dev/image.png' }], '[image]'],
    [[{ type: 'local_image', path: 'private.png' }], '[image]'],
  ]) {
    const { events } = parse([start, codexUserItem(content), finish], parseCodexRecord);
    assert.equal(events.length, 1);
    assert.equal(events[0].turnId, 'item-turn');
    assert.equal(events[0].prompt, prompt);
    assert.equal(events[0].assistantResponse, 'answer');
  }
  const continuation = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'continuation' } };
  const { events } = parse([start, codexUserItem([{ type: 'text', text: 'continued request' }]), continuation, finish], parseCodexRecord);
  assert.equal(events[0].turnId, 'item-turn');
  assert.equal(events[0].prompt, 'continued request');
});

test('Codex canonical prompts take precedence over completed user items in either order', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'item-turn' } };
  const item = codexUserItem([{ type: 'text', text: 'fallback' }]);
  const human = { type: 'event_msg', payload: { type: 'user_message', message: 'canonical' } };
  const linked = { type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'linked' }],
    internal_chat_message_metadata_passthrough: { turn_id: 'item-turn' },
  } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };
  for (const [records, prompt] of [
    [[item, human], 'canonical'], [[human, item], 'canonical'],
    [[item, linked], 'linked'], [[linked, item], 'linked'],
    [[item, human, linked], 'canonical'],
  ]) {
    assert.equal(parse([start, ...records, finish], parseCodexRecord).events[0].prompt, prompt);
  }
});

test('Codex completed user items require a matching active turn', () => {
  const item = codexUserItem([{ type: 'text', text: 'other request' }], 'other');
  assert.deepEqual(parse([item], parseCodexRecord).events, []);
  assert.throws(() => parse([
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'item-turn' } }, item,
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } },
  ], parseCodexRecord), /codex_missing_user_message/);
});

test('Codex completed user items reject malformed content without exposing it', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'item-turn' } };
  for (const content of ['secret', [{ type: 'text', text: 42 }], [null], [{ type: 'unknown', text: 'secret' }]]) {
    assert.throws(() => parse([start, codexUserItem(content)], parseCodexRecord),
      err => err.code === 'codex_invalid_user_message' && !err.message.includes('secret'));
  }
});

test('Codex continuation completes the unfinished human turn with its original identity', () => {
  const records = [
    { type: 'event_msg', timestamp: '2026-09-03T12:54:00Z', payload: { type: 'task_started', turn_id: 'original' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'continuation' } },
    { type: 'event_msg', payload: { type: 'token_count' } },
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } },
  ];
  const { events } = parse(records, parseCodexRecord);
  assert.equal(events.length, 1);
  assert.equal(events[0].turnId, 'original');
  assert.equal(events[0].prompt, 'human request');
  assert.equal(events[0].tsUtc, '2026-09-03T12:54:00Z');
  assert.equal(events[0].assistantResponse, 'answer');
  const fallback = records.slice(0, -1).concat([
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'current answer' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
  assert.equal(parse(fallback, parseCodexRecord).events[0].assistantResponse, 'current answer');
  const unanswered = records.slice(0, 2).concat([
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'earlier answer' } },
    records[2], records[3], { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
  assert.equal(parse(unanswered, parseCodexRecord).events[0].status, 'pending');
  records.splice(3, 0, { type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'new request' }],
    internal_chat_message_metadata_passthrough: { turn_id: 'continuation' },
  } });
  const replacement = parse(records, parseCodexRecord).events[0];
  assert.equal(replacement.turnId, 'continuation');
  assert.equal(replacement.prompt, 'new request');
});

test('Codex heartbeat tool envelopes are internal but arbitrary tool output is not', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'heartbeat' } };
  const trigger = { type: 'response_item', payload: {
    type: 'function_call_output', namespace: 'codex_app', name: 'automation_update',
    output: '<heartbeat>\n<automation_id>test</automation_id>\n</heartbeat>',
  } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'status' } };
  assert.deepEqual(parse([start, trigger, finish], parseCodexRecord).events, []);
  const human = { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } };
  assert.equal(parse([start, human, trigger, finish], parseCodexRecord).events[0].prompt, 'human request');
  trigger.payload.namespace = 'unrelated';
  assert.throws(() => parse([start, trigger, finish], parseCodexRecord), /codex_missing_user_message/);
});

test('Codex parser emits one canonical completed turn', () => {
  const { events } = parse(fixture('codex-transcript.jsonl'), parseCodexRecord);

  assert.deepEqual(events, [{
    provider: 'codex',
    sessionId: 'codex-session-1',
    turnId: 'turn-1',
    tsUtc: '2026-07-13T01:00:01.000Z',
    cwd: 'D:\\work\\repo',
    prompt: 'actual user task',
    assistantResponse: 'completed answer',
    status: 'complete',
  }]);
});

test('answerless Codex completion preserves the prompt as pending', () => {
  const { events } = parse([{
    type: 'session_meta',
    payload: { session_id: 'codex-session', cwd: 'D:\\work\\repo' },
  }, {
    type: 'event_msg',
    timestamp: '2026-07-13T01:00:00.000Z',
    payload: { type: 'task_started', turn_id: 'answerless-turn' },
  }, {
    type: 'event_msg',
    payload: { type: 'user_message', message: 'human task without a final answer' },
  }, {
    type: 'event_msg',
    payload: { type: 'task_complete', last_agent_message: '' },
  }], parseCodexRecord);

  assert.deepEqual(events, [{
    provider: 'codex',
    sessionId: 'codex-session',
    turnId: 'answerless-turn',
    tsUtc: '2026-07-13T01:00:00.000Z',
    cwd: 'D:\\work\\repo',
    prompt: 'human task without a final answer',
    status: 'pending',
  }]);
});

test('Codex parser skips a known injected context-only turn', () => {
  const { events, state } = parse([
    {
      type: 'event_msg',
      timestamp: '2026-07-13T01:00:00.000Z',
      payload: { type: 'task_started', turn_id: 'internal-context' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '<recommended_plugins>internal</recommended_plugins>' },
          { type: 'input_text', text: '# AGENTS.md instructions\ninternal' },
          { type: 'input_text', text: '<environment_context>internal</environment_context>' },
        ],
      },
    },
    {
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: 'internal result' },
    },
  ], parseCodexRecord);

  assert.deepEqual(events, []);
  assert.equal(state.turn, undefined);
});

test('Codex parser skips a prompt-less inter-agent turn', () => {
  const { events, state } = parse([
    {
      type: 'event_msg',
      timestamp: '2026-07-13T01:00:00.000Z',
      payload: { type: 'task_started', turn_id: 'inter-agent' },
    },
    { type: 'inter_agent_communication_metadata', payload: {} },
    {
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: 'internal result' },
    },
  ], parseCodexRecord);

  assert.deepEqual(events, []);
  assert.equal(state.turn, undefined);
});

test('Codex forked subagent transcripts retain their source across inherited parent metadata', () => {
  const parent = { type: 'session_meta', payload: { id: 'parent', thread_source: 'user' } };
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } };
  const activity = { type: 'event_msg', payload: { type: 'token_count' } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };
  for (const source of [{ thread_source: 'subagent' },
    { source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } }]) {
    const child = { type: 'session_meta', payload: { id: 'child', ...source } };
    assert.deepEqual(parse([child, parent, start, activity, finish], parseCodexRecord).events, []);
    const human = { type: 'event_msg', payload: { type: 'user_message', message: 'preserved human task' } };
    assert.equal(parse([child, parent, start, human, finish], parseCodexRecord).events[0].prompt,
      'preserved human task');
    assert.throws(() => parse([parent, child, start, activity, finish], parseCodexRecord),
      err => err.code === 'codex_missing_user_message');
  }
});

test('Codex parser skips a compaction-only turn', () => {
  const { events, state } = parse([
    {
      type: 'event_msg',
      timestamp: '2026-07-13T01:00:00.000Z',
      payload: { type: 'task_started', turn_id: 'compaction' },
    },
    { type: 'compacted', payload: {} },
    { type: 'event_msg', payload: { type: 'token_count' } },
    { type: 'event_msg', payload: { type: 'context_compacted' } },
    {
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: 'compacted context' },
    },
  ], parseCodexRecord);

  assert.deepEqual(events, []);
  assert.equal(state.turn, undefined);
});

test('Codex parser skips an empty prompt-less no-op turn', () => {
  const { events, state } = parse([
    {
      type: 'event_msg',
      timestamp: '2026-03-15T14:55:17.000Z',
      payload: { type: 'task_started', turn_id: 'empty-no-op' },
    },
    {
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: '' },
    },
  ], parseCodexRecord);

  assert.deepEqual(events, []);
  assert.equal(state.turn, undefined);
});

test('Codex parser rejects an unknown prompt-less turn', () => {
  assert.throws(
    () => parse([
      {
        type: 'event_msg',
        timestamp: '2026-07-13T01:00:00.000Z',
        payload: { type: 'task_started', turn_id: 'unknown' },
      },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'unknown injected record' }],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: 'unknown result' },
      },
    ], parseCodexRecord),
    err => err.code === 'codex_missing_user_message',
  );
});

function codexDelegation(turnId, input) {
  return { type: 'response_item', payload: {
    type: 'function_call_output', name: 'send_message_to_thread', namespace: 'codex_app',
    output: `<codex_delegation>\n  <source_thread_id>source</source_thread_id>\n  <input>${input}</input>\n</codex_delegation>`,
    internal_chat_message_metadata_passthrough: { turn_id: turnId },
  } };
}

test('Codex cross-thread delegation input becomes the prompt of a prompt-less turn', () => {
  const start = { type: 'event_msg', timestamp: '2026-10-07T02:58:40Z', payload: { type: 'task_started', turn_id: 'delegated' } };
  const work = { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec' } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done' } };
  const { events } = parse([
    start,
    { type: 'turn_context', payload: { turn_id: 'delegated' } },
    codexDelegation('delegated', ' run &lt;headless&gt; QA &amp; report '),
    work,
    codexDelegation('delegated', 'later steering'),
    finish,
  ], parseCodexRecord);
  assert.equal(events.length, 1);
  assert.equal(events[0].turnId, 'delegated');
  assert.equal(events[0].prompt, 'run <headless> QA & report');
  assert.equal(events[0].assistantResponse, 'done');

  const human = { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } };
  assert.equal(parse([start, human, codexDelegation('delegated', 'ignored'), finish], parseCodexRecord).events[0].prompt,
    'human request');
  assert.throws(() => parse([start, codexDelegation('other-turn', 'unlinked'), work, finish], parseCodexRecord),
    err => err.code === 'codex_missing_user_message');
  const malformed = codexDelegation('delegated', 'x');
  malformed.payload.output = '<codex_delegation><source_thread_id>s</source_thread_id></codex_delegation>';
  assert.throws(() => parse([start, malformed, finish], parseCodexRecord),
    err => err.code === 'codex_invalid_delegation');
  const unlinkedMalformed = { ...malformed, payload: { ...malformed.payload,
    internal_chat_message_metadata_passthrough: { turn_id: 'other-turn' } } };
  assert.equal(parse([start, unlinkedMalformed, human, finish], parseCodexRecord).events[0].prompt, 'human request');
  const twoInputs = codexDelegation('delegated', 'first</input><input>second');
  assert.equal(parse([start, twoInputs, finish], parseCodexRecord).events[0].prompt, 'first');
  const subagent = { type: 'session_meta', payload: { id: 'child', thread_source: 'subagent' } };
  assert.deepEqual(parse([subagent, start, codexDelegation('delegated', 'internal'), work, finish], parseCodexRecord).events, []);
  const otherTool = codexDelegation('delegated', 'not a delegation');
  otherTool.payload.name = 'automation_update';
  assert.throws(() => parse([start, otherTool, work, finish], parseCodexRecord),
    err => err.code === 'codex_missing_user_message');
});

test('Codex prompt-less retries after an errored turn continue the original human turn', () => {
  const overloaded = { message: 'Selected model is at capacity.', codex_error_info: 'server_overloaded' };
  const started = (id, ts) => ({ type: 'event_msg', timestamp: ts, payload: { type: 'task_started', turn_id: id } });
  const failed = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null, error: overloaded } };
  const activity = { type: 'event_msg', payload: { type: 'token_count' } };
  const human = [
    started('original', '2026-10-05T04:48:07Z'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'human request' } },
    { type: 'event_msg', payload: { type: 'agent_message', phase: 'final_answer', message: 'partial' } },
    failed,
  ];
  const retry = [{ type: 'event_msg', payload: { type: 'thread_settings_applied' } }, started('retry', '2026-10-05T05:01:50Z'),
    activity];
  const internalRetry = [started('internal-retry'), { type: 'inter_agent_communication_metadata', payload: {} }, failed];

  const empty = parse([...human, ...retry, failed], parseCodexRecord).events;
  assert.equal(empty.length, 2);
  assert.deepEqual(empty.map(event => [event.turnId, event.prompt, event.tsUtc]),
    [['original', 'human request', '2026-10-05T04:48:07Z'], ['original', 'human request', '2026-10-05T04:48:07Z']]);

  const chained = parse([...human, ...internalRetry, ...retry,
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'recovered answer' } }], parseCodexRecord);
  assert.equal(chained.events.at(-1).turnId, 'original');
  assert.equal(chained.events.at(-1).assistantResponse, 'recovered answer');
  assert.equal(chained.state.retryTurn, undefined);

  const succeeded = human.slice(0, -1).concat([{ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'ok' } }]);
  assert.throws(() => parse([...succeeded, ...retry, failed], parseCodexRecord),
    err => err.code === 'codex_missing_user_message');
  assert.throws(() => parse([...retry, failed], parseCodexRecord), err => err.code === 'codex_missing_user_message');
  const silentRetry = parse([...human, ...retry, failed], parseCodexRecord).events.at(-1);
  assert.equal(silentRetry.status, 'complete');
  assert.equal(silentRetry.assistantResponse, 'partial');
  const humanFollowUp = { type: 'event_msg', payload: { type: 'user_message', message: 'new request' } };
  const followed = parse([...human, humanFollowUp], parseCodexRecord);
  assert.equal(followed.state.retryTurn, undefined);
});

test('legacy Codex rollouts take the first metadata-less user item as the prompt', () => {
  const meta = version => ({ type: 'session_meta', payload: { id: 'legacy', cli_version: version } });
  const start = { type: 'event_msg', timestamp: '2026-03-19T08:00:00Z', payload: { type: 'task_started', turn_id: 'turn' } };
  const user = (...texts) => ({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: texts.map(text => (text === '<image>' ? { type: 'input_image' } : { type: 'input_text', text })) } });
  const work = { type: 'response_item', payload: { type: 'reasoning' } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };

  const plain = parse([meta('0.116.0'), start, user('<environment_context>\n  <cwd>/x</cwd>'), user('real question'),
    work, user('follow-up'), finish], parseCodexRecord).events;
  assert.deepEqual(plain.map(event => [event.prompt, event.assistantResponse]), [['real question', 'answer']]);

  const wrapped = parse([meta('0.142.0'), start, user('<turn_aborted> The user interrupted'),
    user('<image name=[Image #1]>', '<image>', '</image>', '[Image #1] what is this?'), work, finish], parseCodexRecord).events;
  assert.equal(wrapped[0].prompt, '[Image #1] what is this?');
  const imageOnly = parse([meta('0.133.0'), start, user('<image name=[Image #1]>', '<image>', '</image>'), work, finish],
    parseCodexRecord).events;
  assert.equal(imageOnly[0].prompt, '[image]');

  const linked = { type: 'response_item', payload: { type: 'message', role: 'user',
    content: [{ type: 'input_text', text: 'linked prompt' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn' } } };
  assert.equal(parse([meta('0.142.0'), start, user('plain first'), linked, work, finish], parseCodexRecord).events[0].prompt,
    'linked prompt');

  for (const version of ['0.142.3', '0.162.0-alpha.17.2', undefined, 'not-a-version']) {
    const records = [version === undefined ? { type: 'session_meta', payload: { id: 'modern' } } : meta(version),
      start, user('unknown injected record'), work, finish];
    assert.throws(() => parse(records, parseCodexRecord), err => err.code === 'codex_missing_user_message', String(version));
  }
});

test('Codex parser recovers metadata-linked response users and preserves legacy prompts', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };
  const response = content => ({
    type: 'response_item',
    payload: {
      type: 'message', role: 'user', content,
      internal_chat_message_metadata_passthrough: { turn_id: 'turn' },
    },
  });
  for (const [content, expected] of [
    [[{ type: 'input_text', text: 'actual task' }], 'actual task'],
    [[{ type: 'input_text', text: '<environment_context>injected</environment_context>' },
      { type: 'input_image', image_url: 'private image' },
      { type: 'input_text', text: 'describe this' }], 'describe this'],
    [[{ type: 'input_image', image_url: 'private image' }], '[image]'],
  ]) {
    const { events } = parse([start, response(content), finish], parseCodexRecord);
    assert.equal(events.length, 1);
    assert.equal(events[0].prompt, expected);
    assert.equal(events[0].assistantResponse, 'answer');
  }
  const legacy = { type: 'event_msg', payload: { type: 'user_message', message: 'legacy prompt' } };
  for (const middle of [[legacy, response([{ type: 'input_text', text: 'duplicate' }])],
    [response([{ type: 'input_text', text: 'duplicate' }]), legacy]]) {
    assert.equal(parse([start, ...middle, finish], parseCodexRecord).events[0].prompt, 'legacy prompt');
  }
  const mismatched = response([{ type: 'input_text', text: 'unrelated turn' }]);
  mismatched.payload.internal_chat_message_metadata_passthrough.turn_id = 'other';
  assert.throws(() => parse([start, mismatched, finish], parseCodexRecord),
    err => err.code === 'codex_missing_user_message');
  assert.throws(() => parse([start, response([{ type: 'unknown', text: 'private' }]), finish], parseCodexRecord),
    err => err.code === 'codex_invalid_user_message');
});

test('Codex model-switch continuation is internal without discarding a human prompt', () => {
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } };
  const modelSwitch = {
    type: 'response_item',
    payload: { type: 'message', role: 'developer', content: [
      { type: 'input_text', text: '<model_switch>continue with the new model</model_switch>' },
    ] },
  };
  const finish = { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'answer' } };
  assert.deepEqual(parse([start, modelSwitch, finish], parseCodexRecord).events, []);
  const human = { type: 'event_msg', payload: { type: 'user_message', message: 'human task' } };
  assert.equal(parse([start, human, modelSwitch, finish], parseCodexRecord).events[0].prompt, 'human task');
  modelSwitch.payload.content[0].text = 'unknown developer instruction';
  assert.throws(() => parse([start, modelSwitch, finish], parseCodexRecord),
    err => err.code === 'codex_missing_user_message');
});

test('Claude parser ignores tool-result users and emits one human turn', () => {
  const { events } = parse(fixture('claude-transcript.jsonl'), parseClaudeRecord);

  assert.deepEqual(events, [{
    provider: 'claude',
    sessionId: 'claude-session-1',
    turnId: 'user-1',
    tsUtc: '2026-07-13T02:00:00.000Z',
    cwd: 'D:\\work\\repo',
    prompt: 'actual claude task',
    assistantResponse: 'claude final answer',
    status: 'complete',
  }]);
});

test('Claude parser preserves a human turn across known internal user records', () => {
  const internalRecords = [{
    type: 'user',
    isMeta: true,
    sourceToolUseID: 'tool-1',
    sessionId: 'claude-session',
    uuid: 'skill-injection',
    message: { content: [{ type: 'text', text: 'Base directory for this skill: C:\\skill' }] },
  }, {
    type: 'user',
    sessionId: 'claude-session',
    uuid: 'legacy-skill-injection',
    message: { content: 'Base directory for this skill: C:\\legacy-skill' },
  }, {
    type: 'user',
    sessionId: 'claude-session',
    uuid: 'task-notification',
    message: { content: '<task-notification>background task completed</task-notification>' },
  }, {
    type: 'user',
    sessionId: 'claude-session',
    uuid: 'compaction',
    message: { content: 'This session is being continued from a previous conversation that ran out of context. Summary follows.' },
  }, {
    type: 'user',
    sessionId: 'claude-session',
    uuid: 'malformed-tool',
    message: { content: 'Your tool call was malformed and could not be parsed. Retry it.' },
  }, {
    type: 'user',
    sessionId: 'claude-session',
    uuid: 'interrupted',
    message: { content: '[Request interrupted by user]' },
  }];

  for (const internal of internalRecords) {
    const { events } = parse([{
      type: 'user',
      sessionId: 'claude-session',
      uuid: 'human-turn',
      timestamp: '2026-07-13T02:00:00.000Z',
      cwd: 'D:\\work\\repo',
      message: { content: 'actual human task' },
    }, internal, {
      type: 'assistant',
      message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'actual final answer' }],
      },
    }], parseClaudeRecord);

    assert.equal(events.length, 1, internal.uuid);
    assert.equal(events[0].prompt, 'actual human task', internal.uuid);
    assert.equal(events[0].assistantResponse, 'actual final answer', internal.uuid);
  }
});

test('Claude command envelopes clear an unfinished human turn', () => {
  for (const content of [
    '<command-name>/model</command-name><command-message>model</command-message>',
    '<local-command-stdout>changed model</local-command-stdout>',
  ]) {
    const { events, state } = parse([{
      type: 'user',
      sessionId: 'claude-session',
      uuid: 'unfinished-human-turn',
      timestamp: '2026-07-13T02:00:00.000Z',
      message: { content: 'unfinished human task' },
    }, {
      type: 'user',
      sessionId: 'claude-session',
      uuid: 'command-envelope',
      message: { content },
    }, {
      type: 'assistant',
      message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'command response' }],
      },
    }], parseClaudeRecord);

    assert.deepEqual(events, []);
    assert.equal(state.turn, undefined);
  }
});

test('Claude parser rejects an unclassified user content shape', () => {
  for (const content of [
    [{ type: 'protocol', value: 'unknown' }],
    [{ type: 'text', text: 'apparently human text' }, { type: 'protocol', value: 'unknown' }],
  ]) {
    assert.throws(
      () => parseClaudeRecord({
        type: 'user',
        sessionId: 'claude-session',
        uuid: 'unknown-shape',
        message: { content },
      }),
      err => err.code === 'claude_unclassified_user_message',
    );
  }
});

test('relevant malformed shapes fail without content in the error', () => {
  const secret = 'private prompt body';
  assert.throws(
    () => parseCodexRecord({ type: 'event_msg', payload: { type: 'user_message', message: { secret } } }, {}),
    err => err.code === 'codex_invalid_user_message' && !err.message.includes(secret),
  );
  assert.throws(
    () => parseClaudeRecord({ type: 'assistant', message: { content: secret } }, { turn: { prompt: 'x' } }),
    err => err.code === 'claude_invalid_assistant_message' && !err.message.includes(secret),
  );
});

test('DSH parser emits the human prompt with the final answer of each turn', () => {
  const { events, state } = parse([
    dsh.session('session-a'),
    ...dsh.humanTurn(1, 10, 'msg-1', 'first task', 'first answer'),
    ...dsh.humanTurn(2, 100, 'msg-2', 'second task', 'second answer'),
  ], parseDshRecord);
  assert.deepEqual(events, [
    { provider: 'dsh', sessionId: 'session-a', turnId: 'msg-1', tsUtc: '2026-07-13T01:00:10.000Z', cwd: '/work/repo',
      prompt: 'first task', status: 'complete', assistantResponse: 'first answer' },
    { provider: 'dsh', sessionId: 'session-a', turnId: 'msg-2', tsUtc: '2026-07-13T01:01:40.000Z', cwd: '/work/repo',
      prompt: 'second task', status: 'complete', assistantResponse: 'second answer' },
  ]);
  assert.equal(state.turn, undefined);
  assert.equal(JSON.stringify(events).includes('private reasoning'), false);
});

test('DSH parser joins steering prompts and keeps an unfinished turn pending', () => {
  const { events, state } = parse([
    dsh.session('session-a'),
    { type: 'turn/start', time: dsh.at(10), data: { turn: 1 } },
    dsh.userMessage(10, 'msg-1', 'start task'),
    dsh.userMessage(20, 'msg-2', 'also check tests'),
    dsh.assistantMessage(25, [{ type: 'text', text: 'partial' }]),
  ], parseDshRecord);
  assert.deepEqual(events, []);
  assert.equal(state.turn.turnId, 'msg-1');
  assert.equal(state.turn.prompt, 'start task\n\nalso check tests');
});

test('DSH prompt-less turns extend the last human turn and are otherwise dropped', () => {
  const { events } = parse([
    dsh.session('session-a'),
    ...dsh.turn(1, 0, [dsh.userMessage(1, 'internal', 'scheduled reminder', 'goal'),
      dsh.assistantMessage(2, [{ type: 'text', text: 'orphan' }])]),
    ...dsh.humanTurn(2, 10, 'msg-1', 'delegate work', 'waiting for subagents'),
    ...dsh.turn(3, 60, [dsh.userMessage(60, 'settled', 'subagent result', 'subagent-settled'),
      dsh.assistantMessage(61, [{ type: 'text', text: 'final summary' }])]),
  ], parseDshRecord);
  assert.deepEqual(events.map(event => [event.turnId, event.assistantResponse]), [
    ['msg-1', 'waiting for subagents'],
    ['msg-1', 'waiting for subagents\n\nfinal summary'],
  ]);
});

test('DSH parser skips subagent sessions and records copied into a fork', () => {
  const subagent = parse([
    dsh.session('child', { delegationDepth: 1 }),
    ...dsh.humanTurn(1, 10, 'msg-1', 'delegated task', 'child answer'),
  ], parseDshRecord);
  assert.deepEqual(subagent.events, []);

  const fork = parse([
    dsh.session('fork', { isSeeded: true, createdAt: dsh.at(50) }),
    ...dsh.humanTurn(1, 10, 'parent-msg', 'parent task', 'parent answer'),
    { type: 'session/end-seed', time: dsh.at(50), data: {} },
    ...dsh.humanTurn(2, 60, 'fork-msg', 'fork task', 'fork answer'),
  ], parseDshRecord);
  assert.deepEqual(fork.events.map(event => event.turnId), ['fork-msg']);
});

test('DSH parser rejects unknown session versions and malformed messages without content', () => {
  const secret = 'private prompt body';
  assert.throws(() => parseDshRecord(dsh.session('a', { version: 5 }), {}), err => err.code === 'dsh_unsupported_version');
  const state = parse([dsh.session('a'), { type: 'turn/start', time: dsh.at(0), data: { turn: 1 } }], parseDshRecord).state;
  assert.throws(
    () => parseDshRecord({ type: 'user/message', time: dsh.at(1), data: { content: secret, source: { kind: 'user' }, id: 'x' } }, state),
    err => err.code === 'dsh_invalid_user_message' && !err.message.includes(secret),
  );
  assert.throws(
    () => parseDshRecord({ type: 'user/message', time: dsh.at(1), data: { content: [{ type: 'text', text: secret }], source: { kind: 'user' } } }, state),
    err => err.code === 'dsh_missing_user_message_id',
  );
  assert.throws(
    () => parseDshRecord({ type: 'assistant/message', time: dsh.at(1), data: { message: { content: secret } } }, state),
    err => err.code === 'dsh_invalid_assistant_message' && !err.message.includes(secret),
  );
  assert.throws(() => parseDshRecord({ type: 'turn/start', data: {} }, state), err => err.code === 'dsh_invalid_timestamp');
});

test('OpenAI-compatible parser accepts provider reasoning aliases without retaining them', () => {
  for (const reasoningField of ['reasoning_content', 'reasoning']) {
    const event = normalizeOpenAIExchange({
      provider: reasoningField === 'reasoning' ? 'vllm' : 'glm',
      tsUtc: '2026-07-13T03:00:00.000Z',
      cwd: 'D:\\work\\repo',
      request: { model: 'model', messages: [{ role: 'user', content: 'api task' }] },
      response: {
        id: `response-${reasoningField}`,
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'api answer', [reasoningField]: 'private reasoning' },
        }],
      },
    });

    assert.equal(event.prompt, 'api task');
    assert.equal(event.assistantResponse, 'api answer');
    assert.equal(Object.hasOwn(event, reasoningField), false);
  }
});

test('OpenAI-compatible parser accepts string and object tool arguments', () => {
  for (const args of ['{"value":1}', { value: 1 }]) {
    const event = normalizeOpenAIExchange({
      provider: 'compatible',
      request: { messages: [{ role: 'user', content: 'use tool' }] },
      response: {
        id: typeof args === 'string' ? 'string-args' : 'object-args',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: '',
            tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'inspect', arguments: args } }],
          },
        }],
      },
    });
    assert.deepEqual(event.toolNames, ['inspect']);
  }
});

test('OpenAI-compatible parser rejects raw DSML and empty tool-call results', () => {
  const capture = toolCalls => ({
    request: { messages: [{ role: 'user', content: 'use tool' }] },
    response: {
      id: 'bad-tool',
      choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: toolCalls } }],
    },
  });

  assert.throws(
    () => normalizeOpenAIExchange(capture([{ function: { name: 'inspect', arguments: '<｜DSML｜tool_calls>' } }])),
    err => err.code === 'openai_invalid_tool_arguments',
  );
  assert.throws(
    () => normalizeOpenAIExchange(capture([])),
    err => err.code === 'openai_missing_tool_calls',
  );
});
