// New in the evhg/whatsapp-channel fork. Unit tests for lib/timing-log.ts.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FORGET_AFTER_MS,
  KEEP_TIMING_MS,
  ReplyTimer,
  createReplyTimer,
  timingLogEnabled,
  timingLogNote,
  timingStatusLines,
  timingSummary,
  trimTimingLog,
  type TimingLine,
} from "./timing-log";

const CHAT = "120363000000000001@g.us";
const OTHER = "120363000000000002@g.us";
const T0 = Date.parse("2026-12-29T08:00:00.000Z");

/** A timer on a clock the test moves by hand. */
function timer() {
  const lines: TimingLine[] = [];
  const clock = { at: T0 };
  const t = new ReplyTimer(
    (line) => lines.push(line),
    () => clock.at,
  );
  /** A message received now and handed to Claude `afterMs` later. */
  const arrive = (id: string, chat = CHAT, afterMs = 0) => {
    t.messageReceived(id);
    clock.at += afterMs;
    t.handedToClaude(chat, id);
  };
  return { t, lines, clock, arrive };
}

describe("the setting", () => {
  test("only the exact value 1 turns it on", () => {
    expect(timingLogEnabled("1")).toBe(true);
    expect(timingLogEnabled(" 1 ")).toBe(true);
    for (const raw of [undefined, "", "0", "true", "yes", "11"])
      expect(timingLogEnabled(raw)).toBe(false);
  });

  test("diag.log says how a set variable was read", () => {
    expect(timingLogNote(undefined)).toBeUndefined();
    expect(timingLogNote("  ")).toBeUndefined();
    expect(timingLogNote("1")).toContain("timing.jsonl");
    expect(timingLogNote("true")).toContain("not 1");
  });

  test("off: there is no timer at all", () => {
    expect(createReplyTimer(undefined, "/nonexistent/x")).toBeUndefined();
    expect(createReplyTimer("0", "/nonexistent/x")).toBeUndefined();
  });
});

describe("ReplyTimer", () => {
  test("one message, one reply: the wait and its three parts", () => {
    const { t, lines, clock, arrive } = timer();
    arrive("M-1", CHAT, 40); // 40 ms until Claude has it
    clock.at += 3200; // Claude thinks
    const reply = t.replyStarted(CHAT);
    clock.at += 310; // WhatsApp takes the first part
    t.partSent(reply);
    clock.at += 250;
    t.partSent(reply);
    t.replyFinished(reply);

    expect(lines).toEqual([
      {
        ts: new Date(clock.at).toISOString(),
        chat_id: CHAT,
        message_id: "M-1",
        messages: 1,
        wait_s: 3.55,
        to_claude_s: 0.04,
        thinking_s: 3.2,
        send_s: 0.31,
        total_s: 3.8,
        parts: 2,
      },
    ]);
  });

  test("several waiting messages: measured from the oldest, the newest noted", () => {
    const { t, lines, clock, arrive } = timer();
    arrive("M-1");
    clock.at += 10_000;
    arrive("M-2");
    clock.at += 2000;
    const reply = t.replyStarted(CHAT);
    t.partSent(reply);
    t.replyFinished(reply);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      message_id: "M-1",
      messages: 2,
      wait_s: 12,
      wait_newest_s: 2,
    });
  });

  test("a reply that quotes a waiting message settles that one only", () => {
    const { t, lines, clock, arrive } = timer();
    arrive("M-1");
    clock.at += 1000;
    arrive("M-2");
    clock.at += 1000;
    const first = t.replyStarted(CHAT, "M-2");
    t.partSent(first);
    t.replyFinished(first);
    clock.at += 500;
    const second = t.replyStarted(CHAT);
    t.partSent(second);
    t.replyFinished(second);

    expect(
      lines.map((l) => [l.message_id, l.messages, l.wait_s, l.wait_newest_s]),
    ).toEqual([
      ["M-2", 1, 1, undefined],
      ["M-1", 1, 2.5, undefined],
    ]);
  });

  test("quoting a message that is not waiting, or one of another chat, settles the chat", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    arrive("X-1", OTHER);
    for (const quoted of ["GONE", "X-1"]) {
      const reply = t.replyStarted(CHAT, quoted);
      expect(reply.ids).toEqual(["M-1"]);
    }
    const reply = t.replyStarted(CHAT, "X-1");
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines.map((l) => l.message_id)).toEqual(["M-1"]);
  });

  test("nothing waiting: no line", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    for (let i = 0; i < 2; i++) {
      const reply = t.replyStarted(CHAT);
      t.partSent(reply);
      t.replyFinished(reply);
    }
    expect(lines).toHaveLength(1);
  });

  test("chats are kept apart", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    arrive("X-1", OTHER);
    const reply = t.replyStarted(OTHER);
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines.map((l) => [l.chat_id, l.message_id])).toEqual([
      [OTHER, "X-1"],
    ]);
  });

  test("a message that lands after the reply started is not settled by it", () => {
    const { t, lines, clock, arrive } = timer();
    arrive("M-1");
    const reply = t.replyStarted(CHAT);
    clock.at += 100;
    arrive("M-2");
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines.map((l) => [l.message_id, l.messages])).toEqual([["M-1", 1]]);

    const next = t.replyStarted(CHAT);
    expect(next.ids).toEqual(["M-2"]);
  });

  test("a reply that sent nothing leaves the message waiting", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    const failed = t.replyStarted(CHAT);
    expect(t.replyFinished(failed)).toBeUndefined();
    expect(lines).toEqual([]);
    const retry = t.replyStarted(CHAT);
    t.partSent(retry);
    t.replyFinished(retry);
    expect(lines.map((l) => l.message_id)).toEqual(["M-1"]);
  });

  test("a reply cut short after its first part is still timed, once", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    const reply = t.replyStarted(CHAT);
    t.partSent(reply);
    t.replyFinished(reply);
    t.replyFinished(reply);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.parts).toBe(1);
  });

  test("two replies racing for the same message: one line", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    const a = t.replyStarted(CHAT);
    const b = t.replyStarted(CHAT);
    t.partSent(a);
    t.partSent(b);
    t.replyFinished(a);
    t.replyFinished(b);
    expect(lines).toHaveLength(1);
  });

  test("only a message the server received counts as handed to Claude", () => {
    const { t, lines } = timer();
    // A scheduled task or a reaction: a notification with an id of its own.
    t.handedToClaude(CHAT, "cron-123");
    t.handedToClaude(undefined, undefined);
    t.messageReceived(undefined);
    const reply = t.replyStarted(CHAT);
    expect(reply.ids).toEqual([]);
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines).toEqual([]);
  });

  test("a message received but never handed to Claude is not waiting", () => {
    const { t } = timer();
    t.messageReceived("M-1");
    expect(t.replyStarted(CHAT).ids).toEqual([]);
  });

  test("a message waiting longer than an hour is forgotten", () => {
    const { t, clock, arrive } = timer();
    arrive("M-1");
    clock.at += FORGET_AFTER_MS;
    expect(t.replyStarted(CHAT).ids).toEqual(["M-1"]);
    clock.at += 1;
    expect(t.replyStarted(CHAT).ids).toEqual([]);
  });

  test("WhatsApp's own time stamp gives the lag to this device, in whole seconds", () => {
    const { t, lines } = timer();
    t.messageReceived("M-1", Math.floor(T0 / 1000) - 4);
    t.handedToClaude(CHAT, "M-1");
    t.messageReceived("M-2", 0);
    t.handedToClaude(OTHER, "M-2");
    for (const chat of [CHAT, OTHER]) {
      const reply = t.replyStarted(chat);
      t.partSent(reply);
      t.replyFinished(reply);
    }
    expect(lines.map((l) => l.phone_lag_s)).toEqual([4, undefined]);
  });

  test("the session that replied is on the line when it has a name", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    const reply = t.replyStarted(CHAT, undefined, "kitchen");
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines[0]!.session).toBe("kitchen");
  });

  test("the maps are bounded", () => {
    const { t, arrive } = timer();
    for (let i = 0; i < 600; i++) t.messageReceived(`R-${i}`);
    // R-0 was pushed out, R-599 is still known.
    t.handedToClaude(CHAT, "R-0");
    t.handedToClaude(CHAT, "R-599");
    expect(t.replyStarted(CHAT).ids).toEqual(["R-599"]);
    for (let i = 0; i < 2100; i++) arrive(`W-${i}`, OTHER);
    expect(t.replyStarted(OTHER).ids).toHaveLength(2000);
  });
});

describe("what does not wait for Claude", () => {
  test("a chat the account holder answered by hand has nothing waiting", () => {
    const { t, lines, arrive, clock } = timer();
    arrive("M-1");
    arrive("M-2", OTHER);
    t.answeredByHand(CHAT);
    expect(t.replyStarted(CHAT).ids).toEqual([]);
    // The other chat is untouched.
    clock.at += 1000;
    const reply = t.replyStarted(OTHER);
    expect(reply.ids).toEqual(["M-2"]);
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.chat_id).toBe(OTHER);
  });

  test("the account's own message during a reply is that reply's echo", () => {
    const { t, lines, arrive } = timer();
    arrive("M-1");
    const reply = t.replyStarted(CHAT);
    t.sendingStarted(reply);
    t.sendingStarted(reply); // twice counts once
    t.answeredByHand(CHAT);
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines.map((line) => line.message_id)).toEqual(["M-1"]);
    // Once the reply is over a hand reply counts again, also after a reply
    // that sent nothing.
    arrive("M-2");
    const empty = t.replyStarted(CHAT);
    t.sendingStarted(empty);
    t.replyFinished(empty);
    t.answeredByHand(CHAT);
    expect(t.replyStarted(CHAT).ids).toEqual([]);
  });

  test("a reply refused before it sends does not hold its chat for good", () => {
    const { t, arrive } = timer();
    // reply was called and threw before sending: never started, never finished.
    t.replyStarted(CHAT);
    arrive("M-1");
    t.answeredByHand(CHAT);
    expect(t.replyStarted(CHAT).ids).toEqual([]);
    // Two replies at once: the chat is held until the last one is over.
    arrive("M-2");
    const a = t.replyStarted(CHAT);
    const b = t.replyStarted(CHAT);
    t.sendingStarted(a);
    t.sendingStarted(b);
    t.replyFinished(a);
    t.answeredByHand(CHAT);
    expect(t.replyStarted(CHAT).ids).toEqual(["M-2"]);
    t.replyFinished(b);
    t.answeredByHand(CHAT);
    expect(t.replyStarted(CHAT).ids).toEqual([]);
  });

  test("a clock that steps back gives zero, never a negative time", () => {
    const { t, lines, arrive, clock } = timer();
    arrive("M-1", CHAT, 50);
    clock.at -= 5000;
    const reply = t.replyStarted(CHAT);
    t.partSent(reply);
    t.replyFinished(reply);
    expect(lines).toHaveLength(1);
    for (const key of [
      "wait_s",
      "to_claude_s",
      "thinking_s",
      "send_s",
      "total_s",
    ] as const)
      expect([key, lines[0]![key] >= 0]).toEqual([key, true]);
  });
});

describe("the file", () => {
  const line = (ts: string, extra: Partial<TimingLine> = {}): string =>
    JSON.stringify({
      ts,
      chat_id: CHAT,
      message_id: "M",
      messages: 1,
      wait_s: 2,
      to_claude_s: 0.1,
      thinking_s: 1.5,
      send_s: 0.4,
      total_s: 2,
      parts: 1,
      ...extra,
    });

  test("trimTimingLog drops old and unreadable lines, and says when nothing goes", () => {
    const keep = line("2026-12-29T07:00:00.000Z");
    const old = line("2026-11-01T07:00:00.000Z");
    const cutoff = T0 - KEEP_TIMING_MS;
    expect(trimTimingLog(`${keep}\n`, cutoff)).toBeUndefined();
    expect(trimTimingLog("", cutoff)).toBeUndefined();
    expect(trimTimingLog(`${old}\n${keep}\nnot json\n{}\n`, cutoff)).toBe(
      `${keep}\n`,
    );
    expect(trimTimingLog(`${old}\n`, cutoff)).toBe("");
  });

  test("a real timer appends one line per reply and trims what is too old", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-timing-"));
    try {
      const file = join(dir, "timing.jsonl");
      writeFileSync(file, `${line("2020-01-01T00:00:00.000Z")}\n`);
      const errors: string[] = [];
      const t = createReplyTimer("1", file, (m) => errors.push(m))!;
      for (const id of ["M-1", "M-2"]) {
        t.messageReceived(id);
        t.handedToClaude(CHAT, id);
        const reply = t.replyStarted(CHAT);
        t.partSent(reply);
        t.replyFinished(reply);
      }
      const written = readFileSync(file, "utf8").trim().split("\n");
      expect(written.map((l) => JSON.parse(l).message_id)).toEqual([
        "M-1",
        "M-2",
      ]);
      expect(errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file that cannot be written is reported, never thrown", () => {
    const errors: string[] = [];
    const t = createReplyTimer("1", "/nonexistent-dir/timing.jsonl", (m) =>
      errors.push(m),
    )!;
    t.messageReceived("M-1");
    t.handedToClaude(CHAT, "M-1");
    const reply = t.replyStarted(CHAT);
    t.partSent(reply);
    expect(() => t.replyFinished(reply)).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("timing line");
  });

  test("timingSummary: per chat, the last 24 hours only", () => {
    const text = [
      line("2026-12-29T07:00:00.000Z", { wait_s: 2 }),
      line("2026-12-29T07:10:00.000Z", { wait_s: 9, thinking_s: 8.5 }),
      line("2026-12-29T07:20:00.000Z", { wait_s: 4, thinking_s: 3.5 }),
      line("2026-12-29T07:30:00.000Z", { chat_id: OTHER, wait_s: 1.26 }),
      line("2026-12-28T07:59:59.000Z", { wait_s: 500 }), // too old
      "not json",
      "{}",
    ].join("\n");
    expect(timingSummary(text, T0)).toEqual([
      "Reply times, last 24 hours:",
      `  ${CHAT}: 3 replies, usual wait 4.0 s, slowest 9.0 s (usual split: handing to Claude 0.1 s, Claude 3.5 s, sending 0.4 s)`,
      `  ${OTHER}: 1 reply, usual wait 1.3 s, slowest 1.3 s (usual split: handing to Claude 0.1 s, Claude 1.5 s, sending 0.4 s)`,
    ]);
  });

  test("timingSummary: an even count takes the middle of the two", () => {
    const text = [
      line("2026-12-29T07:00:00.000Z", { wait_s: 2 }),
      line("2026-12-29T07:10:00.000Z", { wait_s: 4 }),
    ].join("\n");
    expect(timingSummary(text, T0)[1]).toContain("usual wait 3.0 s");
  });

  test("timingSummary: nothing recorded", () => {
    expect(timingSummary("", T0)).toEqual([
      "Reply times, last 24 hours: none recorded",
    ]);
  });

  test("timingSummary: only the chats the asker may see", () => {
    const text = [
      line("2026-12-29T07:00:00.000Z", { wait_s: 2 }),
      line("2026-12-29T07:30:00.000Z", { chat_id: OTHER, wait_s: 1 }),
    ].join("\n");
    const mine = timingSummary(text, T0, (chatId) => chatId === OTHER);
    expect(mine).toHaveLength(2);
    expect(mine[1]).toContain(OTHER);
    expect(mine.join("\n")).not.toContain(CHAT);
    expect(timingSummary(text, T0, () => false)).toEqual([
      "Reply times, last 24 hours: none recorded",
    ]);
  });

  test("timingStatusLines: nothing when off, a summary when on", () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-timing-"));
    try {
      const file = join(dir, "timing.jsonl");
      expect(timingStatusLines(undefined, file, undefined, T0)).toEqual([]);
      expect(timingStatusLines("1", file, undefined, T0)).toEqual([
        "Reply times, last 24 hours: none recorded",
      ]);
      writeFileSync(file, `${line("2026-12-29T07:00:00.000Z")}\n`);
      expect(timingStatusLines("1", file, undefined, T0)[1]).toContain(
        "1 reply",
      );
      expect(timingStatusLines("1", file, () => false, T0)).toEqual([
        "Reply times, last 24 hours: none recorded",
      ]);
      // A directory where the file should be: reported, not thrown.
      expect(timingStatusLines("1", dir, undefined, T0)).toEqual([
        "Reply times, last 24 hours: timing.jsonl could not be read",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
