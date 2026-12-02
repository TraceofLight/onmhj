const { syncReportRepo } = require('./git');
const { writeInternalLog } = require('./log');

// Pulls the report repo and records when a conflict forced it back to upstream.
function syncRepo(cfg) {
  return syncReportRepo(cfg.repoPath, {
    onRecover: info => writeInternalLog(cfg, 'report_repo_recovered', info),
  });
}

module.exports = { syncRepo };
