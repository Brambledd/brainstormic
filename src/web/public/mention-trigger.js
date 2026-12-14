/**
 * Detect an unfinished `@handle` right before the caret, e.g. `@co` or `@氖`.
 * Handles are not restricted to ASCII (the Studio accepts any alias text), so the
 * typed query is everything up to the next whitespace or punctuation.
 */
const MENTION_TRIGGER_RE = /(?:^|[\s(])@([^\s@,.:;!?()[\]{}<>，。！？、：；（）【】《》「」『』〈〉]*)$/iu;

/**
 * @param {string} prefixBeforeCaret Composer text from the start up to the caret.
 * @returns {{ query: string, start: number } | null} The typed query and the index of its `@`, or null.
 */
export function matchMentionTrigger(prefixBeforeCaret) {
  const match = MENTION_TRIGGER_RE.exec(prefixBeforeCaret);
  if (!match) return null;
  const query = match[1] || '';
  return { query, start: prefixBeforeCaret.length - query.length - 1 };
}
