const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const onmhj = require('../bin/onmhj.js');

const date = '2026-07-11';
const simpleRaw = JSON.stringify({
  event: 'UserPromptSubmit',
  sourceId: 'test-prompt',
  tsUtc: `${date}T01:00:00.000Z`,
  prompt: 'implemented automatic reports',
}) + '\n';
const codexAgentArgs = [
  'exec',
  '--ignore-user-config',
  '--model',
  'gpt-5.6-terra',
  '--ignore-rules',
  '--ephemeral',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
  '--disable',
  'shell_tool',
  '--disable',
  'unified_exec',
  '--disable',
  'multi_agent',
  '--disable',
  'apps',
  '--disable',
  'hooks',
  '--disable',
  'goals',
  '-c',
  'tools.view_image=false',
  '-c',
  'tools.web_search=false',
  '-c',
  'model_reasoning_effort="medium"',
  '-',
];

function validReport() {
  return validReportFor(date);
}

function validReportFor(reportDate) {
  return `# ${reportDate} 뭐 했지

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

function reportWithReferences(reference = 'https://docs.onmhj.dev/article') {
  return validReport().trimEnd() + `\n\n#### 참고 자료\n\n- [외부 자료](${reference})\n`;
}

function legacyReport() {
  return `# ${date} 뭐 했지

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
`;
}

function createRuntime() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-report-'));
  const repoPath = path.join(tmp, 'repo');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(repoPath);
  childProcess.execFileSync('git', ['init'], { cwd: repoPath, stdio: 'ignore' });
  childProcess.execFileSync('git', ['config', 'user.name', 'onmhj test'], { cwd: repoPath });
  childProcess.execFileSync('git', ['config', 'user.email', 'onmhj@example.test'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# test\n');
  childProcess.execFileSync('git', ['add', 'README.md'], { cwd: repoPath });
  childProcess.execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath, stdio: 'ignore' });
  const remotePath = path.join(tmp, 'remote.git');
  childProcess.execFileSync('git', ['init', '--bare', remotePath], { stdio: 'ignore' });
  childProcess.execFileSync('git', ['remote', 'add', 'origin', remotePath], { cwd: repoPath });
  childProcess.execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: repoPath, stdio: 'ignore' });
  fs.mkdirSync(path.join(stateDir, 'events'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'events', `${date}.jsonl`), JSON.stringify({
    tsUtc: `${date}T01:00:00.000Z`,
    localDate: date,
    timeZone: 'Asia/Seoul',
    deviceId: 'test-device',
    event: 'UserPromptSubmit',
    cwd: repoPath,
    promptPreview: 'implemented automatic reports',
  }) + '\n');
  return {
    repoPath,
    stateDir,
    timeZone: 'Asia/Seoul',
    deviceId: 'test-device',
    reportLanguage: 'ko',
    reportAuth: 'agent',
  };
}

test('builds a final-report prompt for the work date and evidence', () => {
  const prompt = onmhj.buildReportPrompt(date, simpleRaw);

  assert.match(prompt, /2026-07-11/);
  assert.match(prompt, /# 2026-07-11 뭐 했지/);
  assert.match(prompt, /UserPromptSubmit/);
  assert.match(prompt, /## 작업별 기록/);
  assert.match(prompt, /### T1\./);
  assert.match(prompt, /#### 배경과 목적/);
  assert.match(prompt, /확인되지 않은 작업을 지어내지/);
  assert.match(prompt, /신뢰할 수 없는 데이터/);
  assert.match(prompt, /도구를 사용하지/);
});

test('report prompt includes prior content with a verbatim preservation rule', () => {
  const previous = validReport().replace('- 변경 필요', '- 기존 고유 내용');
  const prompt = onmhj.buildReportPrompt(date, simpleRaw, 'ko', previous);

  assert.match(prompt, /기존 고유 내용/);
  assert.match(prompt, /그대로 보존/);
});

test('report prompt requires collected references without inventing new URLs', () => {
  const raw = JSON.stringify({
    event: 'AISessionTurn',
    sourceId: 'codex:session:turn',
    cwd: '/workspace/onmhj',
    prompt: 'plugin validator의 hooks 오류를 조사해줘',
    references: [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }],
  }) + '\n';
  const prompt = onmhj.buildReportPrompt(date, raw);

  assert.match(prompt, /#### 참고 자료/);
  assert.match(prompt, /https:\/\/docs\.onmhj\.dev\/article/);
  assert.match(prompt, /plugin validator의 hooks 오류/);
  assert.match(prompt, /reference provenance/);
  assert.match(prompt, /새 URL을 직접 작성하지 말고 참고 ID만/);
  assert.match(prompt, /#### 후속 작업.*#### 참고 자료/);
  assert.match(prompt, /#### 참고 자료.*\{\{ref:R1\}\}/);
});

test('report prompts explicitly forbid URLs when references are empty', () => {
  for (const language of ['ko', 'en']) {
    const prompt = onmhj.buildReportPrompt(date, simpleRaw, language);
    assert.match(prompt, /--- reference ID catalog \(JSON\) ---\n\[\]/);
    assert.match(prompt, language === 'ko' ? /목록이 비어 있으면 URL과 참고 자료 섹션을 작성하지 마라/ : /catalog is empty, write no URLs or reference sections/);
  }
});

test('retries invalid references once with validation feedback and private diagnostics', async () => {
  const cfg = createRuntime();
  const prompts = [];
  const raw = JSON.stringify({ references: [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }] });
  const report = await onmhj.generateReport(cfg, date, raw, {
    codexCommand: 'codex-native',
    runAgent: (_command, _args, prompt) => {
      prompts.push(prompt);
      return { status: 0, stdout: prompts.length === 1 ? reportWithReferences('https://docs.onmhj.dev/unconfirmed')
        : validReport().trimEnd() + '\n\n#### 참고 자료\n\n- {{ref:R1}}\n' };
    },
  });
  assert.equal(report, reportWithReferences());
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Previous output failed validation: report must use reference IDs for new links/);
  assert.match(prompts[1], /"id":"R1","title":"외부 자료","url":"https:\/\/docs.onmhj.dev\/article"/);
  const logs = fs.readdirSync(path.join(cfg.stateDir, 'internal')).flatMap(file =>
    fs.readFileSync(path.join(cfg.stateDir, 'internal', file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.equal(logs[0].action, 'report_validation_failed');
  assert.equal(logs[0].unsupportedReferenceCount, 1);
  assert.match(logs[0].unsupportedReferenceHashes[0], /^[a-f0-9]{64}$/);
  assert.equal(logs[1].action, 'report_validation_passed');
  assert.doesNotMatch(JSON.stringify(logs), /docs.onmhj.dev|unconfirmed|완료 작업/);
});

test('persistent invalid references stop after two attempts without publishing artifacts', async () => {
  const cfg = createRuntime();
  let calls = 0;
  await assert.rejects(() => onmhj.runFullReport(cfg, date, {
    generateReport: (_cfg, workDate, raw) => onmhj.generateReport(cfg, workDate, raw, {
      codexCommand: 'codex-native',
      runAgent: () => {
        calls += 1;
        return { status: 0, stdout: validReport().replace('검증 완료', 'https://docs.onmhj.dev/unconfirmed') };
      },
    }),
  }), /must use reference IDs/);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'reports', `${date}.md`)), false);
  assert.equal(childProcess.execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: cfg.repoPath, encoding: 'utf8' }).trim(), '1');
});

test('validates the optional reference section against collected evidence', () => {
  const references = [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }];

  assert.equal(
    onmhj.validateReport(reportWithReferences(), date, 'ko', '', references, { requireTaskFormat: true }),
    reportWithReferences(),
  );
  assert.throws(
    () => onmhj.validateReport(validReport(), date, 'ko', '', references, { requireTaskFormat: true }),
    /reference section/,
  );
  assert.throws(
    () => onmhj.validateReport(
      reportWithReferences('https://docs.onmhj.dev/invented'),
      date,
      'ko',
      '',
      references,
      { requireTaskFormat: true },
    ),
    /unsupported reference/,
  );
  assert.throws(
    () => onmhj.validateReport(reportWithReferences(), date),
    /unsupported reference section/,
  );
  assert.throws(
    () => onmhj.validateReport(
      reportWithReferences().replace('#### 참고 자료', '## 참고 자료'),
      date,
      'ko',
      '',
      references,
      { requireTaskFormat: true },
    ),
    /top-level|inside a task/,
  );
});

test('reference IDs render the original Epic paths without locale rewriting', async () => {
  const references = [
    { title: '렌더링 API', url: 'https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Engine/ISceneViewExtension/PrePostProcessPass_RenderThread?application_version=5.5' },
    { title: '평면 반사', url: 'https://dev.epicgames.com/documentation/en-us/unreal-engine/planar-reflections-in-unreal-engine' },
  ];
  const output = validReport().trimEnd() + '\n\n#### 참고 자료\n\n- {{ref:R2}}\n- {{ref:R1}}\n';
  const report = await onmhj.generateReport({ reportAuth: 'agent' }, date, JSON.stringify({ references }), {
    codexCommand: 'codex-native',
    runAgent: () => ({ status: 0, stdout: output }),
  });
  assert.match(report, /\[평면 반사\]\(https:\/\/dev.epicgames.com\/documentation\/en-us\/unreal-engine\/planar-reflections-in-unreal-engine\)/);
  assert.deepEqual(new Set(onmhj.extractExternalReferences(report).map(reference => reference.url)),
    new Set(references.map(reference => reference.url)));
  assert.doesNotMatch(report, /\{\{ref:/);
});

test('unknown, malformed, and misplaced reference IDs remain validation errors', async () => {
  const raw = JSON.stringify({ references: [{ url: 'https://docs.onmhj.dev/article' }] });
  for (const [output, error] of [
    [validReport() + '\n#### 참고 자료\n- {{ref:R999}}\n', /unknown reference ID/],
    [validReport() + '\n#### 참고 자료\n- {{ref:R1\n', /malformed reference ID/],
    [validReport().replace('검증 완료', '{{ref:R1}}'), /reference must be inside/],
  ]) {
    await assert.rejects(() => onmhj.generateReport({ reportAuth: 'agent' }, date, raw, {
      codexCommand: 'codex-native',
      runAgent: () => ({ status: 0, stdout: output }),
    }), error);
  }
});

test('reference rendering preserves existing report URL lines verbatim', async () => {
  const previousReport = reportWithReferences();
  const raw = JSON.stringify({ references: [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }] });
  const report = await onmhj.generateReport({ reportAuth: 'agent' }, date, raw, {
    previousReport,
    codexCommand: 'codex-native',
    runAgent: () => ({ status: 0, stdout: previousReport }),
  });
  assert.equal(report, previousReport);
});

test('normalizePriorReport rewrites bare URL lines and drops URLs the policy rejects', () => {
  const references = [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }];
  const prior = validReport().trimEnd() + [
    '',
    '',
    '#### 참고 자료',
    '',
    '- https://docs.onmhj.dev/article',
    '- http://llama:8080/v1',
    '- https://wiki.example.com/',
    '- [이미 링크](https://docs.onmhj.dev/other)',
    '- https://docs.onmhj.dev/not-in-catalog',
    '',
  ].join('\n');

  const normalized = onmhj.normalizePriorReport(prior, references);

  assert.match(normalized, /^- \[외부 자료\]\(https:\/\/docs\.onmhj\.dev\/article\)$/m);
  assert.doesNotMatch(normalized, /llama:8080|wiki\.example\.com|not-in-catalog/);
  assert.match(normalized, /^- \[이미 링크\]\(https:\/\/docs\.onmhj\.dev\/other\)$/m);
  assert.equal(onmhj.normalizePriorReport(normalized, references), normalized);
  assert.equal(onmhj.normalizePriorReport('', references), '');
});

test('regenerating a report with bare URL lines passes when the model selects reference IDs', async () => {
  const references = [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }];
  const previousReport = validReport().trimEnd()
    + '\n\n#### 참고 자료\n\n- https://docs.onmhj.dev/article\n- http://llama:8080/v1\n';
  const output = validReport().trimEnd() + '\n\n#### 참고 자료\n\n- {{ref:R1}}\n';

  const report = await onmhj.generateReport({ reportAuth: 'agent' }, date, JSON.stringify({ references }), {
    previousReport,
    codexCommand: 'codex-native',
    runAgent: () => ({ status: 0, stdout: output }),
  });

  assert.match(report, /^- \[외부 자료\]\(https:\/\/docs\.onmhj\.dev\/article\)$/m);
  assert.doesNotMatch(report, /llama:8080/);
});

test('completes missing references in the final task reference section', () => {
  const references = [
    { title: '첫 자료', url: 'https://docs.onmhj.dev/first' },
    { title: '둘째 자료', url: 'https://docs.onmhj.dev/second' },
  ];

  const repaired = onmhj.completeReportReferences(
    reportWithReferences(references[0].url),
    references,
    'ko',
  );

  assert.match(repaired, /https:\/\/docs\.onmhj\.dev\/first/);
  assert.match(repaired, /https:\/\/docs\.onmhj\.dev\/second/);
  assert.equal(
    onmhj.validateReport(repaired, date, 'ko', '', references, { requireTaskFormat: true }),
    repaired.trimEnd() + '\n',
  );
});

test('accepts a report with the exact work-date heading and required sections', () => {
  assert.equal(onmhj.validateReport(validReport(), date), validReport());
  assert.equal(onmhj.validateReport(legacyReport(), date), legacyReport());
});

test('rejects a report for a different date', () => {
  assert.throws(
    () => onmhj.validateReport(validReport().replace(date, '2026-07-12'), date),
    /heading/,
  );
});

test('rejects the previous Korean report heading', () => {
  assert.throws(
    () => onmhj.validateReport(validReport().replace('뭐 했지', '어제 뭐 했지'), date),
    /heading/,
  );
});

test('rejects a report missing a required section', () => {
  assert.throws(
    () => onmhj.validateReport(validReport().replace('#### 결과', '#### 기타'), date),
    /결과/,
  );
});

test('rejects duplicated or out-of-order report sections', () => {
  assert.throws(
    () => onmhj.validateReport(validReport().replace('#### 후속 작업', '#### 결과\n중복\n\n#### 후속 작업'), date),
    /duplicate|order/,
  );
  assert.throws(
    () => onmhj.validateReport(
      validReport().replace('#### 배경과 목적', '#### TEMP').replace('#### 수행 과정', '#### 배경과 목적').replace('#### TEMP', '#### 수행 과정'),
      date,
    ),
    /order/,
  );
  assert.throws(
    () => onmhj.validateReport(validReport().replace('### T1.', '### T2.'), date),
    /numbering/,
  );
});

test('rejects regeneration that drops a prior non-heading line', () => {
  const previous = validReport().replace('- 변경 필요', '- 기존 고유 내용');

  assert.throws(
    () => onmhj.validateReport(validReport(), date, 'ko', previous),
    /preserve prior report content/,
  );
  assert.equal(onmhj.validateReport(previous, date, 'ko', previous), previous);
  assert.equal(onmhj.validateReport(previous, date, 'ko', previous.replace(/\n/g, '\r\n')), previous);
});

test('builds and validates the English final-report contract', () => {
  const report = `# ${date} Yesterday's work

## Today's summary
- completed

## Task records

### T1. Implement automatic reports

#### Background and purpose
- needed

#### Work process
- implemented

#### Decisions
- retained contract

#### Results
- verified

#### Follow-up work
- none
`;
  const prompt = onmhj.buildReportPrompt(date, simpleRaw, 'en');

  assert.match(prompt, /Yesterday's work/);
  assert.match(prompt, /## Task records/);
  assert.match(prompt, /#### Background and purpose/);
  assert.equal(onmhj.validateReport(report, date, 'en'), report);
  assert.throws(() => onmhj.validateReport(validReport(), date, 'en'), /heading/);
});

test('generates a validated report with Codex agent auth without a plugin root', async () => {
  let invocation;
  const report = await onmhj.generateReport(
    { reportAuth: 'agent' },
    date,
    simpleRaw,
    {
      env: {},
      codexCommand: 'codex-native',
      runAgent(command, args, input, options) {
        invocation = { command, args, input, options };
        return { status: 0, stdout: validReport(), stderr: '' };
      },
    },
  );

  assert.equal(report, validReport());
  assert.equal(invocation.command, 'codex-native');
  assert.deepEqual(invocation.args, codexAgentArgs);
  assert.match(invocation.input, /implemented automatic reports/);
  assert.ok(invocation.options.timeout > 0);
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(fs.existsSync(invocation.options.cwd), false);
});

test('keeps Codex agent auth when CODEX_PLUGIN_ROOT is present', async () => {
  let invocation;
  await onmhj.generateReport(
    { reportAuth: 'agent' },
    date,
    simpleRaw,
    {
      env: { CODEX_PLUGIN_ROOT: 'codex-plugin' },
      claudeCommand: 'claude-native',
      codexCommand: 'codex-native',
      runAgent(command, args) {
        invocation = { command, args };
        return { status: 0, stdout: validReport(), stderr: '' };
      },
    },
  );

  assert.equal(invocation.command, 'codex-native');
  assert.deepEqual(invocation.args, codexAgentArgs);
});

test('generates a validated report with Claude agent auth', async () => {
  let invocation;
  const env = {
    CLAUDE_PLUGIN_ROOT: 'claude-plugin',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    ANTHROPIC_API_KEY: 'test-auth-key',
  };
  const report = await onmhj.generateReport(
    { reportAuth: 'agent' },
    date,
    simpleRaw,
    {
      env,
      claudeCommand: 'claude-native',
      codexCommand: 'codex-native',
      runAgent(command, args, input, options) {
        invocation = { command, args, input, options };
        return { status: 0, stdout: validReport(), stderr: '' };
      },
    },
  );

  assert.equal(report, validReport());
  assert.equal(invocation.command, 'claude-native');
  assert.deepEqual(invocation.args, [
    '-p',
    '--safe-mode',
    '--tools',
    '',
    '--no-session-persistence',
    '--no-chrome',
    '--model',
    'sonnet',
    '--effort',
    'medium',
    '--output-format',
    'text',
  ]);
  assert.match(invocation.input, /implemented automatic reports/);
  assert.equal(invocation.options.timeout, 15 * 60 * 1000);
  assert.equal(invocation.options.windowsHide, true);
  assert.notEqual(invocation.options.env, env);
  assert.deepEqual(invocation.options.env, {
    CLAUDE_PLUGIN_ROOT: 'claude-plugin',
    ANTHROPIC_API_KEY: 'test-auth-key',
  });
  assert.equal(env.CLAUDECODE, '1');
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'cli');
  assert.equal(env.ANTHROPIC_API_KEY, 'test-auth-key');
  assert.equal(fs.existsSync(invocation.options.cwd), false);
});

test('uses ONMHJ_CLAUDE_EXECUTABLE for Claude agent auth', async () => {
  let invokedCommand;
  await onmhj.generateReport(
    { reportAuth: 'agent' },
    date,
    simpleRaw,
    {
      env: {
        CLAUDE_PLUGIN_ROOT: 'claude-plugin',
        ONMHJ_CLAUDE_EXECUTABLE: 'claude-from-env',
      },
      runAgent(command) {
        invokedCommand = command;
        return { status: 0, stdout: validReport(), stderr: '' };
      },
    },
  );

  assert.equal(invokedCommand, 'claude-from-env');
});

test('uses configured Codex agent inside the Claude plugin runtime', async () => {
  let invocation;
  await onmhj.generateReport(
    {
      reportAuth: 'agent',
      reportAgent: 'codex',
      reportAgentModel: 'custom-codex-model',
      reportAgentEffort: 'high',
      reportTimeoutMinutes: 20,
    },
    date,
    simpleRaw,
    {
      env: { CLAUDE_PLUGIN_ROOT: 'claude-plugin' },
      codexCommand: 'codex-native',
      runAgent(command, args, _input, options) {
        invocation = { command, args, options };
        return { status: 0, stdout: validReport(), stderr: '' };
      },
    },
  );

  assert.equal(invocation.command, 'codex-native');
  assert.ok(invocation.args.includes('custom-codex-model'));
  assert.ok(invocation.args.includes('model_reasoning_effort="high"'));
  assert.equal(invocation.options.timeout, 20 * 60 * 1000);
});

test('generates a validated report with OpenAI-compatible API auth', async () => {
  let request;
  const report = await onmhj.generateReport(
    {
      reportAuth: 'api',
      reportApiBaseUrl: 'https://llm.example/v1',
      reportApiModel: 'report-model',
      reportApiKeyEnv: 'ONMHJ_TEST_KEY',
    },
    date,
    simpleRaw,
    {
      env: { ONMHJ_TEST_KEY: 'secret-value' },
      async requestApi(url, options, body) {
        request = { url, options, body };
        return { choices: [{ message: { content: validReport() } }] };
      },
    },
  );

  assert.equal(report, validReport());
  assert.equal(request.url, 'https://llm.example/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer secret-value');
  assert.ok(request.options.signal instanceof AbortSignal);
  assert.equal(request.body.model, 'report-model');
  assert.equal(request.body.stream, true);
  assert.match(request.body.messages[0].content, /implemented automatic reports/);
});

test('reads the API key from a key file and sends the configured reasoning effort', async () => {
  const requests = [];
  const cfg = {
    reportAuth: 'api',
    reportApiBaseUrl: 'https://llm.example/v1',
    reportApiModel: 'report-model',
    reportApiKeyEnv: 'ONMHJ_TEST_KEY',
    reportApiKeyFile: '/keys/file',
    reportApiEffort: 'medium',
  };
  const files = [
    'refs:\n  OTHER_KEY: other-value\n  ONMHJ_TEST_KEY: file-secret # comment\n',
    'ONMHJ_TEST_KEY="file-secret"\n',
    '\uFEFFfile-secret\r\n',
  ];
  for (const text of files) {
    await onmhj.generateReport(cfg, date, simpleRaw, {
      env: {},
      readFile(file) {
        assert.equal(file, '/keys/file');
        return text;
      },
      async requestApi(_url, options, body) {
        requests.push({ options, body });
        return { choices: [{ message: { content: validReport() } }] };
      },
    });
  }

  assert.deepEqual(requests.map((request) => request.options.headers.Authorization), Array(3).fill('Bearer file-secret'));
  assert.ok(requests.every((request) => request.body.reasoning_effort === 'medium'));
});

test('prefers the API key environment variable and omits unset reasoning effort', async () => {
  let request;
  await onmhj.generateReport(
    { reportAuth: 'api', reportApiBaseUrl: 'https://llm.example/v1', reportApiModel: 'm', reportApiKeyEnv: 'ONMHJ_TEST_KEY', reportApiKeyFile: '/keys/file' },
    date,
    simpleRaw,
    {
      env: { ONMHJ_TEST_KEY: 'env-secret' },
      readFile() {
        throw new Error('key file must not be read');
      },
      async requestApi(_url, options, body) {
        request = { options, body };
        return { choices: [{ message: { content: validReport() } }] };
      },
    },
  );

  assert.equal(request.options.headers.Authorization, 'Bearer env-secret');
  assert.equal('reasoning_effort' in request.body, false);
});

test('rejects a key file without the named key', async () => {
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'api', reportApiBaseUrl: 'https://llm.example/v1', reportApiModel: 'm', reportApiKeyEnv: 'ONMHJ_TEST_KEY', reportApiKeyFile: '/keys/file' },
      date,
      simpleRaw,
      { env: {}, readFile: () => 'refs:\n  OTHER_KEY: other-value\n' },
    ),
    /report API key is missing: ONMHJ_TEST_KEY \(env or \/keys\/file\)/,
  );
});

test('revises a validated API report and keeps the draft when the revision breaks the contract', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-revise-'));
  const cfg = {
    stateDir,
    reportAuth: 'api',
    reportApiBaseUrl: 'https://llm.example/v1',
    reportApiModel: 'report-model',
    reportApiKeyEnv: 'ONMHJ_TEST_KEY',
    reportRevise: true,
  };
  const revisedTask = validReport().slice(validReport().indexOf('### T1.')).replace('- 검증 완료', '- 검증을 완료했다.').trim();
  const run = async (reviseOutput) => onmhj.generateReport(cfg, date, simpleRaw, {
    env: { ONMHJ_TEST_KEY: 'secret-value' },
    async requestApi(_url, _options, body) {
      const prompt = body.messages[0].content;
      if (prompt.startsWith('너는')) return { choices: [{ message: { content: reviseOutput } }] };
      if (prompt.startsWith('다음은 하루 작업 보고서')) return { choices: [{ message: { content: '- 자동 보고서를 구현했다.' } }] };
      return { choices: [{ message: { content: validReport() } }] };
    },
  });

  const revised = await run(revisedTask);
  assert.match(revised, /- 검증을 완료했다\./);
  assert.match(revised, /## 오늘의 요약\n\n- 자동 보고서를 구현했다\./);

  const kept = await run('### T9. 다른 번호');
  assert.match(kept, /- 검증 완료\n/);
  assert.match(kept, /## 오늘의 요약\n\n- 자동 보고서를 구현했다\./);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('rejects incomplete API configuration before requesting a report', async () => {
  await assert.rejects(
    () => onmhj.generateReport({ reportAuth: 'api' }, date, simpleRaw),
    /API base URL/,
  );
});

test('reports non-JSON API gateway failures clearly', async () => {
  await assert.rejects(
    () => onmhj.requestApi(
      'https://llm.example/v1/chat/completions',
      { method: 'POST' },
      { model: 'report-model' },
      async () => ({
        ok: false,
        status: 504,
        text: async () => 'Gateway Timeout',
      }),
    ),
    /HTTP 504: Gateway Timeout/,
  );
});

test('collects streamed API content and drops reasoning deltas', async () => {
  const chunk = (delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
  let sentBody;
  const value = await onmhj.requestApi(
    'https://llm.example/v1/chat/completions',
    { method: 'POST' },
    { model: 'report-model', stream: true },
    async (_url, options) => {
      sentBody = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        text: async () => [
          chunk({ role: 'assistant', content: '' }),
          ': keep-alive\n\n',
          chunk({ reasoning_content: 'thinking' }),
          chunk({ content: '# 보고' }),
          chunk({ content: '서' }),
          'data: [DONE]\n\n',
        ].join(''),
      };
    },
  );

  assert.equal(sentBody.stream, true);
  assert.deepEqual(value, { choices: [{ message: { content: '# 보고서' } }] });
});

test('rejects an API event stream that ends early or at the token limit', async () => {
  const stream = (text) => onmhj.requestApi(
    'https://llm.example/v1/chat/completions',
    { method: 'POST' },
    { model: 'report-model', stream: true },
    async () => ({ ok: true, status: 200, text: async () => text }),
  );
  const chunk = (choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`;

  await assert.rejects(() => stream(chunk({ delta: { content: '{"tasks":[' } })), /stream ended before completion/);
  await assert.rejects(
    () => stream(chunk({ delta: { content: '{"tasks":[' } }) + chunk({ delta: {}, finish_reason: 'length' }) + 'data: [DONE]\n\n'),
    /reached the token limit/,
  );
  assert.deepEqual(
    await stream(chunk({ delta: { content: '{}' } }) + chunk({ delta: {}, finish_reason: 'stop' })),
    { choices: [{ message: { content: '{}' } }] },
  );
});

test('reports errors sent inside an API event stream', async () => {
  await assert.rejects(
    () => onmhj.requestApi(
      'https://llm.example/v1/chat/completions',
      { method: 'POST' },
      { model: 'report-model', stream: true },
      async () => ({ ok: true, status: 200, text: async () => 'data: {"error":{"message":"context overflow"}}\n\n' }),
    ),
    /report API failed: context overflow/,
  );
});

test('redacts credential-like values from report API failures', async () => {
  await assert.rejects(
    () => onmhj.requestApi(
      'https://llm.example/v1/chat/completions',
      { method: 'POST' },
      { model: 'report-model' },
      async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: 'token=super-secret-api-value' } }),
      }),
    ),
    error => {
      assert.match(error.message, /token=\[REDACTED\]/);
      assert.doesNotMatch(error.message, /super-secret-api-value/);
      return true;
    },
  );
});

test('surfaces Codex report generation failures', async () => {
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'agent' },
      date,
      simpleRaw,
      { codexCommand: 'codex-native', runAgent: () => ({ status: 1, stdout: '', stderr: 'agent failed' }) },
    ),
    /agent failed/,
  );
});

test('redacts credential-like values from report agent failures', async () => {
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'agent' },
      date,
      simpleRaw,
      { codexCommand: 'codex-native', runAgent: () => ({ status: 1, stdout: '', stderr: 'token=super-secret-agent-value' }) },
    ),
    error => {
      assert.match(error.message, /token=\[REDACTED\]/);
      assert.doesNotMatch(error.message, /super-secret-agent-value/);
      return true;
    },
  );
});

test('surfaces Claude report generation failures', async () => {
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'agent' },
      date,
      simpleRaw,
      {
        env: { CLAUDE_PLUGIN_ROOT: 'claude-plugin' },
        claudeCommand: 'claude-native',
        runAgent: command => ({ status: 1, stdout: '', stderr: `${command} failed` }),
      },
    ),
    /report agent failed: claude-native failed/,
  );
});

test('surfaces Codex process launch errors', async () => {
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'agent' },
      date,
      simpleRaw,
      { codexCommand: 'codex-native', runAgent: () => ({ status: null, error: new Error('spawn denied') }) },
    ),
    /spawn denied/,
  );
});

test('reports agent timeouts instead of generic process output', async () => {
  const timeout = Object.assign(new Error('spawn claude ETIMEDOUT'), { code: 'ETIMEDOUT' });
  await assert.rejects(
    () => onmhj.generateReport(
      { reportAuth: 'agent' },
      date,
      simpleRaw,
      { codexCommand: 'codex-native', runAgent: () => ({ status: 143, stdout: 'Execution error', stderr: '', error: timeout }) },
    ),
    /spawn claude ETIMEDOUT/,
  );
});

test('redacts credential-like values from generated reports', async () => {
  const generated = validReport().replace('검증 완료', 'token=super-secret-report-value 검증 완료');

  const report = await onmhj.generateReport(
    { reportAuth: 'agent', reportLanguage: 'ko' },
    date,
    simpleRaw,
    {
      codexCommand: 'codex-native',
      runAgent: () => ({ status: 0, stdout: generated, stderr: '' }),
    },
  );

  assert.doesNotMatch(report, /super-secret-report-value/);
  assert.match(report, /\[REDACTED\]/);
});

test('completes collected references before generated reports are validated', async () => {
  const raw = JSON.stringify({
    event: 'AISessionTurn',
    sourceId: 'codex:session:reference-turn',
    prompt: '공식 문서를 참고해 구현해줘',
    references: [{ title: '공식 문서', url: 'https://docs.onmhj.dev/official-docs' }],
  }) + '\n';

  const report = await onmhj.generateReport(
    { reportAuth: 'agent', reportLanguage: 'ko' },
    date,
    raw,
    {
      codexCommand: 'codex-native',
      runAgent: () => ({ status: 0, stdout: validReport(), stderr: '' }),
    },
  );

  assert.match(report, /https:\/\/docs\.onmhj\.dev\/official-docs/);
  assert.equal(
    onmhj.validateReport(
      report,
      date,
      'ko',
      '',
      [{ title: '공식 문서', url: 'https://docs.onmhj.dev/official-docs' }],
      { requireTaskFormat: true },
    ),
    report,
  );
});

test('generates a large report through chunk map and final reduce calls', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-chunked-report-'));
  const raw = Array.from({ length: 8 }, (_, index) => JSON.stringify({
    event: 'AISessionTurn',
    sourceId: `chunk-source-${index}`,
    deviceId: 'device',
    provider: 'codex',
    sessionId: `session-${index}`,
    tsUtc: `${date}T0${index}:00:00.000Z`,
    prompt: `작업 ${index} ` + '가'.repeat(200),
    assistantResponse: `결과 ${index} ` + '나'.repeat(200),
  })).join('\n') + '\n';
  const prompts = [];

  const report = await onmhj.generateReport(
    { reportAuth: 'agent', reportLanguage: 'ko', stateDir },
    date,
    raw,
    {
      env: { CLAUDE_PLUGIN_ROOT: 'claude-plugin' },
      claudeCommand: 'claude-native',
      targetBytes: 1200,
      runAgent(_command, _args, input) {
        prompts.push(input);
        if (!input.includes('--- chunk metadata ---')) return { status: 0, stdout: validReport(), stderr: '' };
        const metadata = JSON.parse(input.split('--- chunk metadata ---\n')[1].split('\n')[0]);
        return {
          status: 0,
          stderr: '',
          stdout: JSON.stringify({
            schemaVersion: 1,
            chunkId: metadata.chunkId,
            tasks: [{
              title: `청크 ${metadata.index}`,
              background: ['확인된 배경'],
              process: ['확인된 과정'],
              decisions: [],
              results: ['확인된 결과'],
              followUps: [],
              evidenceIds: [metadata.evidence[0]],
              references: [],
            }],
          }),
        };
      },
    },
  );

  assert.equal(report, validReport());
  assert.ok(prompts.filter(prompt => prompt.includes('--- chunk metadata ---')).length > 1);
  assert.equal(prompts.filter(prompt => prompt.includes('--- validated chunk summaries JSONL ---')).length, 1);
  assert.ok(prompts.every(prompt => !prompt.includes('daily evidence')));
});

test('bounds the final reducer input with intermediate summary reductions', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-hierarchical-report-'));
  const raw = Array.from({ length: 8 }, (_, index) => JSON.stringify({
    event: 'AISessionTurn',
    sourceId: `large-source-${index}`,
    deviceId: 'device',
    provider: 'codex',
    sessionId: `session-${index}`,
    tsUtc: `${date}T0${index}:00:00.000Z`,
    prompt: `작업 ${index} ` + '가'.repeat(200),
    assistantResponse: `결과 ${index} ` + '나'.repeat(200),
  })).join('\n') + '\n';
  const prompts = [];

  await onmhj.generateReport(
    { reportAuth: 'agent', reportLanguage: 'ko', stateDir },
    date,
    raw,
    {
      env: { CLAUDE_PLUGIN_ROOT: 'claude-plugin' },
      claudeCommand: 'claude-native',
      targetBytes: 1200,
      runAgent(_command, _args, input) {
        prompts.push(input);
        if (!input.includes('--- chunk metadata ---')) return { status: 0, stdout: validReport(), stderr: '' };
        const metadata = JSON.parse(input.split('--- chunk metadata ---\n')[1].split('\n')[0]);
        const intermediate = input.includes('retain every supplied evidence ID');
        return {
          status: 0,
          stderr: '',
          stdout: JSON.stringify({
            schemaVersion: 1,
            chunkId: metadata.chunkId,
            tasks: [{
              title: intermediate ? `병합 ${metadata.index}` : `청크 ${metadata.index}`,
              background: intermediate ? [] : ['가'.repeat(7000)],
              process: [],
              decisions: [],
              results: [],
              followUps: [],
              evidenceIds: metadata.evidence,
              references: [],
            }],
          }),
        };
      },
    },
  );

  assert.ok(prompts.some(prompt => prompt.includes('retain every supplied evidence ID')));
  const finalPrompt = prompts.find(prompt => prompt.includes('--- validated chunk summaries JSONL ---'));
  assert.ok(finalPrompt);
  assert.ok(Buffer.byteLength(finalPrompt) < 64 * 1024 + 8 * 1024);
});

test('API map and intermediate reduce requests pin each chunk with a JSON schema', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-structured-report-'));
  const raw = Array.from({ length: 8 }, (_, index) => JSON.stringify({
    event: 'AISessionTurn',
    sourceId: `structured-source-${index}`,
    deviceId: 'device',
    provider: 'codex',
    sessionId: `session-${index}`,
    tsUtc: `${date}T0${index}:00:00.000Z`,
    prompt: `작업 ${index} ` + '가'.repeat(200),
    assistantResponse: `결과 ${index} ` + '나'.repeat(200),
  })).join('\n') + '\n';
  const bodies = [];

  await onmhj.generateReport(
    { reportAuth: 'api', reportApiBaseUrl: 'https://llm.example/v1', reportApiModel: 'm', reportApiKeyEnv: 'ONMHJ_TEST_KEY', reportLanguage: 'ko', stateDir },
    date,
    raw,
    {
      env: { ONMHJ_TEST_KEY: 'secret-value' },
      targetBytes: 1200,
      async requestApi(_url, _options, body) {
        bodies.push(body);
        const input = body.messages[0].content;
        if (!input.includes('--- chunk metadata ---')) return { choices: [{ message: { content: validReport() } }] };
        const metadata = JSON.parse(input.split('--- chunk metadata ---\n')[1].split('\n')[0]);
        const intermediate = input.includes('retain every supplied evidence ID');
        const summary = {
          schemaVersion: 1,
          chunkId: metadata.chunkId,
          tasks: [{
            title: `청크 ${metadata.index}`,
            background: intermediate ? [] : ['가'.repeat(7000)],
            process: [],
            decisions: [],
            results: [],
            followUps: [],
            evidenceIds: metadata.evidence,
            references: [],
          }],
        };
        return { choices: [{ message: { content: JSON.stringify(summary) } }] };
      },
    },
  );

  const chunkBodies = bodies.filter(body => body.messages[0].content.includes('--- chunk metadata ---'));
  assert.ok(chunkBodies.some(body => body.messages[0].content.includes('retain every supplied evidence ID')));
  for (const body of chunkBodies) {
    const metadata = JSON.parse(body.messages[0].content.split('--- chunk metadata ---\n')[1].split('\n')[0]);
    const schema = body.response_format.json_schema.schema;
    assert.equal(body.response_format.type, 'json_schema');
    assert.deepEqual(schema.properties.chunkId.enum, [metadata.chunkId]);
    assert.deepEqual(schema.properties.tasks.items.properties.evidenceIds.items.enum, metadata.evidence);
  }
  const finalBody = bodies.find(body => body.messages[0].content.includes('--- validated chunk summaries JSONL ---'));
  assert.equal('response_format' in finalBody, false);
});

test('full pipeline commits raw, report, and confirmation without daily evidence', async () => {
  const cfg = createRuntime();

  await onmhj.runFullReport(cfg, date, {
    generateReport: async () => validReport(),
  });

  assert.ok(fs.existsSync(path.join(cfg.repoPath, 'raw', 'ai-sessions', `${date}.jsonl`)));
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'daily', `${date}.md`)), false);
  assert.equal(fs.readFileSync(path.join(cfg.repoPath, 'reports', `${date}.md`), 'utf8'), validReport());
  const remoteConfirmation = JSON.parse(fs.readFileSync(
    path.join(cfg.repoPath, 'state', 'devices', 'test-device.json'),
    'utf8',
  ));
  assert.equal(remoteConfirmation.confirmedThrough, date);
  const localConfirmation = JSON.parse(fs.readFileSync(
    path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json'),
    'utf8',
  ));
  assert.equal(localConfirmation.confirmedThrough, date);
  assert.equal(childProcess.execFileSync('git', ['status', '--short'], { cwd: cfg.repoPath, encoding: 'utf8' }), '');
});

test('raw report evidence preserves the canonical final assistant response', async () => {
  const cfg = createRuntime();
  fs.appendFileSync(path.join(cfg.stateDir, 'events', `${date}.jsonl`), JSON.stringify({
    schemaVersion: 1,
    event: 'AISessionTurn',
    source: 'codex-transcript',
    sourceId: 'codex:session:turn',
    provider: 'codex',
    sessionId: 'session',
    turnId: 'turn',
    tsUtc: `${date}T02:00:00.000Z`,
    localDate: date,
    timeZone: 'Asia/Seoul',
    deviceId: 'test-device',
    cwd: cfg.repoPath,
    prompt: 'canonical task',
    assistantResponse: 'canonical final answer',
    status: 'complete',
  }) + '\n');

  let reportRaw = '';
  await onmhj.runFullReport(cfg, date, {
    noPush: true,
    generateReport: async (_cfg, _date, raw) => {
      reportRaw = raw;
      return validReport();
    },
  });

  assert.match(reportRaw, /canonical final answer/);
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'daily', `${date}.md`)), false);
});

test('full pipeline adds collected references to raw evidence and the report prompt', async () => {
  const cfg = createRuntime();
  fs.appendFileSync(path.join(cfg.stateDir, 'events', `${date}.jsonl`), JSON.stringify({
    event: 'AISessionTurn',
    source: 'codex-transcript',
    sourceId: 'codex:session:reference-turn',
    provider: 'codex',
    sessionId: 'session',
    turnId: 'reference-turn',
    tsUtc: `${date}T02:00:00.000Z`,
    localDate: date,
    timeZone: 'Asia/Seoul',
    deviceId: 'test-device',
    cwd: cfg.repoPath,
    prompt: '관련 자료를 확인해줘',
    assistantResponse: '확인한 자료는 [외부 자료](https://docs.onmhj.dev/article)다.',
    status: 'complete',
  }) + '\n');
  let prompt = '';

  await onmhj.runFullReport(cfg, date, {
    noPush: true,
    generateReport: async (_cfg, _date, raw) => {
      prompt = onmhj.buildReportPrompt(date, raw);
      return reportWithReferences();
    },
  });

  const raw = fs.readFileSync(path.join(cfg.repoPath, 'raw', 'ai-sessions', `${date}.jsonl`), 'utf8');
  assert.match(raw, /"references"/);
  assert.match(prompt, /## 참고 자료/);
});

test('completes a retried job from its valid stored report without regenerating it', async () => {
  const cfg = createRuntime();
  const rawTarget = path.join(cfg.repoPath, 'raw', 'ai-sessions', `${date}.jsonl`);
  const reportTarget = path.join(cfg.repoPath, 'reports', `${date}.md`);
  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  fs.mkdirSync(path.dirname(rawTarget), { recursive: true });
  fs.mkdirSync(path.dirname(reportTarget), { recursive: true });
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(rawTarget, JSON.stringify({
    event: 'AISessionTurn',
    references: [{ title: '외부 자료', url: 'https://docs.onmhj.dev/article' }],
  }) + '\n');
  fs.writeFileSync(reportTarget, reportWithReferences());
  fs.writeFileSync(path.join(jobsDir, `${date}.json`), JSON.stringify({
    date,
    status: 'failed',
    attempts: 3,
    nextAttemptAt: '2000-01-01T00:00:00.000Z',
    lastError: 'report reference section is incomplete',
  }));

  await onmhj.processReportJobs(cfg, {
    generateReport: async () => { throw new Error('report generation must not run'); },
  });

  const job = onmhj.readReportJob(cfg, date);
  assert.equal(job.status, 'completed');
  assert.equal(job.lastError, '');
  assert.equal(fs.readFileSync(reportTarget, 'utf8'), reportWithReferences());
});

test('reusing a stored report that still has bare URL lines passes its own preservation check', async () => {
  const cfg = createRuntime();
  const reportTarget = path.join(cfg.repoPath, 'reports', `${date}.md`);
  fs.appendFileSync(path.join(cfg.stateDir, 'events', `${date}.jsonl`), JSON.stringify({
    event: 'AISessionTurn',
    source: 'codex-transcript',
    sourceId: 'codex:session:reuse-turn',
    provider: 'codex',
    sessionId: 'session',
    turnId: 'reuse-turn',
    tsUtc: `${date}T02:00:00.000Z`,
    localDate: date,
    timeZone: 'Asia/Seoul',
    deviceId: 'test-device',
    cwd: cfg.repoPath,
    prompt: '관련 자료를 확인해줘',
    assistantResponse: '확인한 자료는 [외부 자료](https://docs.onmhj.dev/article)다.',
    status: 'complete',
  }) + '\n');
  const stored = validReport().trimEnd()
    + '\n\n#### 참고 자료\n\n- https://docs.onmhj.dev/article\n- http://llama:8080/v1\n';
  fs.mkdirSync(path.dirname(reportTarget), { recursive: true });
  fs.writeFileSync(reportTarget, stored);

  await onmhj.runFullReport(cfg, date, {
    noPush: true,
    generateReport: async () => fs.readFileSync(reportTarget, 'utf8'),
  });

  assert.equal(fs.readFileSync(reportTarget, 'utf8'), stored);
});

test('full pipeline leaves an existing report untouched when regenerated content is destructive', async () => {
  const cfg = createRuntime();
  const reportTarget = path.join(cfg.repoPath, 'reports', `${date}.md`);
  const previous = validReport().replace('- 변경 필요', '- 기존 고유 내용');
  fs.mkdirSync(path.dirname(reportTarget), { recursive: true });
  fs.writeFileSync(reportTarget, previous);

  await assert.rejects(
    () => onmhj.runFullReport(cfg, date, { noPush: true, generateReport: async () => validReport() }),
    /preserve prior report content/,
  );

  assert.equal(fs.readFileSync(reportTarget, 'utf8'), previous);
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'raw', 'ai-sessions', `${date}.jsonl`)), false);
});

test('report generation failure does not write confirmation', async () => {
  const cfg = createRuntime();
  const rawTarget = path.join(cfg.repoPath, 'raw', 'ai-sessions', `${date}.jsonl`);

  await assert.rejects(
    () => onmhj.runFullReport(cfg, date, {
      noPush: true,
      generateReport: async () => { throw new Error('generation failed'); },
    }),
    /generation failed/,
  );

  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'state', 'devices', 'test-device.json')), false);
  assert.equal(fs.existsSync(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json')), false);
  assert.equal(fs.existsSync(rawTarget), false);
  assert.equal(childProcess.execFileSync('git', ['status', '--short'], { cwd: cfg.repoPath, encoding: 'utf8' }), '');
});

test('unresolved transcript failure blocks report generation and confirmation', async () => {
  const cfg = createRuntime();
  const quarantineDir = path.join(cfg.stateDir, 'session-ingest', 'quarantine');
  fs.mkdirSync(quarantineDir, { recursive: true });
  fs.writeFileSync(path.join(quarantineDir, 'failed.json'), JSON.stringify({
    provider: 'codex',
    pathHash: 'safe-hash',
    offset: 42,
    affectedDate: date,
    parserVersion: 1,
    schemaSignature: 'event_msg:user_message',
    code: 'codex_invalid_user_message',
  }));
  let generated = false;

  await assert.rejects(
    () => onmhj.runFullReport(cfg, date, {
      generateReport: async () => {
        generated = true;
        return validReport();
      },
    }),
    /unresolved transcript parse failure/,
  );

  assert.equal(generated, false);
  assert.equal(fs.existsSync(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json')), false);
});

test('no-push report generation does not confirm the work date', async () => {
  const cfg = createRuntime();

  await onmhj.runFullReport(cfg, date, {
    noPush: true,
    generateReport: async () => validReport(),
  });

  assert.ok(fs.existsSync(path.join(cfg.repoPath, 'reports', `${date}.md`)));
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'state', 'devices', 'test-device.json')), false);
  assert.equal(fs.existsSync(path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json')), false);
});

test('refuses to publish a report over unrelated staged changes', async () => {
  const cfg = createRuntime();
  const unrelated = path.join(cfg.repoPath, 'unrelated.txt');
  fs.writeFileSync(unrelated, 'user change\n');
  childProcess.execFileSync('git', ['add', 'unrelated.txt'], { cwd: cfg.repoPath });

  await assert.rejects(
    () => onmhj.runFullReport(cfg, date, { generateReport: async () => validReport() }),
    /staged changes/,
  );

  assert.equal(
    childProcess.execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: cfg.repoPath, encoding: 'utf8' }).trim(),
    'unrelated.txt',
  );
});

test('refuses concurrent publication while the report repo lock is held', async () => {
  const cfg = createRuntime();
  const lock = path.join(cfg.stateDir, 'jobs', 'reports', 'publication.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));

  await assert.rejects(
    () => onmhj.runFullReport(cfg, date, { generateReport: async () => validReport() }),
    /publication already running/,
  );
});

test('worker waits without failing jobs while another publication holds the repo lock', async () => {
  const cfg = createRuntime();
  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobFile = path.join(jobsDir, `${date}.json`);
  fs.writeFileSync(jobFile, JSON.stringify({
    date,
    status: 'pending',
    attempts: 0,
    createdAt: '2026-07-11T00:00:00.000Z',
    nextAttemptAt: '2000-01-01T00:00:00.000Z',
  }));
  fs.writeFileSync(path.join(jobsDir, 'publication.lock'), JSON.stringify({
    pid: process.pid,
    ts: new Date().toISOString(),
  }));

  const delay = await onmhj.processReportJobs(cfg, {
    generateReport: async () => validReport(),
  });

  assert.ok(delay > 0 && delay <= 1000);
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 0);
});

test('ejmhj processes later work while an earlier retry is delayed', async () => {
  const cfg = createRuntime();
  const earlierDate = '2026-07-10';
  fs.writeFileSync(path.join(cfg.stateDir, 'events', `${earlierDate}.jsonl`), JSON.stringify({
    tsUtc: `${earlierDate}T01:00:00.000Z`,
    localDate: earlierDate,
    timeZone: 'Asia/Seoul',
    deviceId: cfg.deviceId,
    event: 'UserPromptSubmit',
    cwd: cfg.repoPath,
    promptPreview: 'earlier work',
  }) + '\n');
  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  fs.mkdirSync(jobsDir, { recursive: true });
  const earlierJobFile = path.join(jobsDir, `${earlierDate}.json`);
  fs.writeFileSync(earlierJobFile, JSON.stringify({
    date: earlierDate,
    status: 'failed',
    attempts: 1,
    createdAt: '2026-07-10T00:00:00.000Z',
    nextAttemptAt: '2999-01-01T00:00:00.000Z',
  }));
  const options = {
    generateReport: async (_cfg, workDate) => validReportFor(workDate),
    spawn: false,
  };

  const delay = await onmhj.runEjmhj(cfg, date, options);

  assert.ok(delay > 0);
  assert.equal(fs.existsSync(path.join(cfg.repoPath, 'reports', `${date}.md`)), true);
  assert.equal(fs.existsSync(path.join(jobsDir, 'confirmed.json')), false);

  const earlierJob = JSON.parse(fs.readFileSync(earlierJobFile, 'utf8'));
  earlierJob.nextAttemptAt = '2000-01-01T00:00:00.000Z';
  fs.writeFileSync(earlierJobFile, JSON.stringify(earlierJob));
  await onmhj.runEjmhj(cfg, date, options);

  assert.ok(fs.existsSync(path.join(cfg.repoPath, 'reports', `${earlierDate}.md`)));
  assert.ok(fs.existsSync(path.join(cfg.repoPath, 'reports', `${date}.md`)));
  const confirmed = JSON.parse(fs.readFileSync(path.join(jobsDir, 'confirmed.json'), 'utf8'));
  assert.equal(confirmed.confirmedThrough, date);
});

test('regenerating an older report does not move confirmation backward', async () => {
  const cfg = createRuntime();
  const confirmationFile = path.join(cfg.stateDir, 'jobs', 'reports', 'confirmed.json');
  fs.mkdirSync(path.dirname(confirmationFile), { recursive: true });
  fs.writeFileSync(confirmationFile, JSON.stringify({
    deviceId: cfg.deviceId,
    confirmedThrough: '2026-07-12',
  }));

  await onmhj.runFullReport(cfg, date, { generateReport: async () => validReport() });

  const local = JSON.parse(fs.readFileSync(confirmationFile, 'utf8'));
  const remote = JSON.parse(fs.readFileSync(
    path.join(cfg.repoPath, 'state', 'devices', `${cfg.deviceId}.json`),
    'utf8',
  ));
  assert.equal(local.confirmedThrough, '2026-07-12');
  assert.equal(remote.confirmedThrough, '2026-07-12');
});

test('worker stays alive when a skipped retry becomes due during a later report', async t => {
  const cfg = createRuntime();
  const earlierDate = '2026-07-10';
  const eventFile = path.join(cfg.stateDir, 'events', `${date}.jsonl`);
  fs.writeFileSync(path.join(cfg.stateDir, 'events', `${earlierDate}.jsonl`),
    fs.readFileSync(eventFile, 'utf8').replaceAll(date, earlierDate));
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-07-12T00:00:00.000Z') });
  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, `${earlierDate}.json`), JSON.stringify({
    date: earlierDate,
    status: 'failed',
    nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  const options = {
    generateReport: async (_cfg, workDate) => {
      t.mock.timers.tick(61_000);
      return validReportFor(workDate);
    },
  };
  const delay = await onmhj.processReportJobs(cfg, options);

  assert.equal(onmhj.readReportJob(cfg, date).status, 'completed');
  assert.equal(onmhj.readReportJob(cfg, earlierDate).status, 'pending');
  assert.equal(delay, 1);
  assert.equal(await onmhj.processReportJobs(cfg, options), 0);
  assert.equal(onmhj.readReportJob(cfg, earlierDate).status, 'completed');
});

test('worker wakes for the soonest retry regardless of report date order', async t => {
  const cfg = createRuntime();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-07-12T00:00:00.000Z') });
  const jobsDir = path.join(cfg.stateDir, 'jobs', 'reports');
  fs.mkdirSync(jobsDir, { recursive: true });
  for (const [workDate, delay] of [['2026-07-10', 60_000], [date, 10_000]]) {
    fs.writeFileSync(path.join(jobsDir, `${workDate}.json`), JSON.stringify({
      date: workDate,
      status: 'failed',
      nextAttemptAt: new Date(Date.now() + delay).toISOString(),
    }));
  }

  assert.equal(await onmhj.processReportJobs(cfg), 10_000);
});
