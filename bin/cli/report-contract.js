const { extractExternalReferences, mergeReferences } = require('./references');

const REPORT_CONTRACTS = {
  en: {
    title: "Yesterday's work",
    legacySections: ['Summary', 'Work reasons', 'Work process', 'Decisions', 'Results', 'Remaining work'],
    summary: "Today's summary",
    tasks: 'Task records',
    taskSections: ['Background and purpose', 'Work process', 'Decisions', 'Results'],
    followUp: 'Follow-up work',
    references: 'References',
  },
  ko: {
    title: '뭐 했지',
    legacySections: ['요약', '작업 이유', '작업 과정', '결정 사항', '도출 결과', '남은 일'],
    summary: '오늘의 요약',
    tasks: '작업별 기록',
    taskSections: ['배경과 목적', '수행 과정', '결정', '결과'],
    followUp: '후속 작업',
    references: '참고 자료',
  },
};

function reportContract(language = 'ko') {
  return REPORT_CONTRACTS[language] || REPORT_CONTRACTS.ko;
}

function rawReferences(raw) {
  const references = [];
  for (const line of String(raw || '').split('\n').filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      if (Array.isArray(event.references)) references.push(...event.references);
    } catch {}
  }
  return mergeReferences(references);
}

function rawReferenceEvidence(raw) {
  const evidence = [];
  for (const line of String(raw || '').split('\n').filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      const references = mergeReferences(event.references || []);
      if (!references.length) continue;
      evidence.push({
        sourceId: event.sourceId || '',
        cwd: event.cwd || '',
        prompt: event.prompt || '',
        references,
      });
    } catch {}
  }
  return evidence;
}

function reportReferenceCatalog(references) {
  return references.map((reference, index) => ({ id: `R${index + 1}`, ...reference }));
}

function referenceMarkdown(reference) {
  const title = String(reference.title || reference.url).replace(/[\r\n]+/g, ' ').replace(/]/g, '\\]');
  return `[${title}](${reference.url})`;
}

// Prior reports from before the ID contract keep bare `- URL` lines. Rewrite catalogued ones to the
// rendered form, and drop bare lines the URL policy rejects or the catalog no longer contains,
// so the preservation check never asks the model to echo them.
function normalizePriorReport(previousReport, references) {
  if (!previousReport) return '';
  const catalog = new Map(references.map(reference => [reference.url, reference]));
  const bare = /^(\s*)- (https?:\/\/\S+)\s*$/;
  const lines = String(previousReport).split('\n').flatMap(line => {
    const match = bare.exec(line);
    if (!match) return [line];
    const [reference] = extractExternalReferences(match[2]);
    const known = reference && catalog.get(reference.url);
    return known ? [`${match[1]}- ${referenceMarkdown(known)}`] : [];
  });
  return lines.join('\n');
}

const LINK_ONLY_LINE = /^(\s*)- (?:\[[^\]\n]*\]\(<?)?(https?:\/\/[^\s<>)]+)>?\)?\s*$/;
const MARKDOWN_LINK = /\[([^\]\n]+)\]\(<?(https?:\/\/[^\s<>)]+)>?\)/g;
const BARE_URL = /https?:\/\/[^\s<>"`\[\]]+/g;

function catalogReference(token, catalog) {
  const [found] = extractExternalReferences(token);
  return (found && catalog.get(found.url)) || null;
}

function referenceLabel(reference) {
  return reference.title || reference.url.replace(/^https?:\/\//, '');
}

// A model copies URLs out of the evidence into prose or writes them as plain lines. A URL the catalog holds is
// the collected original, so code turns it into the rendered line or the plain label instead of failing the report;
// an invented URL stays untouched and is rejected by the caller.
function rewriteCatalogUrls(report, references, previousReport) {
  const priorLines = new Set(String(previousReport).split('\n'));
  const catalog = new Map(references.map(reference => [reference.url, reference]));
  return String(report).split('\n').map(line => {
    if (priorLines.has(line)) return line;
    const only = LINK_ONLY_LINE.exec(line);
    const own = only && catalogReference(only[2], catalog);
    if (own) return `${only[1]}- ${referenceMarkdown(own)}`;
    const labelled = line.replace(MARKDOWN_LINK, (match, text, url) => (catalogReference(url, catalog) ? text : match));
    return labelled.replace(BARE_URL, token => {
      const [, url, tail] = /^(.*?)([.,;:!?]*)$/.exec(token);
      const reference = catalogReference(url, catalog);
      return reference ? referenceLabel(reference) + tail : token;
    });
  }).join('\n');
}

function renderReportReferenceIds(rawReport, references, previousReport) {
  const priorUrls = new Set(extractExternalReferences(previousReport).map(reference => reference.url));
  const report = rewriteCatalogUrls(rawReport, references, previousReport);
  // Catalog URLs left after the rewrite are lines code rendered itself; anything else is an invented link.
  const allowed = new Set([...priorUrls, ...references.map(reference => reference.url)]);
  if (extractExternalReferences(report).some(reference => !allowed.has(reference.url))) {
    throw new Error('report must use reference IDs for new links');
  }
  const catalog = new Map(reportReferenceCatalog(references).map(reference => [reference.id, reference]));
  const rendered = report.replace(/\{\{ref:([^{}]*)\}\}/g, (_match, id) => {
    const reference = catalog.get(id);
    if (!reference) throw new Error('report contains unknown reference ID');
    return referenceMarkdown(reference);
  });
  if (rendered.includes('{{ref:')) throw new Error('report contains malformed reference ID');
  return rendered;
}

module.exports = {
  normalizePriorReport,
  rawReferenceEvidence,
  rawReferences,
  referenceMarkdown,
  renderReportReferenceIds,
  reportContract,
  reportReferenceCatalog,
};
