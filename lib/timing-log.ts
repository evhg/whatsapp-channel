// New in the evhg/whatsapp-channel fork (not in Rich627/whatsapp-claude-plugin).
//
// WHATSAPP_TIMING_LOG=1 records how long each reply took, one JSON line per
// reply in <state dir>/timing.jsonl, so that speed work is measured and not
// guessed. Off by default: nothing is kept, no file is made.
//
// A wait has three parts, and the line carries each of them:
//
//   received ──(to_claude_s)──▶ handed to Claude ──(thinking_s)──▶ `reply`
//   tool called ──(send_s)──▶ first part handed to WhatsApp
//
// wait_s is their sum: what the person in the chat waited for the first
// word. total_s runs on to the last part of the reply.
//
// The line holds a chat id and a message id and never any text.

import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

export function timingLogEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "1";
}

/** The line for diag.log when the variable is set, so an unattended host
 *  shows which way it was read. Undefined when it is unset. */
export function timingLogNote(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (timingLogEnabled(raw))
    return "WHATSAPP_TIMING_LOG=1: reply times are recorded in timing.jsonl";
  return `WHATSAPP_TIMING_LOG=${JSON.stringify(raw)} is not 1; reply times are not recorded`;
}

export interface TimingLine {
  /** When the line was written. */
  ts: string;
  chat_id: string;
  /** The message the wait is measured from: the oldest one this reply settled. */
  message_id: string;
  /** How many waiting messages this reply settled. */
  messages: number;
  wait_s: number;
  to_claude_s: number;
  thinking_s: number;
  send_s: number;
  total_s: number;
  /** How many WhatsApp messages the reply went out as. */
  parts: number;
  /** Only with messages > 1: the wait measured from the newest of them. */
  wait_newest_s?: number;
  /** WhatsApp's own time stamp on the message to this server receiving it.
   *  Whole seconds, because that stamp is; a rough sign of a slow delivery
   *  to this device, and off by any difference between the two clocks. */
  phone_lag_s?: number;
  /** The session that replied, when it has a name (lib/session-routes.ts). */
  session?: string;
}

/** A message that is no longer waiting an hour after it was handed to Claude
 *  is forgotten: a reply that late is most likely about something else, and
 *  one line of 3,000 seconds would bury a day of real ones. */
export const FORGET_AFTER_MS = 60 * 60 * 1000;
/** Messages seen but not (yet) handed to Claude: most never are. */
const MAX_RECEIVED = 500;
const MAX_WAITING = 2000;

interface Waiting {
  id: string;
  chatId: string;
  receivedAt: number;
  deliveredAt: number;
  phoneLagS?: number;
}

/** One `reply` tool call, from its start to its last part. */
export interface ReplyInProgress {
  chatId: string;
  startedAt: number;
  /** The waiting messages this reply can settle: fixed when the call starts,
   *  so one that lands while the reply is being sent is not counted as
   *  answered by it (the same rule markReplied follows in server.ts). */
  ids: string[];
  firstSentAt?: number;
  lastSentAt?: number;
  parts: number;
  session?: string;
  /** Set by sendingStarted: counted in ReplyTimer's `replying`. */
  sending?: boolean;
  finished: boolean;
}

// Never negative: the clock can be set back between two readings.
const seconds = (ms: number) => Math.max(0, Math.round(ms)) / 1000;

export class ReplyTimer {
  private readonly received = new Map<
    string,
    { at: number; phoneLagS?: number }
  >();
  private readonly waiting = new Map<string, Waiting>();
  /** chat -> how many replies to it are going out right now: between
   *  sendingStarted and replyFinished. */
  private readonly replying = new Map<string, number>();

  constructor(
    private readonly write: (line: TimingLine) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** A message reached the server. Most are never handed to Claude (other
   *  chats, unaddressed group talk, the server's own echoes), so this only
   *  notes the time, in a small map that forgets its oldest entry. */
  messageReceived(id: string | null | undefined, whatsappTimestamp?: unknown) {
    if (!id) return;
    const at = this.now();
    const stamp = Number(whatsappTimestamp ?? 0);
    this.received.delete(id);
    this.received.set(id, {
      at,
      ...(stamp > 0 ? { phoneLagS: Math.round(at / 1000 - stamp) } : {}),
    });
    if (this.received.size > MAX_RECEIVED)
      this.received.delete(this.received.keys().next().value!);
  }

  /** The message was handed to Claude: from here it waits for a reply.
   *  server.ts calls this where it delivers a message, and nowhere else: a
   *  reaction, a poll vote, a scheduled task or "/new" is not a message
   *  someone is waiting on. Only a message seen by messageReceived counts. */
  handedToClaude(chatId: unknown, id: unknown) {
    if (typeof chatId !== "string" || typeof id !== "string") return;
    const seen = this.received.get(id);
    if (!seen) return;
    this.received.delete(id);
    this.waiting.set(id, {
      id,
      chatId,
      receivedAt: seen.at,
      deliveredAt: this.now(),
      ...(seen.phoneLagS !== undefined ? { phoneLagS: seen.phoneLagS } : {}),
    });
    if (this.waiting.size > MAX_WAITING)
      this.waiting.delete(this.waiting.keys().next().value!);
  }

  /** The account holder answered this chat themselves, on their phone:
   *  nothing in it is waiting for Claude any more, and no line is written
   *  (a person's answer is not the assistant's reply time). Not while a
   *  reply to that chat is going out: WhatsApp hands a send back as a
   *  message of the account's own, and it can arrive before the send is
   *  recorded as the server's, looking like a hand reply. */
  answeredByHand(chatId: string) {
    if (this.replying.get(chatId)) return;
    for (const [id, w] of this.waiting)
      if (w.chatId === chatId) this.waiting.delete(id);
  }

  /** The `reply` tool was called for this chat. */
  replyStarted(
    chatId: string,
    replyTo?: string,
    session?: string,
  ): ReplyInProgress {
    const startedAt = this.now();
    for (const [id, w] of this.waiting)
      if (startedAt - w.deliveredAt > FORGET_AFTER_MS) this.waiting.delete(id);
    const quoted = replyTo ? this.waiting.get(replyTo) : undefined;
    const ids =
      quoted && quoted.chatId === chatId
        ? [quoted.id]
        : [...this.waiting.values()]
            .filter((w) => w.chatId === chatId)
            .map((w) => w.id);
    return {
      chatId,
      startedAt,
      ids,
      parts: 0,
      ...(session ? { session } : {}),
      finished: false,
    };
  }

  /** The reply is about to send. Call it only where replyFinished is sure
   *  to follow (inside the `try` whose `finally` calls it): a reply that is
   *  refused before that point never finishes, and would otherwise leave
   *  its chat counted as "being replied to" for good. */
  sendingStarted(reply: ReplyInProgress) {
    if (reply.sending || reply.finished) return;
    reply.sending = true;
    this.replying.set(reply.chatId, (this.replying.get(reply.chatId) ?? 0) + 1);
  }

  /** One WhatsApp message of the reply went out. */
  partSent(reply: ReplyInProgress) {
    const at = this.now();
    reply.firstSentAt ??= at;
    reply.lastSentAt = at;
    reply.parts++;
  }

  /** The reply is over, sent in full or cut short. Writes its line when at
   *  least one part went out and it settled at least one waiting message;
   *  with no part out, the messages go on waiting. */
  replyFinished(reply: ReplyInProgress): TimingLine | undefined {
    if (reply.finished) return undefined;
    reply.finished = true;
    if (reply.sending) {
      const others = (this.replying.get(reply.chatId) ?? 1) - 1;
      if (others > 0) this.replying.set(reply.chatId, others);
      else this.replying.delete(reply.chatId);
    }
    if (reply.firstSentAt === undefined || reply.lastSentAt === undefined)
      return undefined;
    const settled = reply.ids
      .map((id) => this.waiting.get(id))
      .filter((w): w is Waiting => w !== undefined);
    if (settled.length === 0) return undefined;
    for (const w of settled) this.waiting.delete(w.id);
    const oldest = settled.reduce((a, b) =>
      b.receivedAt < a.receivedAt ? b : a,
    );
    const newest = settled.reduce((a, b) =>
      b.receivedAt > a.receivedAt ? b : a,
    );
    const line: TimingLine = {
      ts: new Date(this.now()).toISOString(),
      chat_id: reply.chatId,
      message_id: oldest.id,
      messages: settled.length,
      wait_s: seconds(reply.firstSentAt - oldest.receivedAt),
      to_claude_s: seconds(oldest.deliveredAt - oldest.receivedAt),
      thinking_s: seconds(reply.startedAt - oldest.deliveredAt),
      send_s: seconds(reply.firstSentAt - reply.startedAt),
      total_s: seconds(reply.lastSentAt - oldest.receivedAt),
      parts: reply.parts,
      ...(settled.length > 1
        ? { wait_newest_s: seconds(reply.firstSentAt - newest.receivedAt) }
        : {}),
      ...(oldest.phoneLagS !== undefined
        ? { phone_lag_s: oldest.phoneLagS }
        : {}),
      ...(reply.session ? { session: reply.session } : {}),
    };
    this.write(line);
    return line;
  }
}

/** How long a line is kept. */
export const KEEP_TIMING_MS = 30 * 24 * 60 * 60 * 1000;
/** The file is trimmed at the first line a process writes and then every
 *  this many lines. */
const TRIM_EVERY = 500;

/** The file's text without the lines older than `cutoffMs`, or undefined
 *  when nothing has to go. A line that cannot be read is dropped too. */
export function trimTimingLog(
  text: string,
  cutoffMs: number,
): string | undefined {
  const lines = text.split("\n").filter(Boolean);
  const kept = lines.filter((line) => {
    try {
      const at = Date.parse((JSON.parse(line) as TimingLine).ts);
      return Number.isFinite(at) && at >= cutoffMs;
    } catch {
      return false;
    }
  });
  if (kept.length === lines.length) return undefined;
  return kept.length ? kept.join("\n") + "\n" : "";
}

/** The timer for this process, or undefined when the setting is off: every
 *  call site in server.ts is `replyTimer?.…`, so off means nothing runs. */
export function createReplyTimer(
  raw: string | undefined,
  file: string,
  onError: (message: string) => void = () => {},
): ReplyTimer | undefined {
  if (!timingLogEnabled(raw)) return undefined;
  let written = 0;
  // Never throws into a reply: the worst case is a lost line.
  return new ReplyTimer((line) => {
    try {
      if (written++ % TRIM_EVERY === 0 && existsSync(file)) {
        const trimmed = trimTimingLog(
          readFileSync(file, "utf8"),
          Date.now() - KEEP_TIMING_MS,
        );
        if (trimmed !== undefined)
          writeFileSync(file, trimmed, { mode: 0o600 });
      }
      appendFileSync(file, JSON.stringify(line) + "\n", { mode: 0o600 });
    } catch (err) {
      onError(`failed to write timing line: ${err}`);
    }
  });
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** The lines the `status` tool adds: per chat, how many replies in the last
 *  24 hours, the usual and the worst wait, and where the usual wait went. */
export function timingSummary(
  text: string,
  nowMs: number,
  mayShow: (chatId: string) => boolean = () => true,
): string[] {
  const byChat = new Map<string, TimingLine[]>();
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    try {
      const line = JSON.parse(raw) as TimingLine;
      const at = Date.parse(line.ts);
      if (!Number.isFinite(at) || at < nowMs - WINDOW_MS || at > nowMs + 60_000)
        continue;
      if (typeof line.chat_id !== "string" || typeof line.wait_s !== "number")
        continue;
      if (!mayShow(line.chat_id)) continue;
      const lines = byChat.get(line.chat_id) ?? [];
      lines.push(line);
      byChat.set(line.chat_id, lines);
    } catch {}
  }
  if (byChat.size === 0) return ["Reply times, last 24 hours: none recorded"];
  const s = (value: number) => `${value.toFixed(1)} s`;
  const out = ["Reply times, last 24 hours:"];
  for (const [chatId, lines] of byChat) {
    const of = (pick: (line: TimingLine) => number) =>
      median(lines.map((line) => Number(pick(line)) || 0));
    out.push(
      `  ${chatId}: ${lines.length} ${lines.length === 1 ? "reply" : "replies"}, ` +
        `usual wait ${s(of((l) => l.wait_s))}, ` +
        `slowest ${s(Math.max(...lines.map((l) => l.wait_s)))} ` +
        `(usual split: handing to Claude ${s(of((l) => l.to_claude_s))}, ` +
        `Claude ${s(of((l) => l.thinking_s))}, ` +
        `sending ${s(of((l) => l.send_s))})`,
    );
  }
  return out;
}

/** What `status` adds: nothing when the setting is off. `mayShow` limits it
 *  to the chats the asking session may hear (lib/session-routes.ts). */
export function timingStatusLines(
  raw: string | undefined,
  file: string,
  mayShow: (chatId: string) => boolean = () => true,
  nowMs = Date.now(),
): string[] {
  if (!timingLogEnabled(raw)) return [];
  try {
    return timingSummary(
      existsSync(file) ? readFileSync(file, "utf8") : "",
      nowMs,
      mayShow,
    );
  } catch {
    return ["Reply times, last 24 hours: timing.jsonl could not be read"];
  }
}
