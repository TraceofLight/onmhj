const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { resolveCodexExecutable } = require('../bin/cli/report-backend');

const env = {
  APPDATA: 'C:\\appdata',
  LOCALAPPDATA: 'C:\\local',
  PATH: ['C:\\tools', 'C:\\bin'].join(path.delimiter),
};
const appInstall = path.join('C:\\local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
const pathInstall = path.join('C:\\bin', 'codex.exe');
const isNpmPackage = candidate => candidate.includes(path.join('npm', 'node_modules'));
const existing = paths => candidate => paths.includes(candidate);

test('ONMHJ_CODEX_EXECUTABLE overrides every lookup', () => {
  const resolved = resolveCodexExecutable({ ...env, ONMHJ_CODEX_EXECUTABLE: 'custom-codex' }, () => false, 'win32');
  assert.equal(resolved, 'custom-codex');
});

test('non-Windows platforms use the codex command from PATH', () => {
  assert.equal(resolveCodexExecutable(env, () => false, 'linux'), 'codex');
});

test('Windows prefers the npm package when it is installed', () => {
  const resolved = resolveCodexExecutable(env, candidate => isNpmPackage(candidate) || candidate === appInstall, 'win32');
  assert.ok(isNpmPackage(resolved), resolved);
});

test('Windows falls back to the Codex app install when npm is absent', () => {
  assert.equal(resolveCodexExecutable(env, existing([appInstall, pathInstall]), 'win32'), appInstall);
});

test('Windows falls back to a codex.exe on PATH when npm and the app are absent', () => {
  assert.equal(resolveCodexExecutable(env, existing([pathInstall]), 'win32'), pathInstall);
});

test('Windows reports how to fix the setup when no Codex executable exists', () => {
  assert.throws(
    () => resolveCodexExecutable(env, () => false, 'win32'),
    /native Codex executable not found.*ONMHJ_CODEX_EXECUTABLE/,
  );
});
