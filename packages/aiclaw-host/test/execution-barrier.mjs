// Imported only by the test's Host. The detached executor receives no preload.
import cp from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const path = name => join(process.env.HOME, name);
const audit = data => appendFileSync(path('ipc.jsonl'), JSON.stringify(data) + '\n');
const checkIPC = existsSync(path('check-ipc'));
function checkMessage(msg) {
  if (!checkIPC) return;
  const body = JSON.stringify(msg);
  const forbidden = [process.env.HOST_SYNTHETIC_SECRET, process.env.OPENAI_API_KEY,
    'instanceSecret', 'accessToken', 'authorization', 'PRIVATE-'];
  audit({ event: 'checked', type: msg.type, clean: !forbidden.some(value => body.includes(value)) });
}
function barrier(name, resume) {
  if (!existsSync(path('hold-' + name))) return resume();
  writeFileSync(path(name), '');
  const timer = setInterval(() => {
    if (existsSync(path('hold-' + name))) return;
    clearInterval(timer);
    resume();
  }, 10);
  return true;
}
const fork = cp.fork;
cp.fork = (...args) => {
  const child = fork(...args);
  const emit = child.emit.bind(child);
  const send = child.send.bind(child);
  child.send = (msg, ...rest) => {
    checkMessage(msg);
    if (msg.type === 'go') {
      audit({ event: 'go', key: msg.key });
      child.once('close', (code, signal) => audit({ event: 'exit', code, signal, key: msg.key, pid: child.pid }));
      return barrier('go', () => send(msg, ...rest));
    }
    if (msg.type === 'question' && msg.command.action === 'revoke') audit({ event: 'interrupt', key: msg.key });
    if (msg.type === 'start') audit({ event: 'start', skip: msg.skip, key: msg.key });
    return send(msg, ...rest);
  };
  child.emit = (event, ...args) => {
    const [msg] = args;
    if (event === 'message') checkMessage(msg);
    if (event === 'message' && msg?.type === 'opened') return barrier('opened', () => emit(event, ...args));
    if (event === 'message' && msg?.type === 'ended') {
      audit({ event: 'ended', key: msg.key, kind: msg.end.kind, ref: msg.end.evidence?.ref, idle: msg.idle });
      if (existsSync(path('foreign-end'))) msg.key = { ...msg.key, executionId: crypto.randomUUID() };
    }
    return emit(event, ...args);
  };
  return child;
};
syncBuiltinESMExports();
