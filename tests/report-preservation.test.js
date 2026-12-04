const assert = require('node:assert/strict');
const test = require('node:test');

const { callReportBackend } = require('../bin/cli/report-backend');
const { renderReportReferenceIds } = require('../bin/cli/report-contract');
const { assertPriorContentKept, priorContentChanges } = require('../bin/cli/report-preservation');
const { buildReportPrompt } = require('../bin/cli/report-prompt');
const { validateMapSummary } = require('../bin/report-map-reduce');

function reportWith(lines) {
  return `# 2026-07-14 뭐 했지\n\n## 오늘의 요약\n- 요약\n\n## 작업별 기록\n\n### T1. 작업\n\n#### 결과\n${lines.map(line => `- ${line}`).join('\n')}\n`;
}

const priorLines = Array.from({ length: 40 }, (_, index) => `기존 작업 ${index}번 항목을 확인하고 커밋 abc${1000 + index}f 로 정리함`);

test('keeps a regenerated report that only adds content and normalizes quotes', () => {
  const prior = reportWith(['판정을 “가용”으로 정함', ...priorLines]);
  const next = reportWith(['판정을 "가용"으로 정함', ...priorLines, '새로 확인한 내용을 추가함']);

  assert.deepEqual(priorContentChanges(prior, next).lostIdentifiers, []);
  assert.doesNotThrow(() => assertPriorContentKept(prior, next));
});

test('accepts a few reworded prior lines but rejects too many', () => {
  const prior = reportWith(priorLines);
  const reword = count => reportWith(priorLines.map((line, index) => (index < count ? line.replace('확인하고', '검토하고') : line)));

  assert.equal(priorContentChanges(prior, reword(4)).modified, 4);
  assert.doesNotThrow(() => assertPriorContentKept(prior, reword(5)));
  assert.throws(() => assertPriorContentKept(prior, reword(10)), /preserve prior report content/);
});

test('lets a short report reword one prior line but not two', () => {
  const short = ['배포를 시도했으나 정상화는 남음', '문서를 정리함', '링크를 점검함'];
  const prior = reportWith(short);

  assert.doesNotThrow(() => assertPriorContentKept(prior, reportWith(['배포를 시도했으나 정상화는 남았으나, 이후 정상화됨', ...short.slice(1)])));
  assert.throws(() => assertPriorContentKept(prior, reportWith(['배포를 시도했으나 정상화는 남았으나, 이후 정상화됨', '문서를 모두 정리함', short[2]])), /modified 2/);
});

test('rejects dropping more than the lost-line budget', () => {
  const plain = priorLines.map(line => line.replace(/ 커밋 abc\d+f 로/, ''));
  const prior = reportWith(plain);

  assert.throws(() => assertPriorContentKept(prior, reportWith(plain.slice(3))), /lost 3/);
  assert.doesNotThrow(() => assertPriorContentKept(prior, reportWith(plain.slice(1))));
});

test('rejects losing an identifier even when the line budget holds', () => {
  const prior = reportWith(priorLines);
  const next = reportWith(priorLines.map((line, index) => (index === 0 ? line.replace(/abc\d+f/, '정리') : line)));

  assert.throws(() => assertPriorContentKept(prior, next), /lost identifiers 1/);
  assert.equal(priorContentChanges(prior, next).lostIdentifiers.length, 1);
});

test('ignores empty-section placeholders and duplicated link lines', () => {
  const link = '- [자료](https://docs.onmhj.dev/a)';
  const prior = `${reportWith(priorLines)}\n- 확인된 내용 없음\n${link}\n${link}\n`;
  const next = `${reportWith(priorLines)}\n${link}\n`;

  assert.doesNotThrow(() => assertPriorContentKept(prior, next));
  assert.equal(assertPriorContentKept('', next), null);
});

const references = [{ title: '외부 health', url: 'https://docs.onmhj.dev/actuator/health' }];

test('turns a catalog URL copied into prose or a plain line into its label and rendered line', () => {
  const report = [
    '### T1. 작업',
    '- 외부 overall https://docs.onmhj.dev/actuator/health: 200 UP',
    '- 문서 [상태](https://docs.onmhj.dev/actuator/health) 확인',
    '#### 참고 자료',
    '- https://docs.onmhj.dev/actuator/health',
  ].join('\n');

  const rendered = renderReportReferenceIds(report, references, '');

  assert.match(rendered, /^- 외부 overall 외부 health: 200 UP$/m);
  assert.match(rendered, /^- 문서 상태 확인$/m);
  assert.match(rendered, /^- \[외부 health\]\(https:\/\/docs\.onmhj\.dev\/actuator\/health\)$/m);
});

test('still rejects a URL that is not in the catalog and keeps URLs the prior report already had', () => {
  assert.throws(
    () => renderReportReferenceIds('- 참고 https://invented.onmhj.dev/x', references, ''),
    /reference IDs for new links/,
  );
  const prior = '- [자료](https://docs.onmhj.dev/actuator/health)';
  assert.equal(renderReportReferenceIds(prior, references, prior), prior);
});

test('retries without response_format when an API server rejects the field', async () => {
  const bodies = [];
  const cfg = { reportAuth: 'api', reportApiBaseUrl: 'https://llm.example/v1', reportApiModel: 'm', reportApiKeyEnv: 'K' };
  const deps = {
    env: { K: 'secret' },
    async requestApi(_url, _options, body) {
      bodies.push(body);
      if (body.response_format) throw new Error('report API failed: HTTP 400: response_format is not supported');
      return { choices: [{ message: { content: 'ok' } }] };
    },
  };

  assert.equal(await callReportBackend(cfg, 'prompt', deps, { responseFormat: { type: 'json_schema' } }), 'ok');
  assert.deepEqual(bodies.map(body => 'response_format' in body), [true, false]);

  deps.requestApi = async () => { throw new Error('report API failed: HTTP 500: boom'); };
  await assert.rejects(() => callReportBackend(cfg, 'prompt', deps, { responseFormat: { type: 'json_schema' } }), /boom/);
});

test('accepts null list fields in a map summary as empty lists', () => {
  const chunk = { chunkId: 'sha256:c', index: 0, evidenceIds: ['e1'], referenceUrls: [] };
  const value = {
    schemaVersion: 1,
    chunkId: 'sha256:c',
    tasks: [{ title: '작업', background: null, process: ['과정'], decisions: null, results: [], followUps: null, evidenceIds: ['e1'], references: [] }],
  };

  const summary = validateMapSummary(JSON.stringify(value), chunk);
  assert.deepEqual(summary.tasks[0].decisions, []);
  assert.deepEqual(summary.tasks[0].background, []);
  assert.throws(
    () => validateMapSummary(JSON.stringify({ ...value, tasks: [{ ...value.tasks[0], results: 'text' }] }), chunk),
    /results must be a string array/,
  );
});

test('regeneration prompt keeps prior lines but allows correcting contradicted ones', () => {
  const prompt = buildReportPrompt('2026-07-14', '{}\n', 'ko', '# 2026-07-14 뭐 했지\n- 기존\n');

  assert.match(prompt, /새 근거와 모순되는 줄만 고치고/);
  assert.match(prompt, /커밋 해시·이슈 번호·버전·링크는 모두 남겨라/);
  assert.match(prompt, /~했으나 \(해소 후 상태\)가 됨/);
  assert.doesNotMatch(prompt, /고쳐 쓰지 말고/);
});
