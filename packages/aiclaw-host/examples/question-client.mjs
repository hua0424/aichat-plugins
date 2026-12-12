import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export function questions(origin, runId, token, submission) {
  const url = new URL(origin);
  if (url.origin !== origin || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !['http:', 'https:'].includes(url.protocol) || !token) throw Error('Expected loopback origin and mock reader');
  return fetch(origin + '/api/v2/mock/runs/' + encodeURIComponent(runId) + '/questions', {
    redirect: 'error', signal: AbortSignal.timeout(5000), method: submission ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'X-AIClaw-Questions': 'aiclaw.mock.questions.v1',
      'Content-Type': 'application/json' },
    body: submission && JSON.stringify(submission),
  });
}

async function main() {
  const [, , origin, runId] = process.argv;
  const send = input => questions(origin, runId, process.env.AICLAW_MOCK_READER, input);
  const until = Date.now() + 90000;
  while (Date.now() < until) {
    const response = await send();
    if (!response.ok && response.status !== 409) throw Error('Question unavailable');
    const snapshot = await response.json();
    if (snapshot.state === 'terminal') return console.log('本轮结束');
    const card = snapshot.cards?.[0];
    if (!card) { await delay(150); continue; }
    console.log(JSON.stringify(card.questions, null, 2));
    console.log('输入一行 JSON 答案对象，或输入 cancel 取消本轮。');
    const lines = createInterface({ input: process.stdin });
    try {
      for await (const line of lines) {
        const { interactionId } = card;
        const result = await send(line === 'cancel' ? { action: 'cancel', interactionId } :
          { action: 'answer', interactionId, answer: { kind: 'answered', values: JSON.parse(line) } });
        if (result.status !== 202) throw Error('Submission rejected');
        return console.log('已受理，请在原会话查看结果。');
      }
      throw Error('Missing answer');
    } finally { lines.close(); }
  }
  throw Error('Timed out');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch { console.error('无法读取或提交，请检查本轮资格、题卡状态与输入。'); process.exitCode = 1; }
}
