import { fileURLToPath } from 'node:url';
import { channelExample, selection } from './channels.mjs';

export const protocol = 'aiclaw.mock.run-cancel.v1';
export function cancel(origin, runId, reader, body = {}, version = protocol) {
  return fetch(origin + '/api/v2/mock/runs/' + encodeURIComponent(runId) + '/cancel', {
    method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + reader,
      'X-AIClaw-Run-Cancel': version, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

export async function scenario(t, runtime, enabled = true) {
  const api = await channelExample(t, { prepare(w, settings) { settings.mockHost.runCancel = enabled; } });
  await api.create('first', selection());
  const dm = api.client();
  await dm.configure(runtime);
  return { ...api, dm };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const runtime of ['standalone', 'questions']) {
    let cleanup;
    try {
      const { dm, w, card, finish } = await scenario({ after: fn => { cleanup = fn; } }, runtime);
      const run = await dm.message('route');
      await card(run.record);
      const response = await cancel(w.mock.origin, run.record.runId, w.mock.interactions.reader(run.record));
      const { pointer } = await finish(run);
      if (response.status !== 202 || pointer.state !== 'CANCELLED') throw Error('Missing cancellation evidence');
      console.log(runtime, response.status, pointer.state, w.mock.counters.replies);
    } finally { await cleanup?.(); }
  }
}
