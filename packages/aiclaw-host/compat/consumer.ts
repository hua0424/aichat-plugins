import { Host, discover } from '@aiclaw/host';
import { adapter } from '@example/aiclaw-echo';
import type { Capability, HostAdapter, PublicEvent, End, SocialRequest, Answer } from '@aiclaw/host-adapter-sdk';

const external: HostAdapter = adapter;
const caps: Capability[] = ['resume', 'textDelta', 'thinkingSummary', 'tools', 'questions', 'images', 'social'];
const summary: PublicEvent = { seq: 1, kind: 'thinking_summary', visibility: 'public', text: 'ok' };
const request: SocialRequest = { action: 'listRooms' };
const decline: Answer = { kind: 'declined', reason: 'HUMAN_ACTOR_REQUIRED' };
// @ts-expect-error incompatible SPI major
const wrong: HostAdapter = { ...external, spiVersion: 2 };
// @ts-expect-error cancel acceptance alone cannot prove a terminal state
const stopped: End = { kind: 'aborted' };
// @ts-expect-error image output must carry bytes tied to this attempt
const file: End = { kind: 'completed', text: '', image: { path: 'file.png' }, evidence: { ref: 'ref' } };
// @ts-expect-error OAR runtime types are outside the public SPI
import type { Runtime } from '@aiclaw/host-adapter-sdk';
