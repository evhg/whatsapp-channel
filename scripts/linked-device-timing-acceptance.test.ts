// Acceptance tests for WHATSAPP_TIMING_LOG=1 on the real server.ts
// linked-device path (against scripts/fake-wa-socket.ts). Written from the
// specification alone, independently of the implementation.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GROUP,
  OTHER_GROUP,
  pause,
  startFakeWaServer,
  textMessage,
  type FakeWaServer,
} from "./fake-wa-test-helpers";

const THIRD_GROUP = "120363000000000003@g.us";

const access = (over: Record<string, unknown> = {}) => ({
  dmPolicy: "allowlist",
  allowFrom: [],
  groups: { [GROUP]: { requireMention: false, allowFrom: [] } },
  pending: {},
  ...over,
});

const twoGroupsAccess = (over: Record<string, unknown> = {}) =>
  access({
    groups: {
      [GROUP]: { requireMention: false, allowFrom: [] },
      [OTHER_GROUP]: { requireMention: false, allowFrom: [] },
    },
    ...over,
  });

const timingPath = (s: FakeWaServer): string => join(s.dir, "timing.jsonl");

const timingLines = (s: FakeWaServer): Record<string, any>[] => {
  const path = timingPath(s);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
};

function expectSeconds(value: unknown, label: string): number {
  expect(typeof value, `${label} should be a number`).toBe("number");
  const n = value as number;
  expect(Number.isFinite(n), `${label} should be finite`).toBe(true);
  expect(n, `${label} should be >= 0`).toBeGreaterThanOrEqual(0);
  expect(Number(n.toFixed(3)), `${label} should have at most 3 decimals`).toBe(
    n,
  );
  return n;
}

function expectValidTimingEntry(entry: Record<string, any>): void {
  expect(typeof entry.ts).toBe("string");
  expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  expect(Number.isNaN(Date.parse(entry.ts))).toBe(false);

  expect(typeof entry.chat_id).toBe("string");
  expect(typeof entry.message_id).toBe("string");
  expect(typeof entry.messages).toBe("number");
  expect(Number.isInteger(entry.messages)).toBe(true);
  expect(entry.messages).toBeGreaterThanOrEqual(1);

  const waitS = expectSeconds(entry.wait_s, "wait_s");
  const toClaudeS = expectSeconds(entry.to_claude_s, "to_claude_s");
  const thinkingS = expectSeconds(entry.thinking_s, "thinking_s");
  const sendS = expectSeconds(entry.send_s, "send_s");
  const totalS = expectSeconds(entry.total_s, "total_s");

  expect(totalS).toBeGreaterThanOrEqual(waitS);
  expect(Math.abs(waitS - (toClaudeS + thinkingS + sendS))).toBeLessThanOrEqual(
    0.01,
  );

  expect(typeof entry.parts).toBe("number");
  expect(Number.isInteger(entry.parts)).toBe(true);
  expect(entry.parts).toBeGreaterThanOrEqual(1);

  if (entry.messages > 1) {
    const waitNewestS = expectSeconds(entry.wait_newest_s, "wait_newest_s");
    expect(waitNewestS).toBeLessThanOrEqual(waitS);
  } else {
    expect(Object.hasOwn(entry, "wait_newest_s")).toBe(false);
  }
}

let server: FakeWaServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

// ─── Off by default / non-1 spellings ──────────────────────────────────

test("WHATSAPP_TIMING_LOG unset: timing.jsonl is never created and status omits Reply times", async () => {
  server = await startFakeWaServer(access());
  server.upsert([textMessage({ id: "IN-1", text: "hello" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));

  await server.tool("reply", { chat_id: GROUP, text: "hi there" });
  const statusText = server.text(await server.tool("status"));

  expect(existsSync(timingPath(server))).toBe(false);
  expect(statusText).not.toContain("Reply times");
});

for (const value of ["0", "true", "yes", ""]) {
  test(`WHATSAPP_TIMING_LOG=${JSON.stringify(value)} keeps timing log off`, async () => {
    server = await startFakeWaServer(access(), {
      env: { WHATSAPP_TIMING_LOG: value },
    });
    server.upsert([textMessage({ id: "IN-1", text: "hello" })]);
    await server.until(() => server!.deliveredIds().includes("IN-1"));

    await server.tool("reply", { chat_id: GROUP, text: "hi there" });
    const statusText = server.text(await server.tool("status"));

    expect(existsSync(timingPath(server))).toBe(false);
    expect(statusText).not.toContain("Reply times");
  });
}

// ─── Core recording and field invariants ───────────────────────────────

test("WHATSAPP_TIMING_LOG=1 records one complete JSON line when replying to a live inbound message", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([textMessage({ id: "IN-1", text: "question" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));

  await server.tool("reply", { chat_id: GROUP, text: "answer" });

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  const [entry] = lines;
  expectValidTimingEntry(entry);
  expect(entry.chat_id).toBe(GROUP);
  expect(entry.message_id).toBe("IN-1");
  expect(entry.messages).toBe(1);
  expect(entry.parts).toBe(1);
  expect(Object.hasOwn(entry, "session")).toBe(false);
});

test("WHATSAPP_TIMING_LOG=1 writes no line for a reply with nothing waiting or a second reply in a row", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });

  // Proactive reply before any inbound message arrived.
  await server.tool("reply", { chat_id: GROUP, text: "proactive hello" });
  expect(timingLines(server)).toHaveLength(0);

  // One inbound message, followed by two consecutive replies.
  server.upsert([textMessage({ id: "IN-1", text: "ping" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));

  await server.tool("reply", { chat_id: GROUP, text: "first reply" });
  expect(timingLines(server)).toHaveLength(1);

  await server.tool("reply", { chat_id: GROUP, text: "second reply" });
  expect(timingLines(server)).toHaveLength(1);
});

// ─── Settling rules (batch vs reply_to) ────────────────────────────────

test("WHATSAPP_TIMING_LOG=1 settles all waiting messages without reply_to, measuring from oldest with wait_newest_s", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([
    textMessage({ id: "IN-1", text: "first" }),
    textMessage({ id: "IN-2", text: "second" }),
    textMessage({ id: "IN-3", text: "third" }),
  ]);
  await server.until(() => server!.deliveredIds().includes("IN-3"));

  await server.tool("reply", { chat_id: GROUP, text: "got all three" });

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  const [entry] = lines;
  expectValidTimingEntry(entry);
  expect(entry.chat_id).toBe(GROUP);
  expect(entry.message_id).toBe("IN-1");
  expect(entry.messages).toBe(3);
  expect(entry.wait_newest_s).toBeDefined();
  expect(entry.wait_newest_s).toBeLessThanOrEqual(entry.wait_s);

  // Nothing remains waiting after settling all three.
  await server.tool("reply", { chat_id: GROUP, text: "extra" });
  expect(timingLines(server)).toHaveLength(1);
});

test("WHATSAPP_TIMING_LOG=1 with reply_to settles only that message and leaves the rest waiting", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([
    textMessage({ id: "IN-1", text: "first" }),
    textMessage({ id: "IN-2", text: "second" }),
    textMessage({ id: "IN-3", text: "third" }),
  ]);
  await server.until(() => server!.deliveredIds().includes("IN-3"));

  // Settle only the middle message via reply_to.
  await server.tool("reply", {
    chat_id: GROUP,
    text: "answering second",
    reply_to: "IN-2",
  });
  const afterFirst = timingLines(server);
  expect(afterFirst).toHaveLength(1);
  expectValidTimingEntry(afterFirst[0]);
  expect(afterFirst[0].chat_id).toBe(GROUP);
  expect(afterFirst[0].message_id).toBe("IN-2");
  expect(afterFirst[0].messages).toBe(1);
  expect(Object.hasOwn(afterFirst[0], "wait_newest_s")).toBe(false);

  // A subsequent plain reply settles the remaining two (oldest is IN-1).
  await server.tool("reply", { chat_id: GROUP, text: "answering the rest" });
  const afterSecond = timingLines(server);
  expect(afterSecond).toHaveLength(2);
  expectValidTimingEntry(afterSecond[1]);
  expect(afterSecond[1].chat_id).toBe(GROUP);
  expect(afterSecond[1].message_id).toBe("IN-1");
  expect(afterSecond[1].messages).toBe(2);
  expect(afterSecond[1].wait_newest_s).toBeDefined();
  expect(afterSecond[1].wait_newest_s).toBeLessThanOrEqual(
    afterSecond[1].wait_s,
  );

  // Everything is now settled.
  await server.tool("reply", { chat_id: GROUP, text: "nothing waiting" });
  expect(timingLines(server)).toHaveLength(2);
});

// ─── Real wait, multi-part replies, per-chat isolation ─────────────────

test("WHATSAPP_TIMING_LOG=1 reflects a ~300 ms pause in thinking_s and wait_s", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([textMessage({ id: "IN-WAIT", text: "take a moment" })]);
  await server.until(() => server!.deliveredIds().includes("IN-WAIT"));

  await pause(300);
  await server.tool("reply", { chat_id: GROUP, text: "here is the answer" });

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  const [entry] = lines;
  expectValidTimingEntry(entry);
  expect(entry.thinking_s).toBeGreaterThanOrEqual(0.25);
  expect(entry.wait_s).toBeGreaterThanOrEqual(0.25);
});

test("WHATSAPP_TIMING_LOG=1 records parts > 1 for a chunked reply", async () => {
  server = await startFakeWaServer(access({ textChunkLimit: 12 }), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([textMessage({ id: "IN-CHUNK", text: "tell me more" })]);
  await server.until(() => server!.deliveredIds().includes("IN-CHUNK"));

  await server.tool("reply", {
    chat_id: GROUP,
    text: "one two three four five six seven",
  });

  const sentCount = server.sends().length;
  expect(sentCount).toBeGreaterThan(1);

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  const [entry] = lines;
  expectValidTimingEntry(entry);
  expect(entry.parts).toBe(sentCount);
  expect(entry.parts).toBeGreaterThan(1);
});

test("WHATSAPP_TIMING_LOG=1 tracks waiting messages and writes lines per chat", async () => {
  server = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "from group one" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "from group two" }),
  ]);
  await server.until(
    () =>
      server!.deliveredIds().includes("G-1") &&
      server!.deliveredIds().includes("O-1"),
  );

  await server.tool("reply", { chat_id: OTHER_GROUP, text: "reply two" });
  expect(timingLines(server)).toHaveLength(1);
  expect(timingLines(server)[0].chat_id).toBe(OTHER_GROUP);
  expect(timingLines(server)[0].message_id).toBe("O-1");

  await server.tool("reply", { chat_id: GROUP, text: "reply one" });
  const lines = timingLines(server);
  expect(lines).toHaveLength(2);
  expectValidTimingEntry(lines[0]);
  expectValidTimingEntry(lines[1]);
  expect(lines[1].chat_id).toBe(GROUP);
  expect(lines[1].message_id).toBe("G-1");
});

// ─── Never timed: undelivered, server's own sends, owner messages ──────

test("WHATSAPP_TIMING_LOG=1 never times undelivered messages (unmentioned in mention-gated group or disabled chat)", async () => {
  server = await startFakeWaServer(
    access({
      mentionPatterns: ["^bot\\b"],
      groups: {
        [GROUP]: { requireMention: true, allowFrom: [] },
        [OTHER_GROUP]: { requireMention: false, allowFrom: [] },
      },
    }),
    { env: { WHATSAPP_TIMING_LOG: "1" } },
  );

  // Put a barrier message in OTHER_GROUP so GROUP and THIRD_GROUP are processed
  // completely without adding a waiting message to GROUP.
  server.upsert([
    textMessage({ id: "UNMENTIONED", chat: GROUP, text: "just chatting" }),
    textMessage({ id: "DISABLED", chat: THIRD_GROUP, text: "not enabled" }),
    textMessage({ id: "BARRIER", chat: OTHER_GROUP, text: "barrier" }),
  ]);
  await server.until(() => server!.deliveredIds().includes("BARRIER"));
  expect(server.deliveredIds()).toEqual(["BARRIER"]);

  // Replying in GROUP writes no timing line because UNMENTIONED was not delivered.
  await server.tool("reply", { chat_id: GROUP, text: "unprompted reply" });
  expect(timingLines(server)).toHaveLength(0);

  // Attempting to reply in a disabled chat fails and writes no timing line.
  const disabledRes = await server.tool("reply", {
    chat_id: THIRD_GROUP,
    text: "should fail",
  });
  expect(disabledRes.isError).toBe(true);
  expect(timingLines(server)).toHaveLength(0);

  // Replying to the delivered barrier in OTHER_GROUP writes only OTHER_GROUP.
  await server.tool("reply", { chat_id: OTHER_GROUP, text: "barrier reply" });
  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  expect(lines[0].chat_id).toBe(OTHER_GROUP);
  expect(lines[0].message_id).toBe("BARRIER");
});

test("WHATSAPP_TIMING_LOG=1 never times the server's own echoed sends", async () => {
  server = await startFakeWaServer(twoGroupsAccess(), {
    env: {
      WHATSAPP_TIMING_LOG: "1",
      WHATSAPP_OWNER_MESSAGES: "1",
      FAKE_WA_ECHO: "append",
    },
  });
  server.upsert([textMessage({ id: "IN-1", chat: GROUP, text: "ping" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));

  await server.tool("reply", { chat_id: GROUP, text: "pong" });
  expect(timingLines(server)).toHaveLength(1);

  // Barrier in OTHER_GROUP guarantees the echo of our own send was processed.
  server.upsert([
    textMessage({ id: "BARRIER", chat: OTHER_GROUP, text: "flush echo" }),
  ]);
  await server.until(() => server!.deliveredIds().includes("BARRIER"));

  // A follow-up reply in GROUP must not treat the echoed send as a waiting message.
  await server.tool("reply", { chat_id: GROUP, text: "follow up" });
  expect(timingLines(server)).toHaveLength(1);
});

test("WHATSAPP_TIMING_LOG=1 does not time owner-typed messages when WHATSAPP_OWNER_MESSAGES is off", async () => {
  server = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  server.upsert([
    textMessage({
      id: "OWN-1",
      chat: GROUP,
      fromMe: true,
      text: "owner note while setting is off",
    }),
    textMessage({ id: "BARRIER", chat: OTHER_GROUP, text: "barrier" }),
  ]);
  await server.until(() => server!.deliveredIds().includes("BARRIER"));
  expect(server.deliveredIds()).toEqual(["BARRIER"]);

  await server.tool("reply", { chat_id: GROUP, text: "should not be timed" });
  expect(timingLines(server)).toHaveLength(0);

  // Sanity check that timing is active for the delivered barrier in OTHER_GROUP.
  await server.tool("reply", { chat_id: OTHER_GROUP, text: "barrier reply" });
  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  expect(lines[0].chat_id).toBe(OTHER_GROUP);
  expect(lines[0].message_id).toBe("BARRIER");
});

test("WHATSAPP_TIMING_LOG=1 times an owner-typed message when WHATSAPP_OWNER_MESSAGES=1 delivers it", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1", WHATSAPP_OWNER_MESSAGES: "1" },
  });
  server.upsert([
    textMessage({
      id: "OWN-1",
      chat: GROUP,
      fromMe: true,
      text: "owner asks Claude",
    }),
  ]);
  await server.until(() => server!.deliveredIds().includes("OWN-1"));

  await server.tool("reply", { chat_id: GROUP, text: "on it" });

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  expectValidTimingEntry(lines[0]);
  expect(lines[0].chat_id).toBe(GROUP);
  expect(lines[0].message_id).toBe("OWN-1");
  expect(lines[0].messages).toBe(1);
});

// ─── status tool summary ───────────────────────────────────────────────

test("WHATSAPP_TIMING_LOG=1 status shows none recorded initially and per-chat reply lines afterwards", async () => {
  server = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });

  // Before any replies are recorded.
  const beforeLines = server.text(await server.tool("status")).split("\n");
  const beforeHeader = beforeLines.find((line) =>
    line.startsWith("Reply times, last 24 hours:"),
  );
  expect(beforeHeader).toBeDefined();
  expect(beforeHeader!.trimEnd().endsWith("none recorded")).toBe(true);

  // Record 2 replies in GROUP and 2 replies in OTHER_GROUP.
  for (const [n, chat] of [
    [1, GROUP],
    [2, GROUP],
    [1, OTHER_GROUP],
    [2, OTHER_GROUP],
  ] as const) {
    const id = `${chat === GROUP ? "G" : "O"}-${n}`;
    server.upsert([textMessage({ id, chat, text: `msg ${n}` })]);
    await server.until(() => server!.deliveredIds().includes(id));
    await server.tool("reply", { chat_id: chat, text: `reply ${n}` });
  }

  const afterLines = server.text(await server.tool("status")).split("\n");
  const headerIdx = afterLines.findIndex((line) =>
    line.startsWith("Reply times, last 24 hours:"),
  );
  expect(headerIdx).toBeGreaterThanOrEqual(0);
  expect(afterLines[headerIdx]).not.toContain("none recorded");

  const summaryLines = afterLines.slice(headerIdx + 1);
  const groupSummary = summaryLines.filter((line) => line.includes(GROUP));
  const otherSummary = summaryLines.filter((line) =>
    line.includes(OTHER_GROUP),
  );
  expect(groupSummary).toHaveLength(1);
  expect(otherSummary).toHaveLength(1);
  expect(groupSummary[0]).toContain("replies");
  expect(groupSummary[0]).toMatch(/\b2\b/);
  expect(otherSummary[0]).toContain("replies");
  expect(otherSummary[0]).toMatch(/\b2\b/);
});
