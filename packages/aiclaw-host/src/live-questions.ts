import { fields, validAnswer, type Card, type QuestionCommand, type QuestionUpdate } from './questions.js';

export interface QuestionLedger {
  interactions?: Record<string, 'open' | 'accepted' | 'closed' | 'written' | 'confirmed' | 'rejected' | 'unknown'>;
  questionFailure?: Extract<QuestionUpdate, { state: 'failed' }>['code'];
}

export function invalidateQuestions(ledger: QuestionLedger) {
  if (!ledger.interactions) return;
  for (const [id, state] of Object.entries(ledger.interactions)) {
    if (state === 'open') ledger.interactions[id] = 'closed';
    if (state === 'accepted') ledger.interactions[id] = 'unknown';
  }
}

// The ledger contains only opaque interaction IDs and receipt states. Cards live
// exactly as long as the owning execution. Reconnecting readers query this map.
export class LiveQuestions {
  readonly #cards = new Map<string, Card>();
  constructor(readonly ledger: QuestionLedger, readonly save: (waiting: boolean) => void,
    readonly send: (message: QuestionCommand) => void) {}

  #persist() {
    const writing = Object.values(this.ledger.interactions ?? {}).includes('accepted');
    this.save(this.#cards.size > 0 || writing);
  }

  update(event: QuestionUpdate) {
    const states = this.ledger.interactions ??= {};
    if (event.state === 'failed') this.ledger.questionFailure = event.code;
    else if (event.state === 'open') {
      const { interactionId } = event.card;
      if (Object.hasOwn(states, interactionId)) return;
      states[interactionId] = 'open';
      this.#cards.set(interactionId, event.card);
    } else {
      this.#cards.delete(event.interactionId);
      states[event.interactionId] = event.state;
    }
    this.#persist();
  }

  request(input: unknown) {
    if (!fields(input, 'action', 'interactionId', 'answer')) return { status: 400 };
    if (input.action === 'read' && fields(input, 'action')) {
      const cards = [...this.#cards.values()].filter(card => card.expiresAt > Date.now());
      return { status: 200, cards };
    }
    if (input.action === 'revoke' && fields(input, 'action')) {
      this.#cards.clear();
      invalidateQuestions(this.ledger);
      this.save(false);
      this.send({ action: 'revoke' });
      return { status: 202 };
    }
    const id = input.interactionId;
    if (typeof id !== 'string') return { status: 400 };
    const card = this.#cards.get(id);
    if (!card || card.expiresAt <= Date.now()) return { status: 409 };
    if (input.action === 'cancel' && fields(input, 'action', 'interactionId')) {
      this.#cards.clear();
      invalidateQuestions(this.ledger);
      this.save(false);
      this.send({ action: 'cancel', interactionId: id });
    } else if (input.action === 'answer' && validAnswer(card.questions, input.answer)) {
      this.#cards.delete(id);
      this.ledger.interactions![id] = 'accepted';
      this.#persist();
      this.send({ action: 'answer', interactionId: id, answer: input.answer });
    } else return { status: 400 };
    return { status: 202 };
  }
}
