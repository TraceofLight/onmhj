const assert = require('node:assert/strict');
const test = require('node:test');

const { generateReport } = require('../bin/cli/report-generate');
const { basisOf } = require('../bin/cli/report-freshness');
const { reportContract } = require('../bin/cli/report-contract');
const { uncoveredRaw } = require('../bin/cli/report-freshness');
const { assertPriorContentKept } = require('../bin/cli/report-preservation');
const { acceptResolution, acceptSummary, parseReport, renderReport, spliceTask, updateReport } = require('../bin/cli/report-update');

const contract = reportContract('ko');

function task(number, title, sections) {
  const body = Object.entries(sections).map(([heading, lines]) => `#### ${heading}\n\n${lines.map(line => `- ${line}`).join('\n')}`).join('\n\n');
  return `### T${number}. ${title}\n\n${body}`;
}

function report(summary, tasks) {
  return `# 2026-07-14 뭐 했지\n\n## 오늘의 요약\n\n${summary.map(line => `- ${line}`).join('\n')}\n\n## 작업별 기록\n\n${tasks.join('\n\n')}\n`;
}

const prior = report(['배포 기반을 구성했으나 DB 문제로 정상화는 남음.', '문서 정리'], [
  task(1, '배포 구성', { '배경과 목적': ['배포 기반 구성 요청'], '수행 과정': ['커밋 `abc1234`로 배포 설정을 반영함'], 결정: ['확인된 내용 없음'], 결과: ['배포 기반을 구성했으나 DB 자격 증명 문제로 정상화는 남음.'] }),
  task(2, '문서 정리', { '배경과 목적': ['문서 정리 요청'], '수행 과정': ['README를 정리함'], 결정: ['확인된 내용 없음'], 결과: ['문서 정리 완료'] }),
]);

test('parses a task report and renders it back unchanged', () => {
  const parsed = parseReport(prior, contract);

  assert.equal(parsed.tasks.length, 2);
  assert.equal(parsed.tasks[0].title, '배포 구성');
  assert.equal(parsed.summary.length, 2);
  assert.equal(parseReport('# 제목\n\n## 요약\n', contract), null);
  assert.equal(renderReport(parsed, contract).replace(/\n{3,}/g, '\n\n'), prior.replace(/\n{3,}/g, '\n\n'));
});

test('accepts a resolution only when it keeps the line and its identifiers', () => {
  const line = '- 커밋 `abc1234`를 push했으나 정상화는 남음.';

  assert.equal(acceptResolution(line, '- 커밋 `abc1234`를 push했으나 정상화는 남았으나, 이후 정상화됨.'), '- 커밋 `abc1234`를 push했으나 정상화는 남았으나, 이후 정상화됨.');
  assert.equal(acceptResolution(line, '- 전혀 다른 문장'), '');
  assert.equal(acceptResolution(line, '- 커밋을 push했으나 정상화는 남았으나, 이후 정상화됨.'), '');
  assert.equal(acceptResolution(line, '- 커밋 `abc1234`를 push했으나 정상화는 남았으나 https://a.onmhj.dev 에서 정상화됨.'), '');
});

test('accepts a merged summary only with plain bullets that keep every identifier', () => {
  const inputs = ['- 커밋 abc1234 반영', '- 정리'];

  assert.deepEqual(acceptSummary('- 커밋 abc1234 반영 후 검증\n- 정리', inputs), ['- 커밋 abc1234 반영 후 검증', '- 정리']);
  assert.throws(() => acceptSummary('- 정리', inputs), /identifier/);
  assert.throws(() => acceptSummary('커밋 abc1234\n- 정리', inputs), /plain bullets/);
  assert.throws(() => acceptSummary('', inputs), /line count/);
});

test('splices new lines into the matching section and skips lines the task already says', () => {
  const target = parseReport(prior, contract).tasks[1];
  const delta = parseReport(report(['x'], [task(1, '문서 정리', {
    '배경과 목적': ['문서 정리 요청'], '수행 과정': ['README를 정리함', 'CHANGELOG를 추가함'], 결정: ['확인된 내용 없음'], 결과: ['문서 정리 완료', '링크 검사를 통과함'],
  })]), contract).tasks[0];

  const added = spliceTask(target, delta, contract, new Set());

  assert.equal(added, 2);
  assert.deepEqual(target.blocks.find(block => block.heading === '수행 과정').lines, ['- README를 정리함', '- CHANGELOG를 추가함']);
  assert.deepEqual(target.blocks.find(block => block.heading === '결과').lines, ['- 문서 정리 완료', '- 링크 검사를 통과함']);
  assert.deepEqual(target.blocks.find(block => block.heading === '결정').lines, ['- 확인된 내용 없음']);
});

test('replaces an empty-section placeholder when new content arrives', () => {
  const target = parseReport(prior, contract).tasks[1];
  const delta = parseReport(report(['x'], [task(1, '문서 정리', { '배경과 목적': ['문서 정리 요청'], '수행 과정': ['README를 정리함'], 결정: ['목차 구조를 유지하기로 정함'], 결과: ['문서 정리 완료'] })]), contract).tasks[0];

  spliceTask(target, delta, contract, new Set());

  assert.deepEqual(target.blocks.find(block => block.heading === '결정').lines, ['- 목차 구조를 유지하기로 정함']);
});

function stubRunner(responses) {
  const prompts = [];
  return {
    prompts,
    async run(prompt) {
      prompts.push(prompt);
      const key = Object.keys(responses).find(name => prompt.includes(name));
      return typeof responses[key] === 'function' ? responses[key](prompt) : responses[key];
    },
  };
}

test('updates a stored report: continues a prior task, resolves a prior line, adds a task, merges the summary', async () => {
  const delta = report(['배포가 정상화됨', '새 작업 완료'], [
    task(1, '배포 정상화', { '배경과 목적': ['정상화 요청'], '수행 과정': ['자격 증명을 적용함'], 결정: ['확인된 내용 없음'], 결과: ['배포가 정상화됨'] }),
    task(2, '새 작업', { '배경과 목적': ['새 작업 요청'], '수행 과정': ['새 작업을 수행함'], 결정: ['확인된 내용 없음'], 결과: ['새 작업 완료'] }),
  ]);
  const { run, prompts } = stubRunner({
    '### T1. 배포 정상화': '{"target":"T1","resolve":[{"line":"P4","to":"- 배포 기반을 구성했으나 DB 자격 증명 문제로 정상화는 남았으나, 이후 자격 증명을 적용해 정상화됨."}]}',
    '### T1. 새 작업': '{"target":"new","resolve":[]}',
    '--- prior summary ---': '- 배포 기반을 구성했으나 DB 문제로 정상화는 남았으나, 이후 정상화됨.\n- 문서 정리\n- 새 작업 완료',
  });

  const { report: updated, stats } = await updateReport({ language: 'ko', contract, priorReport: prior, deltaReport: delta, runPrompt: run });

  assert.deepEqual(stats, { deltaTasks: 2, merged: 1, newTasks: 1, addedLines: 3, resolved: 1 });
  assert.match(updated, /정상화는 남았으나, 이후 자격 증명을 적용해 정상화됨\./);
  assert.match(updated, /^### T3\. 새 작업$/m);
  assert.match(updated, /- 자격 증명을 적용함/);
  assert.match(updated, /- 배포 기반을 구성했으나 DB 문제로 정상화는 남았으나, 이후 정상화됨\./);
  assert.match(updated, /`abc1234`/);
  assert.ok(prompts.some(prompt => prompt.includes('P1| ')));
  assert.doesNotThrow(() => assertPriorContentKept(prior, updated));
});

test('appends a new task and keeps the prior summary when the model output is unusable', async () => {
  const delta = report(['새 작업 완료'], [task(1, '새 작업', { '배경과 목적': ['새 작업 요청'], '수행 과정': ['수행함'], 결정: ['확인된 내용 없음'], 결과: ['새 작업 완료'] })]);

  const { report: updated, stats } = await updateReport({ language: 'ko', contract, priorReport: prior, deltaReport: delta, runPrompt: async () => 'not json' });

  assert.equal(stats.newTasks, 1);
  assert.match(updated, /^### T3\. 새 작업$/m);
  assert.match(updated, /^- 배포 기반을 구성했으나 DB 문제로 정상화는 남음\.$/m);
  assert.match(updated, /^- 새 작업 완료$/m);
});

test('rejects a resolution that targets a line of a different task', async () => {
  const delta = report(['x'], [task(1, '문서', { '배경과 목적': ['요청'], '수행 과정': ['다시 정리함'], 결정: ['확인된 내용 없음'], 결과: ['문서 정리 완료 후 확인'] })]);
  const { run } = stubRunner({ '### T1. 문서': '{"target":"T2","resolve":[{"line":"P4","to":"- 배포 기반을 구성했으나 DB 자격 증명 문제로 정상화는 남았으나, 정상화됨."}]}', '--- prior summary ---': '- 문서 정리' });

  const { report: updated, stats } = await updateReport({ language: 'ko', contract, priorReport: prior, deltaReport: delta, runPrompt: run });

  assert.equal(stats.resolved, 0);
  assert.match(updated, /정상화는 남음\./);
});

test('returns null for a prior report that is not in task format and keeps the report when nothing is new', async () => {
  assert.equal(await updateReport({ language: 'ko', contract, priorReport: '# 2026-07-14 뭐 했지\n\n## 요약\n- a\n', deltaReport: prior, runPrompt: async () => '' }), null);
  const empty = await updateReport({ language: 'ko', contract, priorReport: prior, deltaReport: report([], []), runPrompt: async () => '' });
  assert.equal(empty.report, prior);
});

test('picks out only the raw events a report basis has not covered', () => {
  const event = (id, response) => JSON.stringify({ event: 'AISessionTurn', sourceId: id, prompt: 'p', assistantResponse: response, status: 'complete' });
  const covered = `${event('a', 'one')}\n${event('b', 'two')}\n`;
  const basis = basisOf(covered);
  const now = `${event('a', 'one')}\n${event('b', 'two changed')}\n${event('c', 'three')}\n`;

  const delta = uncoveredRaw(basis, now);

  assert.deepEqual(delta.trim().split('\n').map(line => JSON.parse(line).sourceId), ['b', 'c']);
  assert.equal(uncoveredRaw(basis, covered), '');
});

test('a facts-pipeline regeneration with nothing reportable among the uncovered events keeps the stored report', async () => {
  const event = JSON.stringify({ event: 'UserPromptSubmit', sourceId: 'x', tsUtc: '2026-07-14T00:00:00Z' });
  const result = await generateReport(
    { reportAuth: 'api', reportPipeline: 'facts', reportLanguage: 'ko', stateDir: require('node:os').tmpdir() },
    '2026-07-14',
    `${event}\n`,
    { previousReport: prior, reportBasis: {}, async requestApi() { throw new Error('no model call expected'); }, env: { K: 'k' } },
  );

  assert.equal(result, prior);
});
