import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const initial = '你好🚀\n接着';
export const tail = ' 最后✅';
export const summary = '已核对示例输入';
export const longBody = initial + tail + '猫'.repeat(87371) + '🍵\n';

export async function streamingScript(input, cwd, output) {
  const scenario = /^preview-([a-z]+)$/.exec(input)?.[1];
  if (!scenario) throw Error('Unknown preview script');
  const write = text => { output.text(text); return text; };
  const first = write('你好\uD83D') + write('\uDE80\r') + write('\n接着');
  output.privateFields();
  output.summary(summary);
  output.tool('native-call-PRIVATE-CREDENTIAL-1', 'start');
  output.tool('native-call-PRIVATE-CREDENTIAL-1', 'end');
  output.tool('native-call-PRIVATE-CREDENTIAL-2', 'start');
  output.tool('native-call-PRIVATE-CREDENTIAL-2', 'failed');
  const burst = scenario === 'burst' ? Array.from({ length: 70 }, () => write('速'.repeat(200))).join('') : '';
  if (scenario === 'secret') {
    output.summary('Bearer ' + 'SYNTHETIC-CREDENTIAL');
  }
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(cwd, 'release-' + scenario))) {
    if (Date.now() >= deadline) throw Error('Preview test release timed out');
    await delay(10);
  }
  if (scenario === 'long') return first + write(tail) + write(longBody.slice((initial + tail).length));
  return first + burst + write(tail);
}
