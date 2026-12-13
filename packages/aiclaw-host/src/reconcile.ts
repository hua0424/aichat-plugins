import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sessionKey } from './channels.js';
import { readLocal } from './config.js';
import type { Ledger } from './host.js';
import { identity, type ExecutorIdentity, type ProcessIdentity } from './managed.js';
import { opaque, sha } from './protocol.js';

// A dead leader no longer proves who owns a numeric PGID. Capture positive
// parentage while the actual executor is still attached to this writer.
export function observeChildren(unit: ExecutorIdentity): ProcessIdentity[] {
  if (process.platform !== 'linux') return [];
  const peers: ProcessIdentity[] = [];
  try {
    const path = '/proc/' + unit.pid + '/task/' + unit.pid + '/children';
    for (const id of readFileSync(path, 'utf8').trim().split(/\s+/).slice(0, 64)) {
      if (!id) continue;
      const child = identity(Number(id));
      if (child && child.parent === unit.pid && child.group === unit.pid && child.session === unit.pid)
        peers.push(child);
    }
    const leader = identity(unit.pid);
    if (leader?.parent === process.pid && leader.start === unit.start && leader.session === unit.pid &&
        leader.group === unit.pid) return peers;
  } catch { /* a partial view cannot establish ownership */ }
  return [];
}

export function reconcile(home: string, path: string, selector: string | undefined, runId: string, stop: boolean) {
  const config = readLocal(path);
  const local = selector ? config.aiclawV2Instances?.[selector] : config.aiclawV2;
  const managed = selector && config.mockHost && Object.hasOwn(config.mockHost.catalogs, selector);
  if (managed && local) throw Error('Ambiguous instance');
  const origin = managed ? config.mockHost!.origin : local?.origin;
  const id = managed ? selector : local?.aiclawId;
  if (!origin || !id || (selector && selector !== id) || !opaque(runId)) throw Error('Unknown instance');
  const root = join(home, 'v2', sha(JSON.stringify([origin, id])));
  const lock = stop ? new DatabaseSync(join(root, 'host.lock'), { timeout: 0 }) : undefined;
  try {
    lock?.exec('BEGIN IMMEDIATE');
    const ledger: Ledger = JSON.parse(readFileSync(join(root, 'ledger.json'), 'utf8'));
    const matches = Object.values(ledger.deliveries).filter(item => item.runId === runId);
    const d = matches[0];
    if (matches.length !== 1 || d.input.targetAiclawId !== id) throw Error('Unknown run');
    const unit = d.executor;
    const session = ledger.sessions[sessionKey(d.input)];
    const held = session?.slot === runId;
    const unknown = { phase: d.phase, held, evidence: 'unknown' };
    if (process.platform !== 'linux' || !unit || !held || d.phase !== 'recovering' || d.key?.runId !== runId ||
        d.key.generation !== session.generation || unit.attempt !== d.key.attempt || unit.executionId !== d.key.executionId ||
        !opaque(unit.attempt) || !opaque(unit.executionId) || !Number.isSafeInteger(unit.pid) || unit.pid <= 1 ||
        unit.group !== unit.pid || unit.session !== unit.pid ||
        unit.bootId !== readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()) {
      if (stop) throw Error('No verified recovering unit');
      return unknown;
    }
    const live = [...(d.children ?? []), unit].filter(item => {
      if (!Number.isSafeInteger(item.pid) || item.pid <= 1 ||
          (item !== unit && item.parent !== unit.pid) || item.group !== unit.pid || item.session !== unit.pid) return false;
      const current = identity(item.pid);
      return current && current.start === item.start && current.group === unit.pid && current.session === unit.pid;
    });
    if (!live.length) {
      if (stop) throw Error('No verified member');
      return unknown;
    }
    if (stop) {
      // Signal only a pinned process handle. Never fall back to kill(pid) or killpg.
      execFileSync('/usr/bin/python3', ['-I', '-S', fileURLToPath(new URL('../linux-stop.py', import.meta.url))],
        { env: {}, stdio: ['pipe', 'ignore', 'ignore'], input: JSON.stringify({ unit, live }), timeout: 5000 });
    }
    // Even a successful signal does not prove the native turn has stopped.
    return { phase: d.phase, held, evidence: stop ? 'stop_requested' : 'live', members: live.length };
  } finally { lock?.close(); }
}
