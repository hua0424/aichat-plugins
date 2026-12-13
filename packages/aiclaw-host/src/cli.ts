#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { startInstance, supervise } from './supervisor.js';
import { candidate, discover, readConfig, saveDefault } from './config.js';
import { reconcile } from './reconcile.js';
import { ProtocolError } from './host.js';
import { opaque } from './protocol.js';

// The installation lock contains local package paths. Display only a stable fingerprint.
function display(key: string, value: unknown) {
  return key === 'installationId' && typeof value === 'string'
    ? 'sha256:' + createHash('sha256').update(value).digest('hex') : value;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const configArg = args.indexOf('--config');
  const configPath = configArg < 0 ? resolve(process.env.AICHAT_HOME ?? join(homedir(), '.aichat'), 'config.jsonc')
    : resolve(args[configArg + 1]);
  const instanceArg = args.indexOf('--instance');
  if (instanceArg >= 0 && !opaque(args[instanceArg + 1])) throw Error('Instance ID required');
  const selector = instanceArg < 0 ? undefined : args[instanceArg + 1];
  const home = resolve(process.env.AICHAT_HOME ?? join(homedir(), '.aichat'));
  if (command === 'serve') {
    process.umask(0o077);
    const shutdown = new AbortController();
    process.once('SIGTERM', () => shutdown.abort());
    process.once('SIGINT', () => shutdown.abort());
    return supervise(home, configPath, shutdown.signal);
  }
  if (command === 'reconcile') {
    const run = args.indexOf('--run');
    const flags = ['--config', '--instance', '--run', '--stop'];
    const used = new Set<string>();
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (!flags.includes(flag) || used.has(flag)) throw Error('Invalid option');
      used.add(flag);
      if (flag !== '--stop' && (!args[++i] || args[i].startsWith('--'))) throw Error('Missing option');
    }
    if (run < 0) throw Error('Run ID required');
    console.log(JSON.stringify(reconcile(home, configPath, selector, args[run + 1], used.has('--stop'))));
    return;
  }
  const settings = readConfig(configPath, selector);
  const { aiclawId, instanceSecret, agent } = settings.aiclawV2;
  if (command === 'doctor') {
    const candidates = await discover(settings, configPath, agent.frameworkId);
    const ready = candidates.filter(item => 'ready' in item);
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version,
      adapters: ready.map(item => ({ id: item.pin.id, version: item.pin.version })) }));
    const stored = agent.adapterId === undefined ? settings.agentDefaults?.[agent.frameworkId] : undefined;
    const selected = agent.adapterId ?? stored?.adapterId;
    if ((stored && stored.frameworkId !== agent.frameworkId) ||
        !ready.some(item => selected === undefined || selected === item.pin.id)) process.exitCode = 1;
    return;
  }
  if (command === 'discover') {
    console.log(JSON.stringify(await discover(settings, configPath, agent.frameworkId), display, 2));
    return;
  }
  if (command === 'configure') {
    const address = settings.agentDefaults?.[agent.frameworkId];
    const requested = args.indexOf('--adapter');
    if (requested >= 0 || agent.adapterId !== undefined || address !== undefined) {
      const chosen = requested >= 0 ? { adapterId: args[requested + 1], frameworkId: agent.frameworkId }
        : agent.adapterId !== undefined ? { adapterId: agent.adapterId, frameworkId: agent.frameworkId } : address!;
      if (chosen.frameworkId !== agent.frameworkId) throw Error('Invalid stored framework');
      await candidate(settings, configPath, chosen);
      if (requested >= 0) saveDefault(configPath, chosen);
      return;
    }
    if (args.includes('--non-interactive') || !stdin.isTTY || !stdout.isTTY) throw Error('Explicit adapter required');
    const available = (await discover(settings, configPath, agent.frameworkId)).filter(item => 'ready' in item);
    if (!available.length) throw Error('No available adapter');
    let selected = available[0];
    if (available.length > 1) {
      available.forEach((item, index) => console.log(index + 1, JSON.stringify(item, display)));
      const prompt = createInterface({ input: stdin, output: stdout });
      try { selected = available[Number(await prompt.question('Adapter number? ')) - 1]; }
      finally { prompt.close(); }
      if (!selected) throw Error('Invalid selection');
    }
    saveDefault(configPath, selected.address);
    return;
  }
  if (command !== 'start') throw Error('Use discover, configure, or start');
  const origin = new URL(settings.aiclawV2.origin);
  if (origin.origin !== settings.aiclawV2.origin ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname))) ||
      !opaque(aiclawId) || !opaque(instanceSecret)) throw Error('Invalid instance config');
  process.umask(0o077);
  const host = startInstance(home, configPath, settings, selector);
  process.once('SIGTERM', host.stop);
  process.once('SIGINT', host.stop);
  // Windows has no POSIX TERM. An explicitly supervised launch can
  // request graceful shutdown by closing its private stdin pipe.
  const piped = args.includes('--stop-on-eof');
  if (piped) stdin.once('end', host.stop).resume();
  try { await host.done; }
  finally {
    if (piped) stdin.off('end', host.stop).pause();
    process.off('SIGTERM', host.stop);
    process.off('SIGINT', host.stop);
  }
}

try { await main(); }
catch (error) {
  console.error(error instanceof ProtocolError ? `AIClaw Host ${error.stage} - ${error.message}` :
    error instanceof Error && error.message === 'ALREADY_RUNNING' ? 'ALREADY_RUNNING' :
    'AIClaw Host could not start or apply the requested configuration');
  process.exitCode = 1;
}
