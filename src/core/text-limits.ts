export const MAX_PROGRESS_TEXT_BYTES = 16_384;
export const PROGRESS_TRUNCATION_PREFIX = '…\n';
export const MAX_FAILURE_CODE_CODEPOINTS = 64;
export const MAX_FAILURE_SUMMARY_CODEPOINTS = 256;

export function truncateCodePoints(value: string, maxCodePoints: number): string {
  const codePoints = Array.from(value);
  return codePoints.length <= maxCodePoints
    ? value
    : codePoints.slice(0, maxCodePoints).join('');
}

/**
 * Return `text` unchanged when its UTF-8 byte length is within `maxBytes`;
 * otherwise retain the longest complete-code-point tail that fits together with
 * `prefix` inside `maxBytes` UTF-8 bytes (never splitting multi-byte UTF-8
 * characters or UTF-16 surrogate pairs).
 */
export function truncateProgressTextUtf8(
  text: string,
  maxBytes: number = MAX_PROGRESS_TEXT_BYTES,
  prefix: string = PROGRESS_TRUNCATION_PREFIX,
): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const prefixBytes = Buffer.byteLength(prefix, 'utf8');
  if (prefixBytes >= maxBytes) {
    return '';
  }
  const tailBudget = maxBytes - prefixBytes;
  let usedBytes = 0;
  let startIndex = text.length;
  let i = text.length;

  while (i > 0) {
    let codePointStart = i - 1;
    const unit = text.charCodeAt(codePointStart);
    let cpBytes: number;
    if (
      unit >= 0xdc00 &&
      unit <= 0xdfff &&
      codePointStart > 0 &&
      text.charCodeAt(codePointStart - 1) >= 0xd800 &&
      text.charCodeAt(codePointStart - 1) <= 0xdbff
    ) {
      codePointStart -= 1;
      cpBytes = 4;
    } else if (unit <= 0x7f) {
      cpBytes = 1;
    } else if (unit <= 0x7ff) {
      cpBytes = 2;
    } else {
      cpBytes = 3;
    }
    if (usedBytes + cpBytes > tailBudget) {
      break;
    }
    usedBytes += cpBytes;
    startIndex = codePointStart;
    i = codePointStart;
  }

  return prefix + text.slice(startIndex);
}

export function sanitizeFailureCode(code: string | null | undefined): string {
  const trimmed = (code ?? '').trim();
  const base = trimmed.length > 0 ? trimmed : 'RUNTIME_FAILED';
  return truncateCodePoints(base, MAX_FAILURE_CODE_CODEPOINTS);
}

export function sanitizeFailureSummary(summary: string | null | undefined): string | null {
  if (summary == null) {
    return null;
  }
  const trimmed = summary.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const clipped = truncateCodePoints(trimmed, MAX_FAILURE_SUMMARY_CODEPOINTS).trim();
  return clipped.length > 0 ? clipped : null;
}
