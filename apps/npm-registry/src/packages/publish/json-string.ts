import { malformedJson } from './failures.ts';

/**
 * Four hexadecimal digits in a JSON Unicode escape.
 */
const HEX_QUAD = /^[0-9a-f]{4}$/iu;

/**
 * JSON requires unescaped code units below space to be rejected.
 */
const FIRST_UNESCAPED_CODE_UNIT = 0x20;

/**
 * UTF-16 code unit for `"`.
 */
const QUOTE_CODE_UNIT = 0x22;

/**
 * UTF-16 code unit for `\`.
 */
const BACKSLASH_CODE_UNIT = 0x5c;

/**
 * Number of code units following `\` in a `\uXXXX` escape (`u` plus four hex digits).
 */
const UNICODE_ESCAPE_TAIL_LENGTH = 5;

/**
 * Result of scanning one buffered UTF-16 text window for JSON string contents.
 */
export type ScannedStringWindow = {
  /**
   * Decoded text emitted from this window.
   */
  chunk: string;

  /**
   * New cursor position in the window after scanning.
   */
  nextPosition: number;

  /**
   * Whether the string's closing `"` was reached in this window.
   */
  closed: boolean;

  /**
   * Whether a `\` escape sequence straddled the end of this window and must be completed across a
   * refill.
   */
  pendingEscape: boolean;
};

/**
 * Finds the next closing quote, backslash escape, or illegal C0 control character in `text`.
 */
function findStringBoundary(text: string, start: number): number {
  for (let index = start; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === QUOTE_CODE_UNIT ||
      code === BACKSLASH_CODE_UNIT ||
      code < FIRST_UNESCAPED_CODE_UNIT
    ) {
      return index;
    }
  }

  return text.length;
}

/**
 * Decodes one JSON escape synchronously when its full sequence fits inside `text` starting at
 * `position`, returning null when the sequence straddles a refill boundary.
 */
function tryInlineEscape(
  text: string,
  position: number,
): { value: string; nextPosition: number } | null {
  if (position >= text.length) {
    return null;
  }

  const escaped = text.charAt(position);
  switch (escaped) {
    case '"':
    case '\\':
    case '/':
      return { value: escaped, nextPosition: position + 1 };
    case 'b':
      return { value: '\b', nextPosition: position + 1 };
    case 'f':
      return { value: '\f', nextPosition: position + 1 };
    case 'n':
      return { value: '\n', nextPosition: position + 1 };
    case 'r':
      return { value: '\r', nextPosition: position + 1 };
    case 't':
      return { value: '\t', nextPosition: position + 1 };
    case 'u': {
      if (position + UNICODE_ESCAPE_TAIL_LENGTH > text.length) {
        return null;
      }

      const digits = text.slice(position + 1, position + UNICODE_ESCAPE_TAIL_LENGTH);
      if (!HEX_QUAD.test(digits)) {
        throw malformedJson();
      }

      return {
        value: String.fromCharCode(Number.parseInt(digits, 16)),
        nextPosition: position + UNICODE_ESCAPE_TAIL_LENGTH,
      };
    }
    default:
      throw malformedJson();
  }
}

/**
 * Reads one JSON escape sequence across transport windows using `nextCharacter`.
 */
export async function readCrossWindowEscape(nextCharacter: () => Promise<string>): Promise<string> {
  const escaped = await nextCharacter();
  switch (escaped) {
    case '"':
    case '\\':
    case '/':
      return escaped;
    case 'b':
      return '\b';
    case 'f':
      return '\f';
    case 'n':
      return '\n';
    case 'r':
      return '\r';
    case 't':
      return '\t';
    case 'u': {
      const d0 = await nextCharacter();
      const d1 = await nextCharacter();
      const d2 = await nextCharacter();
      const d3 = await nextCharacter();
      const digits = `${d0}${d1}${d2}${d3}`;
      if (!HEX_QUAD.test(digits)) {
        throw malformedJson();
      }

      return String.fromCharCode(Number.parseInt(digits, 16));
    }
    default:
      throw malformedJson();
  }
}

/**
 * Forwards a non-empty decoded string chunk to `write`, awaiting only when `write` returns a
 * promise.
 */
export async function emitChunk(
  write: (chunk: string) => void | Promise<void>,
  chunk: string,
): Promise<void> {
  if (chunk.length === 0) {
    return;
  }

  const emitted = write(chunk);
  if (emitted !== undefined) {
    await emitted;
  }
}

/**
 * Scans one buffered text window synchronously from `startPosition`, decoding inline escapes and
 * rejecting unescaped C0 controls without yielding microtasks per character.
 */
export function scanStringWindow(text: string, startPosition: number): ScannedStringWindow {
  const parts: Array<string> = [];
  let position = startPosition;
  let closed = false;
  let pendingEscape = false;
  while (position < text.length) {
    const end = findStringBoundary(text, position);
    if (end > position) {
      parts.push(text.slice(position, end));
      position = end;
    }

    if (position >= text.length) {
      break;
    }

    const code = text.charCodeAt(position);
    position += 1;
    if (code === QUOTE_CODE_UNIT) {
      closed = true;
      break;
    }

    if (code < FIRST_UNESCAPED_CODE_UNIT) {
      throw malformedJson();
    }

    const decoded = tryInlineEscape(text, position);
    if (decoded === null) {
      pendingEscape = true;
      break;
    }

    parts.push(decoded.value);
    position = decoded.nextPosition;
  }

  return {
    chunk: parts.length <= 1 ? (parts[0] ?? '') : parts.join(''),
    nextPosition: position,
    closed,
    pendingEscape,
  };
}
