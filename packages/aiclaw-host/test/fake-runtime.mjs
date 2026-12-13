import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scriptedRuntime } from '@botiverse/oar/testing';

const audit = new URL(import.meta.url).searchParams.get('audit');
function checkpoint(event) {
  if (audit) appendFileSync(join(audit, 'oar.jsonl'), JSON.stringify({ event, env: Object.keys(process.env) }) + '\n');
}
checkpoint('import');

const scripted = scriptedRuntime({
  id: 'fixture', model: 'fixture',
  async turn({ input, images, options, say, exit }) {
    const log = join(options.cwd, 'oar.jsonl');
    const capture = (event, data = {}) => appendFileSync(log, JSON.stringify({ event, ...data }) + '\n');
    capture('prompt', { input, env: Object.keys(process.env), model: options.model,
      images: images.map(image => ({ path: image.path, mime: image.mediaType, bytes: readFileSync(image.path).toString('hex') })) });
    if (input === 'hold') {
      while (!existsSync(join(options.cwd, 'release'))) await delay(20);
    }
    if (input === 'scripted-result') return say(JSON.parse(readFileSync(join(options.cwd, 'result.json'), 'utf8')));
    if (input === 'unknown') return exit();
    if (input === 'inline-max' || input === 'inline-over') {
      say('猫'.repeat(87381) + (input === 'inline-max' ? '\r\n' : 'x\r\n'));
      return;
    }
    say(images.length ? 'image verified' : input);
    if (input === 'hold') capture('returned');
  },
});

function audited(base) {
  return {
    ...base,
    installation(options) { checkpoint('probe'); return base.installation(options); },
    sessionCapabilities(installation) { return { ...base.sessionCapabilities(installation), images: true }; },
    withPlacement(placement) { return audited(base.withPlacement(placement)); },
    async session(installation, options) {
      const log = join(options.cwd, 'oar.jsonl');
      const capture = (event, data = {}) => appendFileSync(log, JSON.stringify({ event, ...data }) + '\n');
      capture('open', { target: options.resume ? 'resume' : 'create', env: Object.keys(process.env), options });
      const session = await base.session(installation, options);
      return { ...session, async dispose() { await session.dispose(); capture('close'); } };
    },
  };
}
export const runtime = audited(scripted);
