// New in the evhg/whatsapp-channel fork (not in Rich627/whatsapp-claude-plugin).
//
// WHATSAPP_REPLY_PREFIX=<text>: every text message the plugin sends to WhatsApp
// begins with the prefix, one space, then the text, so group members can tell
// the assistant apart from the account holder on a shared number.
//
// Off by default (empty or unset). server.ts connects to WhatsApp on import, so
// the parsing, deduplication, chunking, markdown-safe formatting, and media
// caption rules live here where they are unit-testable on their own.

/** A prefix is a short label. Past this length the setting is refused (off):
 *  every part of every message would carry it. */
export const REPLY_PREFIX_MAX = 40;

/** Trimmed prefix, or "" when unset, blank or longer than REPLY_PREFIX_MAX
 *  (off). */
export function replyPrefix(raw: string | undefined): string {
  const prefix = (raw ?? "").trim();
  return prefix.length > REPLY_PREFIX_MAX ? "" : prefix;
}

/** One line for diag.log / stderr when the variable is set; undefined when
 *  unset or blank. */
export function replyPrefixNote(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const prefix = replyPrefix(raw);
  if (!prefix)
    return `WHATSAPP_REPLY_PREFIX is longer than ${REPLY_PREFIX_MAX} characters and is ignored; outgoing messages are not prefixed`;
  return `WHATSAPP_REPLY_PREFIX=${JSON.stringify(prefix)}: outgoing messages are prefixed with "${prefix}"`;
}

/** True when `text` already begins with `prefix`, ignoring leading whitespace.
 *  The prefix must be the whole text or be followed by white space: with the
 *  prefix "AI", "AIRPORT closed" is not prefixed, and "AI hello" is. */
export function hasReplyPrefix(text: string, prefix: string): boolean {
  if (!prefix) return false;
  const body = text.trimStart();
  if (!body.startsWith(prefix)) return false;
  const next = body.slice(prefix.length);
  return next === "" || /^\s/.test(next);
}

/** Prepends `prefix` + one space unless `prefix` is off or `text` already
 *  begins with `prefix` as a word of its own (see hasReplyPrefix). Empty / whitespace-only
 *  text gets `prefix` alone so there is no trailing space. */
export function applyReplyPrefix(text: string, prefix: string): string {
  if (!prefix) return text;
  if (!text.trim()) return prefix;
  if (hasReplyPrefix(text, prefix)) return text;
  return `${prefix} ${text}`;
}

/** Formats `text` with `format` (e.g. markdownToWhatsApp) and applies `prefix`
 *  without letting `format` alter the prefix or cause it to be doubled. */
export function formatWithPrefix(
  text: string,
  prefix: string,
  format: (s: string) => string,
): string {
  if (!prefix) return format(text);
  if (!text.trim()) return prefix;
  if (hasReplyPrefix(text, prefix)) {
    const start = text.indexOf(prefix);
    const head = text.slice(0, start + prefix.length);
    const tail = text.slice(start + prefix.length);
    return head + format(tail);
  }
  return `${prefix} ${format(text)}`;
}

/** Splits `text` so that every emitted chunk, once prefixed, stays within
 *  `limit` characters (when `limit > prefix.length + 1`). When `prefix` is off,
 *  delegates straight to `split`. */
export function chunkWithPrefix(
  text: string,
  limit: number,
  mode: "length" | "newline",
  prefix: string,
  split: (text: string, limit: number, mode: "length" | "newline") => string[],
): string[] {
  if (!prefix) return split(text, limit, mode);
  if (hasReplyPrefix(text, prefix) && text.length <= limit) return [text];
  // The limit counts the prefix too, so the text gets what is left. When
  // nothing is left (a limit no larger than the prefix and its space), the
  // limit cannot hold at all: the text then gets half of it, and each part
  // goes over by the prefix. The other choice was one message per letter.
  const room = limit - prefix.length - 1;
  const bodyLimit = room >= 1 ? room : Math.max(1, Math.ceil(limit / 2));
  if (hasReplyPrefix(text, prefix)) {
    // Strip the leading prefix (and one following space if present) before
    // chunking so a long prefix can never be split mid-token across chunks.
    const start = text.indexOf(prefix) + prefix.length;
    const bodyStart = text[start] === " " ? start + 1 : start;
    const body = text.slice(bodyStart);
    if (!body) return [text];
    return split(body, bodyLimit, mode);
  }
  return split(text, bodyLimit, mode);
}

/** Adds or prefixes the caption on captionable media (image, video, document).
 *  Audio, voice notes and stickers cannot carry captions and pass through
 *  unchanged. */
export function prefixMediaContent<T extends Record<string, unknown>>(
  content: T,
  prefix: string,
): T {
  if (!prefix) return content;
  if ("image" in content || "video" in content || "document" in content) {
    const existing = typeof content.caption === "string" ? content.caption : "";
    return { ...content, caption: applyReplyPrefix(existing, prefix) };
  }
  return content;
}

/** Prefixes a valid non-empty poll question; leaves invalid/empty inputs alone
 *  so pollSpec rejects them with its normal error. */
export function prefixPollQuestion(question: unknown, prefix: string): unknown {
  if (!prefix || typeof question !== "string" || !question.trim()) {
    return question;
  }
  return applyReplyPrefix(question.trim(), prefix);
}
