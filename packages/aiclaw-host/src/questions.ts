import type { Answer, Question } from '@aiclaw/host-adapter-sdk';

export const questionProtocol = 'aiclaw.mock.questions.v1';
export type Answered = Extract<Answer, { kind: 'answered' }>;
export type Card = { interactionId: string; questions: readonly Question[]; expiresAt: number };
export type QuestionCommand =
  | { action: 'answer'; interactionId: string; answer: Answered }
  | { action: 'cancel'; interactionId: string }
  | { action: 'revoke' };
export type QuestionUpdate =
  | { state: 'open'; card: Card }
  | { state: 'closed' | 'written' | 'confirmed' | 'rejected' | 'unknown'; interactionId: string }
  | { state: 'failed'; code: 'FULL_ACCESS_REQUIRED' | 'INVALID_QUESTION' | 'QUESTIONS_UNAVAILABLE' | 'HUMAN_ACTOR_REQUIRED' };

export function fields(value: unknown, ...allowed: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)));
}

const identifier = (id: unknown): id is string => typeof id === 'string' &&
  /^[a-zA-Z0-9_-]{1,64}$/.test(id) && !Object.hasOwn(Object.prototype, id);
const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) &&
  value.length <= 2048 && Buffer.byteLength(value) <= 2048 && Buffer.from(value).toString() === value && !/[\x00-\x09\x0b-\x1f\x7f]/.test(value);
const sensitive = /secret|pass(?:word|code|phrase)|api[ _-]?key|private[ _-]?key|token|credential|bearer\s|sk-[\w-]{8}|密码|密钥|私钥|口令|验证码|令牌/i;

export function validQuestions(value: unknown): value is readonly Question[] {
  if (!Array.isArray(value) || !value.length || value.length > 8) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!fields(item, 'id', 'text', 'secret', 'optional', 'multiple', 'freeText', 'options') ||
        item.secret !== false || !identifier(item.id) || ids.has(item.id) || !text(item.text) ||
        sensitive.test(item.id) || sensitive.test(item.text) ||
        typeof item.multiple !== 'boolean' || typeof item.freeText !== 'boolean' ||
        (item.optional !== undefined && typeof item.optional !== 'boolean')) return false;
    ids.add(item.id);
    if (item.options === undefined) {
      if (!item.freeText || item.multiple) return false;
      continue;
    }
    if (!Array.isArray(item.options) || !item.options.length || item.options.length > 16) return false;
    const keys = new Set<string>();
    const labels = new Set<string>();
    for (const option of item.options) {
      if (!fields(option, 'value', 'label') || !identifier(option.value) || !text(option.label) ||
          sensitive.test(option.value) || sensitive.test(option.label) ||
          keys.has(option.value) || labels.has(option.label)) return false;
      keys.add(option.value);
      labels.add(option.label);
    }
  }
  return Buffer.byteLength(JSON.stringify(value)) <= 16384;
}

export function validAnswer(questions: readonly Question[], input: unknown): input is Answered {
  if (!fields(input, 'kind', 'values') || input.kind !== 'answered' ||
      !fields(input.values, ...questions.map(item => item.id))) return false;
  for (const question of questions) {
    const value = input.values[question.id];
    if (question.optional && value === undefined) continue;
    if (!fields(value, 'selected', 'text')) return false;
    if (Object.keys(value).length === 0 && question.optional) continue;
    if (Object.hasOwn(value, 'text')) {
      if (!question.freeText || !text(value.text) || Object.hasOwn(value, 'selected')) return false;
    } else {
      const selected = value.selected;
      if (!Array.isArray(selected) || !selected.length || !question.options ||
          selected.length > (question.multiple ? question.options.length : 1) ||
          new Set(selected).size !== selected.length ||
          !selected.every(key => question.options!.some(option => option.value === key))) return false;
    }
  }
  return true;
}
