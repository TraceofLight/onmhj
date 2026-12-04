'use strict';

// Updating an existing report with evidence it has not covered yet, without asking a model to rewrite the day:
// the new evidence is written as tasks by the fact pipeline, a short call per new task decides whether it continues
// a prior task (and which prior lines it resolves), and code splices the lines in. Prior lines stay as written except
// resolved ones, which keep their wording and gain the resolved state.

const { mapLimit, parseJsonObject, withRetry } = require('../report-util');
const { PLACEHOLDER } = require('../report-facts/task-markdown');
const { identifiers, normalizeLine, similarity } = require('./report-preservation');

const SAME_LINE = 0.6;
const TASK_HEADING = /^### T\d+\. (.*)$/;

function parseTask(lines) {
  const task = { title: TASK_HEADING.exec(lines[0])[1], blocks: [] };
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    if (line.startsWith('#### ')) task.blocks.push({ heading: line.slice(5).trim(), lines: [] });
    else if (task.blocks.length) task.blocks.at(-1).lines.push(line);
    else task.blocks.push({ heading: '', lines: [line] });
  }
  return task;
}

// Splits a task-format report into its title line, summary lines and tasks; null when it is not one.
function parseReport(report, contract) {
  const text = String(report || '').replace(/\r\n/g, '\n');
  const summaryStart = text.indexOf(`\n## ${contract.summary}\n`);
  const tasksStart = text.indexOf(`\n## ${contract.tasks}\n`);
  if (summaryStart < 0 || tasksStart < summaryStart) return null;
  const summary = text.slice(summaryStart, tasksStart).split('\n').slice(2).filter(line => line.trim());
  const tasks = [];
  for (const line of text.slice(tasksStart).split('\n').slice(2)) {
    if (TASK_HEADING.test(line)) tasks.push([line]);
    else if (tasks.length) tasks.at(-1).push(line);
  }
  return { title: text.slice(0, summaryStart).trim(), summary, tasks: tasks.map(parseTask) };
}

function renderReport(report, contract) {
  const tasks = report.tasks.map((task, index) => [
    `### T${index + 1}. ${task.title}`,
    ...task.blocks.flatMap(block => [...(block.heading ? ['', `#### ${block.heading}`] : []), '', ...block.lines]),
  ].join('\n'));
  return `${report.title}\n\n## ${contract.summary}\n\n${report.summary.join('\n')}\n\n## ${contract.tasks}\n\n${tasks.join('\n\n')}\n`;
}

// Prior lines are numbered across the whole report so a resolution names exactly one line.
function numberPriorLines(prior) {
  const index = [];
  prior.tasks.forEach((task, taskIndex) => task.blocks.forEach((block, blockIndex) => block.lines.forEach((line, lineIndex) => {
    index.push({ taskIndex, blockIndex, lineIndex, line });
  })));
  return index;
}

function renderPriorTasks(prior, numbered) {
  return prior.tasks.map((task, taskIndex) => [
    `### T${taskIndex + 1}. ${task.title}`,
    ...numbered.filter(item => item.taskIndex === taskIndex).map(item => `P${numbered.indexOf(item) + 1}| ${item.line}`),
  ].join('\n')).join('\n');
}

const MERGE_PROMPTS = {
  ko: [
    '너는 하루 작업 보고서를 갱신한다. 기존 보고서의 Task 목록과, 같은 날 새로 확인된 근거로 쓴 새 Task 하나가 있다.',
    '1. 새 Task가 기존 Task 중 하나와 같은 작업을 이어 간 것이면 그 Task 번호(예: "T3")를, 다른 작업이면 "new"를 target으로 골라라.',
    '2. 같은 작업이면, 기존 Task에서 미확인·대기·남은 일로 적힌 줄 가운데 새 Task가 해소한 줄을 resolve에 넣어라. to에는 원래 문장을 살린 채 "~했으나 (해소 후 상태)가 됨" 형태로 쓴다. 원래 문장의 커밋 해시·번호·버전은 모두 남긴다. 해소된 줄이 없으면 빈 배열로 둔다.',
    '3. 새 Task의 줄은 코드가 옮겨 붙이므로 다시 쓰지 않는다.',
    '출력은 JSON 하나만: {"target":"T3","resolve":[{"line":"P5","to":"..."}]}',
  ],
  en: [
    'You update a daily work report. Below are the prior report tasks and one new task written from evidence found later the same day.',
    '1. Set target to the prior task number (for example "T3") when the new task continues that work, or "new" when it is different work.',
    '2. When it continues a prior task, list in resolve the prior lines of that task recorded as unconfirmed, pending or left over that the new task resolves. Write to by keeping the original wording and appending the resolved state, and keep every commit hash, number and version it contains. Use an empty array when nothing is resolved.',
    '3. Do not rewrite the new task lines; code copies them.',
    'Output one JSON object only: {"target":"T3","resolve":[{"line":"P5","to":"..."}]}',
  ],
};

function mergePrompt(language, priorText, deltaTask, feedback) {
  return [
    ...(MERGE_PROMPTS[language] || MERGE_PROMPTS.ko),
    ...(feedback ? [`Previous output failed validation: ${feedback}`] : []),
    '--- prior tasks ---',
    priorText,
    '--- new task ---',
    renderReport({ title: '', summary: [], tasks: [deltaTask] }, { summary: '', tasks: '' }).split('\n').filter(line => !/^##? /.test(line)).join('\n').trim(),
  ].join('\n');
}

// A resolution is applied only when it keeps the line recognizable and every identifier the line carried.
function acceptResolution(line, to) {
  const text = String(to || '').trim();
  if (!text || /\n|https?:\/\//.test(text)) return '';
  const rewritten = /^\s*(- |\d+\. )/.test(text) ? text : `${/^\s*(- |\d+\. )/.exec(line)?.[0] || '- '}${text}`;
  const kept = [...identifiers(line)].every(value => identifiers(rewritten).has(value));
  return kept && similarity(normalizeLine(line), normalizeLine(rewritten)) >= SAME_LINE ? rewritten : '';
}

function parseDecision(output, prior, numbered) {
  const value = parseJsonObject(output);
  const match = /^T(\d+)$/.exec(String(value.target || '').trim());
  const target = match ? Number(match[1]) - 1 : -1;
  if (String(value.target).trim() !== 'new' && !(target >= 0 && target < prior.tasks.length)) throw new Error('target must be an existing task number or "new"');
  const resolve = (Array.isArray(value.resolve) ? value.resolve : []).flatMap(item => {
    const entry = numbered[Number(/^P(\d+)$/.exec(String(item && item.line || '').trim())?.[1]) - 1];
    const line = entry && entry.taskIndex === target && acceptResolution(entry.line, item.to);
    return line ? [{ entry, line }] : [];
  });
  return { target, resolve };
}

async function decideMerge({ language, prior, numbered, priorText, deltaTask, runPrompt }) {
  try {
    return await withRetry(
      feedback => mergePrompt(language, priorText, deltaTask, feedback),
      output => parseDecision(output, prior, numbered),
      runPrompt,
    );
  } catch {
    return { target: -1, resolve: [] };
  }
}

function blockFor(task, heading, contract) {
  const order = [...contract.taskSections, contract.followUp, contract.references];
  let block = task.blocks.find(item => item.heading === heading);
  if (!block) {
    block = { heading, lines: [] };
    const after = task.blocks.findIndex(item => order.indexOf(item.heading) > order.indexOf(heading));
    task.blocks.splice(after < 0 ? task.blocks.length : after, 0, block);
  }
  return block;
}

// New lines go to the same section of the prior task unless the task already says the same thing.
function spliceTask(target, deltaTask, contract, reportUrls) {
  const existing = target.blocks.flatMap(block => block.lines).map(normalizeLine);
  let added = 0;
  for (const block of deltaTask.blocks) {
    const isReference = block.heading === contract.references;
    const fresh = block.lines.filter(line => line !== PLACEHOLDER && (isReference
      ? ![...identifiers(line)].some(url => reportUrls.has(url))
      : !existing.some(item => similarity(item, normalizeLine(line)) >= SAME_LINE)));
    if (!fresh.length) continue;
    const into = blockFor(target, block.heading, contract);
    into.lines = [...into.lines.filter(line => line !== PLACEHOLDER), ...fresh];
    added += fresh.length;
  }
  return added;
}

const SUMMARY_PROMPTS = {
  ko: [
    '다음은 하루 작업 보고서의 기존 요약과, 같은 날 나중에 확인된 작업의 요약이다. 두 요약을 합쳐 최종 요약 목록을 다시 써라.',
    '- 기존 요약 줄의 내용과 표현을 살리고, 새 근거로 해소된 상태는 "~했으나 (해소 후 상태)가 됨" 형태로 고친다. 새 작업은 줄을 추가한다.',
    '- 입력에 있는 커밋 해시·번호·버전은 모두 남긴다. 입력에 없는 사실은 쓰지 않는다.',
    '- 각 줄은 "- "로 시작하는 한 문장이다. URL, 제목, 다른 설명은 쓰지 않는다.',
  ],
  en: [
    'Below are the prior summary of a daily work report and the summary of work found later the same day. Merge them into the final summary list.',
    '- Keep the prior summary lines and their wording; where new evidence resolves a state, keep the line and append the resolved state. Add lines for new work.',
    '- Keep every commit hash, number and version from the input and add nothing that is not in it.',
    '- Each line is one sentence starting with "- ". Write no URLs, headings or other text.',
  ],
};

function acceptSummary(output, inputs) {
  const lines = String(output || '').trim().split('\n').map(line => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > inputs.length + 3) throw new Error('summary line count is invalid');
  if (lines.some(line => !line.startsWith('- ') || /https?:\/\//.test(line))) throw new Error('summary lines must be plain bullets');
  const kept = identifiers(lines.join('\n'));
  if ([...identifiers(inputs.join('\n'))].some(value => !kept.has(value))) throw new Error('summary dropped an identifier');
  return lines;
}

async function mergeSummary({ language, prior, deltaSummary, runPrompt }) {
  const inputs = [...prior.summary, ...deltaSummary];
  try {
    return await withRetry(
      feedback => [
        ...(SUMMARY_PROMPTS[language] || SUMMARY_PROMPTS.ko),
        ...(feedback ? [`Previous output failed validation: ${feedback}`] : []),
        '--- prior summary ---', ...prior.summary,
        '--- later work ---', ...deltaSummary,
      ].join('\n'),
      output => acceptSummary(output, inputs),
      runPrompt,
    );
  } catch {
    return inputs;
  }
}

// Applies the fact-pipeline report for uncovered evidence to the prior report; null when the prior is not task format.
async function updateReport({ language, contract, priorReport, deltaReport, runPrompt }) {
  const prior = parseReport(priorReport, contract);
  const delta = parseReport(deltaReport, contract);
  if (!prior || !prior.tasks.length || !delta) return null;
  if (!delta.tasks.length) return { report: priorReport, stats: { deltaTasks: 0 } };
  const numbered = numberPriorLines(prior);
  const priorText = renderPriorTasks(prior, numbered);
  const decisions = await mapLimit(delta.tasks, 3, deltaTask => decideMerge({ language, prior, numbered, priorText, deltaTask, runPrompt }));
  const stats = { deltaTasks: delta.tasks.length, merged: 0, newTasks: 0, addedLines: 0, resolved: 0 };
  const reportUrls = identifiers(priorReport);
  decisions.forEach(({ resolve }) => resolve.forEach(({ entry, line }) => {
    const lines = prior.tasks[entry.taskIndex].blocks[entry.blockIndex].lines;
    if (lines[entry.lineIndex] === entry.line) {
      lines[entry.lineIndex] = line;
      stats.resolved += 1;
    }
  }));
  decisions.forEach(({ target }, index) => {
    if (target < 0) {
      prior.tasks.push(delta.tasks[index]);
      stats.newTasks += 1;
      return;
    }
    stats.merged += 1;
    stats.addedLines += spliceTask(prior.tasks[target], delta.tasks[index], contract, reportUrls);
  });
  prior.summary = await mergeSummary({ language, prior, deltaSummary: delta.summary, runPrompt });
  return { report: renderReport(prior, contract), stats };
}

module.exports = {
  acceptResolution,
  acceptSummary,
  parseReport,
  renderReport,
  spliceTask,
  updateReport,
};
