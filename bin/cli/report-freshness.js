const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { loadEvents, loadEventsForLocalDate, mergeEvents } = require('./events');
const { gitValue, run } = require('./git');
const { readJson, readJsonFromString } = require('./util');

function rawRelPath(date) {
  return `raw/ai-sessions/${date}.jsonl`;
}

function reportRelPath(date) {
  return `reports/${date}.md`;
}

function basisFile(cfg, date) {
  return path.join(cfg.repoPath, 'state', 'report-basis', `${date}.json`);
}

function shortHash(text, length) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, length);
}

function eventKey(event) {
  if (event.sourceId) return `source:${event.sourceId}`;
  return ['event', event.tsUtc || event.ts || '', event.event || '', event.sessionId || '', event.deviceId || ''].join('|');
}

// Only the conversation text counts: formatting, ordering, and status-only rewrites do not change a report's evidence.
function eventText(event) {
  return [
    event.prompt || event.promptPreview || '',
    event.assistantResponse || event.assistantResponsePreview || '',
  ].join('\u0000');
}

// What a report was built from: each event key mapped to a hash of its conversation text.
function basisOf(rawText) {
  const basis = {};
  for (const line of String(rawText || '').split('\n')) {
    if (!line) continue;
    const event = readJsonFromString(line, null);
    if (event) basis[shortHash(eventKey(event), 12)] = shortHash(eventText(event), 8);
  }
  return basis;
}

// True when the working basis holds an event the report's basis did not have, or one whose text changed.
function basisHasNewEvidence(reportBasis, workingBasis) {
  return Object.entries(workingBasis).some(([key, text]) => reportBasis[key] !== text);
}

function hasNewEvidence(reportRaw, workingRaw) {
  return basisHasNewEvidence(basisOf(reportRaw), basisOf(workingRaw));
}

// The raw a report job would publish now: stored raw merged with this device's spooled events.
function readWorkingRaw(cfg, date) {
  const stored = loadEvents(path.join(cfg.repoPath, rawRelPath(date)));
  return mergeEvents(stored, loadEventsForLocalDate(cfg, date)).map(event => JSON.stringify(event)).join('\n');
}

// A report's recorded basis. Reports written before the sidecar existed fall back to the raw committed with them;
// a report git has never recorded cannot be proven stale and is left alone.
function reportBasis(cfg, date) {
  const recorded = readJson(basisFile(cfg, date), null);
  if (recorded && recorded.events) return recorded.events;
  const commit = gitValue(['log', '-1', '--format=%H', '--', reportRelPath(date)], cfg.repoPath);
  if (!commit) return fs.existsSync(path.join(cfg.repoPath, reportRelPath(date))) ? undefined : null;
  const committed = run('git', ['show', `${commit}:${rawRelPath(date)}`], cfg.repoPath, true);
  return basisOf(committed.status === 0 ? committed.stdout : '');
}

function reportIsCurrent(cfg, date) {
  const basis = reportBasis(cfg, date);
  if (basis === null) return false;
  if (basis === undefined) return true;
  return !basisHasNewEvidence(basis, basisOf(readWorkingRaw(cfg, date)));
}

// Written with the report, so a regeneration that yields identical text still records its new evidence.
function writeReportBasis(cfg, date, rawText) {
  const target = basisFile(cfg, date);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ version: 1, events: basisOf(rawText) }) + '\n');
  return target;
}

module.exports = {
  basisOf,
  hasNewEvidence,
  reportIsCurrent,
  readWorkingRaw,
  writeReportBasis,
};
