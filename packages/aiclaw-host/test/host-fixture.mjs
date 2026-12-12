import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createMock } from './mock-server.mjs';

const cli = new URL('../dist/cli.js', import.meta.url).pathname;
const pin = (id, pkg = id) => ({ id, package: pkg, version: '1.0.0', export: 'adapter' });
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = 'fixture-instance-secret-not-for-executors';
const fixtureRuntime = root => {
  const url = new URL('./fake-runtime.mjs', import.meta.url);
  url.searchParams.set('audit', root);
  return url.href;
};
async function waitFor(check, label) {
  const until = Date.now() + 12_000;
  do {
    const result = check();
    if (result) return result;
    await delay(20);
  } while (Date.now() < until);
  assert.fail(`timed out: ${label}`);
}

async function world(t, limits, { streaming = false, questions = false, management, channels } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aiclaw-host-'));
  const configPath = join(root, 'config.jsonc');
  let clock = Date.now();
  async function server(port) {
    const mock = await createMock({ now: () => clock, root: join(root, 'server'), port, limits, streaming, questions, management, channels });
    mock.addInstance('a', secret);
    mock.addInstance('b', 'fixture-b');
    return mock;
  }
  let mock = await server();
  const children = new Set();
  t.after(async () => {
    // Let idle executors finish their close audit before removing the shared root.
    await Promise.all([...children].map(async child => {
      const exit = once(child, 'exit');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.kill('SIGTERM');
      try { await exit; }
      finally { clearTimeout(timeout); }
    }));
    await mock.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  function config(path, settings) { writeFileSync(path, '// local config\n' + JSON.stringify(settings)); }
  function launch(args, { path = configPath, tty = false, preload } = {}) {
    const command = tty ? '/usr/bin/script' : process.execPath;
    const childArgs = [...args, '--config', path];
    const nodeArgs = [cli, ...childArgs];
    const child = spawn(command, tty ? ['-qec', [process.execPath, ...nodeArgs].map(arg => JSON.stringify(arg)).join(' '), '/dev/null'] : nodeArgs, {
      env: { PATH: root, HOME: root, LANG: 'C.UTF-8', AICHAT_HOME: root, HOST_SYNTHETIC_SECRET: secret, OPENAI_API_KEY: 'fixture-key',
        ...(preload ? { NODE_OPTIONS: '--import=' + pathToFileURL(preload).href } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'exit');
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('exit', () => children.delete(child));
    return { child, done, output: () => stdout, error: () => stderr };
  }
  function start({ path = configPath, id = 'a', selector, preload } = {}) {
    const previous = mock.sockets.get(id);
    const proc = launch(selector ? ['start', '--instance', selector] : ['start'], { path, preload });
    return { ...proc, ready: () => waitFor(() => mock.sockets.get(id) !== previous && mock.sockets.get(id),
      `ready ${id}: ${proc.error()}`) };
  }
  function settings(path) {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\/\/.*\n/, ''));
  }
  const ledgerPath = (id = 'a') => join(root, 'v2', sha(JSON.stringify([mock.origin, id])), 'ledger.json');
  function ledger(id = 'a') {
    const path = ledgerPath(id);
    return existsSync(path) ? read(path) : { deliveries: {}, sessions: {} };
  }
  function installEcho({ streaming = false } = {}) {
    const dir = join(root, 'node_modules', '@example', 'aiclaw-echo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@example/aiclaw-echo', version: '1.0.0', type: 'module', exports: { import: './index.js' } }));
    writeFileSync(join(dir, 'index.js'), `
      import { adapter as echo } from ${JSON.stringify(import.meta.resolve('@example/aiclaw-echo'))};
      import { streamingScript } from ${JSON.stringify(new URL('./streaming-script.mjs', import.meta.url).href)};
      import { appendFileSync, existsSync, readFileSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      import { join } from 'node:path';
      appendFileSync(${JSON.stringify(join(root, 'echo.jsonl'))},
        JSON.stringify({ event: 'import', env: Object.keys(process.env) }) + '\\n');
      function log(cwd, event, data = {}) {
        appendFileSync(join(cwd, 'echo.jsonl'), JSON.stringify({ event, ...data }) + '\\n');
      }
      const streaming = ${streaming};
      const capabilities = streaming ? ['textDelta', 'thinkingSummary', 'tools'] : ['textDelta'];
      export const adapter = { ...echo,
        frameworks: [{ id: 'echo', capabilities }],
        async probe(config) {
          log(config.cwd, 'probe', { env: Object.keys(process.env), config });
          const probe = await echo.probe(config);
          return probe.ok ? { ...probe, capabilities } : probe;
        },
        async open(config, ready, target) {
          log(config.cwd, 'open', { env: Object.keys(process.env), config, ready, target, pid: process.pid });
          const session = await echo.open(config, ready, target);
          return { ...session, capabilities,
            async run(key, input, emit) {
              log(config.cwd, 'prompt', { key, input, pid: process.pid });
              if (streaming) {
                let seq = 0;
                const text = await streamingScript(input.text, config.cwd, {
                  text: text => emit({ seq: ++seq, kind: 'text_delta', messageId: 'echo', text }),
                  summary: text => emit({ seq: ++seq, kind: 'thinking_summary', visibility: 'public', text }),
                  tool: (callId, phase) => emit({ seq: ++seq, kind: 'tool', callId, phase,
                    label: 'PRIVATE-TOOL-LABEL', input: 'PRIVATE-TOOL-INPUT', output: 'PRIVATE-TOOL-OUTPUT' }),
                  privateFields() {
                    emit({ seq: ++seq, kind: 'question', requestId: 'PRIVATE-REQUEST',
                      questions: [{ text: 'PRIVATE-QUESTION' }] });
                    emit({ seq: ++seq, kind: 'thinking_summary', visibility: 'internal', text: 'PRIVATE-RAW-REASONING' });
                  },
                });
                const result = await session.run(key, { ...input, text }, () => {});
                setTimeout(() => emit({ seq: ++seq, kind: 'thinking_summary', visibility: 'public', text: 'PRIVATE-LATE-EVENT' }), 10);
                return result;
              }
              while (input.text === 'hold' && !existsSync(join(config.cwd, 'release'))) await delay(20);
              if (input.text === 'scripted-result')
                input = { ...input, text: JSON.parse(readFileSync(join(config.cwd, 'result.json'), 'utf8')) };
              return session.run(key, input, emit);
            },
            async close() { await session.close(); log(config.cwd, 'close'); },
          };
        },
      };
    `);
    return pin('example.echo', '@example/aiclaw-echo');
  }
  function installCodex(id, framework = 'codex') {
    const dir = join(root, 'node_modules', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: id, version: '1.0.0', type: 'module', exports: { import: './index.js' }}));
    writeFileSync(join(dir, 'index.js'), `
      import { appendFileSync, existsSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      import { join } from 'node:path';
      export const adapter = {
        spiVersion: 1, id: ${JSON.stringify(id)}, frameworks: [{ id: ${JSON.stringify(framework)}, capabilities: ['resume'] }],
        async probe(config) {
          const gate = join(config.cwd, 'probe-gate');
          if (existsSync(gate)) {
            appendFileSync(join(config.cwd, ${JSON.stringify(id + '.jsonl')}),
              JSON.stringify({ event: 'probe-gated', persona: config.persona }) + '\\n');
            while (existsSync(gate)) await delay(20);
          }
          if (config.model !== 'fixture') return { ok: false };
          return { ok: true, nativeVersion: 'test-1', installationId: 'test-pin', capabilities: ['resume'] };
        },
        async open(config, ready, target) {
          const nativeRef = target.nativeRef ?? crypto.randomUUID();
          const log = (event, extra) => appendFileSync(join(config.cwd, ${JSON.stringify(id + '.jsonl')}),
            JSON.stringify({ event, ...extra }) + '\\n');
          log('open', { target: target.kind, persona: config.persona });
          return { nativeRef, capabilities: ['resume'],
            async run(key, input) {
              log('prompt', { key, input });
              return { kind: 'completed', text: input.text, evidence: { ref: JSON.stringify([key.executionId, key.attempt]) } };
            },
            async close() { log('close'); },
            async cancel() { return 'not_active'; },
          };
        },
      };
    `);
    return pin(id);
  }
  function events(type, event) {
    const file = join(root, type + '.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).filter(line => !event || line.event === event);
  }
  return {
    root, configPath, config, get mock() { return mock; }, launch, start, settings, ledger, ledgerPath, installEcho, installCodex, events,
    async restartMock() {
      const port = Number(new URL(mock.origin).port);
      await mock.close();
      mock = await server(port);
    },
    now: () => clock,
    tick: ms => { clock += ms; },
    base: agent => ({ origin: mock.origin, aiclawId: 'a', instanceSecret: secret,
      agent: { cwd: root, permission: 'full', ...agent } }),
    waitDelivery: (id, predicate) => waitFor(() => {
      const entry = ledger().deliveries['#' + id];
      return entry && predicate(entry) && entry;
    }, id),
  };
}

export { fixtureRuntime, read, secret, sha, waitFor, world };
