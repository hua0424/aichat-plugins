import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadHostConfig } from '../src/cli/config.js';

function configFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'aichat-config-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { AICHAT_HOME: home, AICHAT_HOST_ID: 'test-id', AICHAT_HOST_SECRET: 'test-secret' };
  return {
    load: (overrides: NodeJS.ProcessEnv = {}) => loadHostConfig({ ...env, ...overrides }),
    writeUrl: (serverUrl: string) => writeFileSync(join(home, 'host.json'), JSON.stringify({ serverUrl })),
  };
}

test('missing, empty or whitespace-only server URLs use the default', t => {
  const { load, writeUrl } = configFixture(t);
  const expected = 'http://huahome.top:18761';
  assert.equal(load().serverUrl, expected);
  for (const blank of ['', ' \t ']) {
    writeUrl(blank);
    assert.equal(load({ AICHAT_SERVER_URL: blank }).serverUrl, expected);
  }
});

test('nonblank environment URL overrides host.json and trailing slashes are removed', t => {
  const { load, writeUrl } = configFixture(t);
  writeUrl(' https://file.example.com/// ');
  assert.equal(load().serverUrl, 'https://file.example.com');
  assert.equal(load({ AICHAT_SERVER_URL: '  ' }).serverUrl, 'https://file.example.com');
  assert.equal(load({ AICHAT_SERVER_URL: ' http://env.example.com/ ' }).serverUrl, 'http://env.example.com');
});

test('invalid server URLs fail without falling back to the file or default', t => {
  const { load, writeUrl } = configFixture(t);
  for (const invalid of ['not a URL', 'ftp://example.com']) {
    writeUrl('https://file.example.com');
    assert.throws(() => load({ AICHAT_SERVER_URL: invalid }), /Invalid serverUrl/);
    writeUrl(invalid);
    assert.throws(() => load(), /Invalid serverUrl/);
  }
});

test('the default server URL still requires both Host credentials', t => {
  const { load } = configFixture(t);
  assert.throws(() => load({ AICHAT_HOST_ID: undefined }), /Missing hostId/);
  assert.throws(() => load({ AICHAT_HOST_SECRET: undefined }), /Missing hostSecret/);
});
