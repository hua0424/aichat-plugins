#!/usr/bin/env node
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { candidate, discover, readConfig, saveDefault } from './config.js';
import { Host, ProtocolError } from './host.js';
import { opaque, sha } from './protocol.js';

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const configArg = args.indexOf('--config');
  const configPath = configArg < 0 ? resolve(process.env.AICHAT_HOME ?? join(homedir(), '.aichat'), 'config.jsonc')
    : resolve(args[configArg + 1]);
  const instanceArg = args.indexOf('--instance');
  if (instanceArg >= 0 && !opaque(args[instanceArg + 1])) throw Error('Instance ID required');
  const selector = instanceArg < 0 ? undefined : args[instanceArg + 1];
  const settings = readConfig(configPath, selector);
  const { aiclawId, instanceSecret, agent } = settings.aiclawV2;
  if (command === 'discover') {
    console.log(JSON.stringify(await discover(settings, configPath, agent.frameworkId), null, 2));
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
      available.forEach((item, index) => console.log(index + 1, JSON.stringify(item)));
      const prompt = createInterface({ input: stdin, output: stdout });
      try { selected = available[Number(await prompt.question('Adapter number? ')) - 1]; }
      finally { prompt.close(); }
      if (!selected) throw Error('Invalid selection');
    }
    saveDefault(configPath, selected.address);
    return;
  }
  if (command !== 'start' || process.platform !== 'linux') throw Error('Use discover, configure, or start (Linux)');
  const origin = new URL(settings.aiclawV2.origin);
  if (origin.origin !== settings.aiclawV2.origin ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname))) ||
      !opaque(aiclawId) || !opaque(instanceSecret)) throw Error('Invalid instance config');
  process.umask(0o077);
  const home = resolve(process.env.AICHAT_HOME ?? join(homedir(), '.aichat'));
  const root = join(home, 'v2', sha(JSON.stringify([origin.origin, aiclawId])));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  const lock = new DatabaseSync(join(root, 'host.lock'), { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    const host = new Host(configPath, root, selector, settings.aiclawV2);
    const stop = () => host.stop();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try { await host.run(); }
    finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  } finally { lock.close(); }
}

try { await main(); }
catch (error) {
  console.error(error instanceof ProtocolError ? `AIClaw Host ${error.stage} - ${error.message}` :
    'AIClaw Host could not start or apply the requested configuration');
  process.exitCode = 1;
}
