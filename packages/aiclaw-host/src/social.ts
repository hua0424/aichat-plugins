import type { SocialRequest, SocialResult } from '@aiclaw/host-adapter-sdk';
import { validOutput } from './images.js';
import { fields } from './questions.js';
import { alias } from './resources.js';

export const socialProtocol = 'aiclaw.mock.social.v1';
const uuid = (id: unknown) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
function target(value: unknown) {
  return fields(value, 'roomId', 'channelId', 'grant', 'targetId') && alias(value.roomId) &&
    alias(value.channelId) && typeof value.grant === 'string' && /^[a-f0-9]{64}$/.test(value.grant) &&
    (!Object.hasOwn(value, 'targetId') || alias(value.targetId));
}

export function validSocial(req: unknown, attempt: string): req is SocialRequest {
  if (!fields(req, 'action', 'query', 'requestId', 'to', 'invitation', 'accept', 'target', 'image', 'text')) return false;
  switch (req.action) {
    case 'findPeople': return fields(req, 'action', 'query') && alias(req.query);
    case 'listRequests':
    case 'listRooms': return fields(req, 'action');
    case 'requestFriend': return fields(req, 'action', 'requestId', 'to') && alias(req.requestId) && alias(req.to);
    case 'respondFriend': return fields(req, 'action', 'requestId', 'invitation', 'accept') &&
      alias(req.requestId) && uuid(req.invitation) && typeof req.accept === 'boolean';
    case 'readMessages': return fields(req, 'action', 'target') && target(req.target);
    case 'sendMessage': return fields(req, 'action', 'requestId', 'target', 'text') && alias(req.requestId) &&
      target(req.target) && typeof req.text === 'string' && !!req.text.trim() && Buffer.byteLength(req.text) <= 262144 &&
      Buffer.from(req.text).toString() === req.text;
    case 'sendImage': return fields(req, 'action', 'requestId', 'target', 'image') && alias(req.requestId) &&
      target(req.target) && validOutput(req.image, attempt);
    default: return false;
  }
}

// Never relay raw HTTP bodies, framework diagnostics or extra fields into the executor.
export function validSocialResult(value: unknown, action: SocialRequest['action']): value is SocialResult {
  if (fields(value, 'error') && typeof value.error === 'string')
    return ['FORBIDDEN', 'REQUEST_CONFLICT', 'REPLY_IN_CURRENT_RUN', 'INVALID_ARGUMENT'].includes(value.error);
  switch (action) {
    case 'findPeople': return fields(value, 'people') && Array.isArray(value.people) && value.people.every(alias);
    case 'requestFriend': return fields(value, 'invitation') && uuid(value.invitation);
    case 'respondFriend': return fields(value, 'accepted') && typeof value.accepted === 'boolean';
    case 'listRequests': return fields(value, 'requests') && Array.isArray(value.requests) &&
      value.requests.every(r => fields(r, 'invitation', 'from') && uuid(r.invitation) && alias(r.from));
    case 'listRooms': return fields(value, 'rooms') && Array.isArray(value.rooms) && value.rooms.every(target);
    case 'readMessages': return fields(value, 'messages') && Array.isArray(value.messages) &&
      value.messages.every(m => fields(m, 'messageId', 'senderId', 'text', 'images') && alias(m.senderId) &&
        typeof m.messageId === 'string' && /^(message-|reply-)[a-f0-9-]+$/.test(m.messageId) &&
        typeof m.text === 'string' && (!Object.hasOwn(m, 'images') || (Array.isArray(m.images) && m.images.every(uuid))));
    case 'sendImage':
    case 'sendMessage': return fields(value, 'messageId') && typeof value.messageId === 'string' &&
      /^message-[a-f0-9-]{36}$/.test(value.messageId);
  }
}
