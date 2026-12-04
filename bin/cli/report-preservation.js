const { extractExternalReferences } = require('./references');

// A regenerated report may reword or correct prior lines that new evidence contradicts, but only within a budget,
// and it may never drop an identifier (commit hash, URL, #number, version) the prior report recorded.
const LOST_RATIO = 0.05;
const CHANGED_RATIO = 0.15;
const SIMILAR = 0.6;
const PLACEHOLDERS = new Set(['- 확인된 내용 없음', '- No confirmed items']);

function normalizeLine(line) {
  return String(line)
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\\~/g, '~')
    .replace(/\s+/g, ' ')
    .trim();
}

const SUMMARY_HEADING = /^## (?:오늘의 요약|Today's summary)$/;

// Body lines worth preserving: not headings, not empty placeholders, not lines that only carry a link (links are
// kept by the reference catalog and the identifier check), and not the day summary, which is rewritten from the tasks.
function bodyLines(report) {
  let inSummary = false;
  return String(report || '').split(/\r?\n/).map(normalizeLine).filter(line => {
    if (/^#{1,6}\s/.test(line)) {
      inSummary = SUMMARY_HEADING.test(line);
      return false;
    }
    return line && !inSummary && !PLACEHOLDERS.has(line) && !/^- \[[^\]]*\]\(https?:\/\/[^)\s]+\)$/.test(line);
  });
}

function bigrams(text) {
  const grams = new Set();
  for (let index = 0; index < text.length - 1; index += 1) grams.add(text.slice(index, index + 2));
  return grams;
}

function similarity(left, right) {
  const a = bigrams(left);
  const b = bigrams(right);
  if (!a.size && !b.size) return 1;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

function identifiers(report) {
  const text = String(report || '');
  const found = new Set(extractExternalReferences(text).map(reference => reference.url));
  const hashes = text.match(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g) || [];
  const numbers = text.match(/(?<![\w#])#\d+\b/g) || [];
  const versions = text.match(/\bv?\d+\.\d+\.\d+\b/g) || [];
  [...hashes, ...numbers, ...versions].forEach(value => found.add(value));
  return found;
}

// Removes exact matches (as a multiset) and returns the prior lines left over plus the unmatched output lines.
function unmatchedLines(priorLines, outputLines) {
  const remaining = new Map();
  for (const line of outputLines) remaining.set(line, (remaining.get(line) || 0) + 1);
  const left = [];
  for (const line of priorLines) {
    const count = remaining.get(line) || 0;
    if (count) remaining.set(line, count - 1);
    else left.push(line);
  }
  const pool = [...remaining].flatMap(([line, count]) => Array(count).fill(line));
  return { left, pool };
}

function priorContentChanges(previousReport, report) {
  const priorLines = bodyLines(previousReport);
  const { left, pool } = unmatchedLines(priorLines, bodyLines(report));
  const lost = left.filter(line => !pool.some(candidate => similarity(line, candidate) >= SIMILAR));
  const current = identifiers(report);
  return {
    priorLines: priorLines.length,
    modified: left.length - lost.length,
    lost: lost.length,
    lostIdentifiers: [...identifiers(previousReport)].filter(value => !current.has(value)),
  };
}

function assertPriorContentKept(previousReport, report) {
  if (!previousReport) return null;
  const changes = priorContentChanges(previousReport, report);
  const lostLimit = Math.floor(changes.priorLines * LOST_RATIO);
  const changedLimit = Math.max(1, Math.floor(changes.priorLines * CHANGED_RATIO));
  if (changes.lostIdentifiers.length || changes.lost > lostLimit || changes.modified + changes.lost > changedLimit) {
    throw Object.assign(new Error(
      `report must preserve prior report content (lost ${changes.lost}, modified ${changes.modified} of ${changes.priorLines} lines, lost identifiers ${changes.lostIdentifiers.length})`,
    ), { priorChanges: changes });
  }
  return changes;
}

module.exports = {
  assertPriorContentKept,
  identifiers,
  normalizeLine,
  priorContentChanges,
  similarity,
};
