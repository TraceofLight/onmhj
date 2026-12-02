const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, upstreamOf } = require('./git');

const CLAIM_STALE_MS = 6 * 60 * 60 * 1000;

function claimRef(date) {
  return `refs/locks/report/${date}`;
}

function claimRemote(repoPath) {
  return upstreamOf(repoPath).split('/')[0];
}

// Reads the holder's blob. The ref is fetched into FETCH_HEAD so no local ref is left behind.
function readClaim(repoPath, remote, ref) {
  const listed = run('git', ['ls-remote', remote, ref], repoPath, true);
  if (listed.status !== 0) throw new Error(`cannot reach ${remote} for report claim: ${listed.stderr.trim()}`);
  const sha = (listed.stdout || '').split(/\s+/)[0] || '';
  if (!sha) return { sha: '', holder: null };
  run('git', ['fetch', '--no-tags', remote, ref], repoPath, true);
  const body = run('git', ['cat-file', '-p', sha], repoPath, true);
  try {
    return { sha, holder: JSON.parse(body.stdout) };
  } catch {
    return { sha, holder: null };
  }
}

function isStale(holder, now) {
  if (!holder || !holder.ts) return true;
  return now.getTime() - Date.parse(holder.ts) > CLAIM_STALE_MS;
}

// A blob carries the holder and a nonce, so two holders can never produce the same object.
function writeBlob(repoPath, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onmhj-claim-'));
  const file = path.join(dir, 'claim.json');
  try {
    fs.writeFileSync(file, text);
    return run('git', ['hash-object', '-w', file], repoPath).stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Creates the claim with a create-only (or CAS-on-stale) push. Returns null when another holder keeps it;
// a repo without an upstream has no other device to coordinate with and always gets a local claim.
function acquireReportClaim(cfg, date, now = new Date()) {
  const repoPath = cfg.repoPath;
  const remote = claimRemote(repoPath);
  if (!remote) return { remote: '', ref: '', blob: '', repoPath, local: true };
  const ref = claimRef(date);
  const current = readClaim(repoPath, remote, ref);
  if (current.sha && !isStale(current.holder, now)) return null;
  const blob = writeBlob(repoPath, JSON.stringify({
    deviceId: cfg.deviceId,
    ts: now.toISOString(),
    nonce: crypto.randomBytes(8).toString('hex'),
  }) + '\n');
  const pushed = run('git', ['push', '--porcelain', `--force-with-lease=${ref}:${current.sha}`, remote, `${blob}:${ref}`], repoPath, true);
  if (pushed.status !== 0) return null;
  return { remote, ref, blob, repoPath };
}

// Deletes the claim only when it still holds this holder's blob.
function releaseReportClaim(claim) {
  if (!claim || claim.local) return false;
  const released = run(
    'git',
    ['push', '--porcelain', `--force-with-lease=${claim.ref}:${claim.blob}`, claim.remote, `:${claim.ref}`],
    claim.repoPath,
    true,
  );
  return released.status === 0;
}

module.exports = {
  CLAIM_STALE_MS,
  acquireReportClaim,
  claimRef,
  isStale,
  releaseReportClaim,
};
