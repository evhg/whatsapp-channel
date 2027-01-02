// New in the evhg/whatsapp-channel fork (not in Rich627/whatsapp-claude-plugin).
//
// Group addressing rules for an assistant running on a person's own number:
//   - WHATSAPP_REPLY_ADDRESSES=1 (S2): quoting a message this plugin sent
//     counts as addressing the assistant in a requireMention group.
//   - WHATSAPP_TAG_ADDRESSES=0   (S3): @-mentioning the linked account no
//     longer counts as addressing the assistant (patterns and S2 still do).
//   - WHATSAPP_OWNER_ALWAYS=1    (S4): with WHATSAPP_OWNER_MESSAGES=1, the
//     account holder's own messages in enabled groups bypass requireMention.
//
// None of these widen WHO is allowed (allowFrom, group allowlist, pairing,
// session routing): they only decide whether an allowed message in a
// configured group counts as addressed.

// ─── S2: WHATSAPP_REPLY_ADDRESSES ───────────────────────────────────────

export function replyAddressesEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

export function replyAddressesNote(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return replyAddressesEnabled(raw)
    ? "WHATSAPP_REPLY_ADDRESSES=1: a reply quoting a message this plugin sent counts as addressing the assistant"
    : `WHATSAPP_REPLY_ADDRESSES=${JSON.stringify(raw)} is not 1; replies to the assistant do not count as mentions`;
}

// ─── S3: WHATSAPP_TAG_ADDRESSES ─────────────────────────────────────────

export function tagAddressesEnabled(raw: string | undefined): boolean {
  return raw?.trim() !== "0";
}

export function tagAddressesNote(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return tagAddressesEnabled(raw)
    ? `WHATSAPP_TAG_ADDRESSES=${JSON.stringify(raw)} is not 0; @-mentions of the linked account still count as addressing the assistant`
    : "WHATSAPP_TAG_ADDRESSES=0: @-mentions of the linked account do not count as addressing the assistant";
}

// ─── S4: WHATSAPP_OWNER_ALWAYS ──────────────────────────────────────────

export function ownerAlwaysEnabled(
  raw: string | undefined,
  ownerMessages: boolean,
): boolean {
  return ownerMessages && raw?.trim() === "1";
}

export function ownerAlwaysNote(
  raw: string | undefined,
  ownerMessages: boolean,
): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw.trim() !== "1") {
    return `WHATSAPP_OWNER_ALWAYS=${JSON.stringify(raw)} is not 1; the owner's messages follow the group's mention rule`;
  }
  if (!ownerMessages) {
    return "WHATSAPP_OWNER_ALWAYS=1 has no effect without WHATSAPP_OWNER_MESSAGES=1";
  }
  return "WHATSAPP_OWNER_ALWAYS=1: the owner's messages in enabled groups are delivered without requiring a mention";
}

// ─── Quoted message extraction & plugin-send lookup ─────────────────────

type QuoteContext = { stanzaId?: string | null } | null | undefined;
type QuoteCarrier = { contextInfo?: QuoteContext } | null | undefined;

export type QuotedCarrierMessage =
  | {
      extendedTextMessage?: QuoteCarrier;
      imageMessage?: QuoteCarrier;
      videoMessage?: QuoteCarrier;
      documentMessage?: QuoteCarrier;
      audioMessage?: QuoteCarrier;
      stickerMessage?: QuoteCarrier;
    }
  | null
  | undefined;

/** The stanzaId quoted by an inbound or owner message (across text and media
 *  carriers), or undefined when the message is not a reply. */
export function extractQuotedId(msg: QuotedCarrierMessage): string | undefined {
  if (!msg) return undefined;
  const carriers = [
    msg.extendedTextMessage,
    msg.imageMessage,
    msg.videoMessage,
    msg.documentMessage,
    msg.audioMessage,
    msg.stickerMessage,
  ];
  for (const carrier of carriers) {
    const id = carrier?.contextInfo?.stanzaId;
    if (typeof id === "string" && id.trim()) return id;
  }
  return undefined;
}

/** True when `messageId` is an outgoing non-owner line in `messages.jsonl`
 *  for `chatId` (either its top-level `id` or a part id inside `parts`).
 *  Covers messages older than sent.jsonl's 24-hour window. */
export function isLoggedPluginSend(
  logText: string,
  messageId: string,
  chatId: string,
  key: (jid: string) => string,
): boolean {
  if (!messageId || !chatId || !logText) return false;
  const targetChat = key(chatId);
  if (!targetChat) return false;
  const needle = JSON.stringify(messageId);
  for (const line of logText.split("\n")) {
    if (!line || !line.includes(needle)) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry.direction !== "out" || entry.by === "owner") continue;
      if (
        typeof entry.chat_id !== "string" ||
        key(entry.chat_id) !== targetChat
      )
        continue;
      if (entry.id === messageId) return true;
      const parts = entry.parts;
      if (
        parts &&
        typeof parts === "object" &&
        !Array.isArray(parts) &&
        Object.hasOwn(parts, messageId)
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

export interface AddressingInput {
  text: string;
  mentionedJids: string[];
  patterns?: string[];
  quotedId?: string;
  tagAddresses: boolean;
  replyAddresses: boolean;
  isOwnMentioned: (mentionedJids: string[]) => boolean;
  isPluginMessage: (quotedId: string) => boolean;
}

/** Whether a message counts as addressing the assistant in a requireMention
 *  group, applying S2 (reply to plugin) and S3 (disable @-tag). */
export function isAddressed(input: AddressingInput): boolean {
  if (input.tagAddresses && input.isOwnMentioned(input.mentionedJids)) {
    return true;
  }
  if (
    input.replyAddresses &&
    input.quotedId &&
    input.isPluginMessage(input.quotedId)
  ) {
    return true;
  }
  for (const pat of input.patterns ?? []) {
    try {
      if (new RegExp(pat, "i").test(input.text)) return true;
    } catch {}
  }
  return false;
}
