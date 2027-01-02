// New in the evhg/whatsapp-channel fork. WHATSAPP_TIMING_LOG on the real
// server, against the fake socket (scripts/fake-wa-test-helpers.ts). The
// arithmetic is unit-tested in lib/timing-log.test.ts; this file proves
// server.ts is wired to it. scripts/linked-device-timing-acceptance.test.ts
// covers the setting from its specification.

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

const access = (over: Record<string, unknown> = {}) => ({
  dmPolicy: "allowlist",
  allowFrom: [],
  groups: { [GROUP]: { requireMention: false, allowFrom: [] } },
  pending: {},
  ...over,
});

let server: FakeWaServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const ON = { env: { WHATSAPP_TIMING_LOG: "1" } };
const timingFile = (s: FakeWaServer) => join(s.dir, "timing.jsonl");
const timingLines = (s: FakeWaServer): any[] =>
  existsSync(timingFile(s))
    ? readFileSync(timingFile(s), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const statusText = async (s: FakeWaServer): Promise<string> =>
  (await s.tool("status")).content[0].text;

test("timing off: no file, nothing at startup, nothing in status", async () => {
  server = await startFakeWaServer(access());
  await server.settle([textMessage({ id: "IN-1", text: "ping" })]);
  await server.tool("reply", { chat_id: GROUP, text: "pong" });

  expect(existsSync(timingFile(server))).toBe(false);
  expect(server.stderr()).not.toContain("WHATSAPP_TIMING_LOG");
  expect(await statusText(server)).not.toContain("Reply times");
});

test("timing on: one line per reply, with the wait split into its parts", async () => {
  server = await startFakeWaServer(access(), ON);
  expect(server.stderr()).toContain("WHATSAPP_TIMING_LOG=1");
  server.upsert([textMessage({ id: "IN-1", text: "ping" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));
  await pause(300);
  await server.tool("reply", { chat_id: GROUP, text: "pong" });
  // Nothing is waiting any more: no second line.
  await server.tool("reply", { chat_id: GROUP, text: "and another thing" });

  const lines = timingLines(server);
  expect(lines).toHaveLength(1);
  const line = lines[0];
  expect(line).toMatchObject({
    chat_id: GROUP,
    message_id: "IN-1",
    messages: 1,
    parts: 1,
  });
  expect(Object.keys(line).sort()).toEqual([
    "chat_id",
    "message_id",
    "messages",
    "parts",
    "phone_lag_s",
    "send_s",
    "thinking_s",
    "to_claude_s",
    "total_s",
    "ts",
    "wait_s",
  ]);
  expect(line.thinking_s).toBeGreaterThanOrEqual(0.25);
  expect(line.wait_s).toBeCloseTo(
    line.to_claude_s + line.thinking_s + line.send_s,
    2,
  );
  expect(line.total_s).toBeGreaterThanOrEqual(line.wait_s);
  // No message text, no names: ids and numbers only.
  expect(JSON.stringify(line)).not.toContain("ping");
  expect(JSON.stringify(line)).not.toContain("Fixture");
});

test("timing on: a reply in several parts, and one that quotes a message", async () => {
  server = await startFakeWaServer(access({ textChunkLimit: 12 }), ON);
  const marker = await server.settle([
    textMessage({ id: "IN-1", text: "first question" }),
    textMessage({ id: "IN-2", text: "second question" }),
  ]);
  await server.tool("reply", {
    chat_id: GROUP,
    text: "the answer to the second",
    reply_to: "IN-2",
  });
  await server.tool("reply", { chat_id: GROUP, text: "ok" });

  expect(
    timingLines(server).map((l) => [l.message_id, l.messages, l.parts > 1]),
  ).toEqual([
    ["IN-2", 1, true],
    ["IN-1", 2, false],
  ]);
  const both = timingLines(server)[1];
  expect(both.wait_newest_s).toBeLessThanOrEqual(both.wait_s);
  expect(marker).toBeDefined();
});

test("timing on: only what was handed to Claude is timed", async () => {
  server = await startFakeWaServer(
    access({
      groups: {
        [GROUP]: { requireMention: false, allowFrom: [] },
        [OTHER_GROUP]: { requireMention: true, allowFrom: [] },
      },
    }),
    ON,
  );
  await server.settle([
    // Not addressed to Claude in a group that needs a mention: logged only.
    textMessage({ id: "QUIET-1", chat: OTHER_GROUP, text: "lunch?" }),
    // The owner's own message, with owner messages off: a hand reply.
    textMessage({ id: "OWN-1", fromMe: true, text: "on my way" }),
  ]);
  await server.tool("reply", { chat_id: OTHER_GROUP, text: "noted" });

  // The only thing waiting anywhere is the marker settle() put in GROUP.
  expect(timingLines(server)).toEqual([]);
  await server.tool("reply", { chat_id: GROUP, text: "hello" });
  expect(timingLines(server).map((l) => l.messages)).toEqual([1]);
});

test("timing on: the owner's own message is timed when it is delivered", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TIMING_LOG: "1", WHATSAPP_OWNER_MESSAGES: "1" },
  });
  server.upsert([textMessage({ id: "OWN-1", fromMe: true, text: "score?" })]);
  await server.until(() => server!.deliveredIds().includes("OWN-1"));
  await server.tool("reply", { chat_id: GROUP, text: "6-4" });

  expect(timingLines(server).map((l) => l.message_id)).toEqual(["OWN-1"]);
});

test("timing on: status sums up the last 24 hours per chat", async () => {
  server = await startFakeWaServer(access(), ON);
  expect(await statusText(server)).toContain(
    "Reply times, last 24 hours: none recorded",
  );
  for (const id of ["IN-1", "IN-2"]) {
    server.upsert([textMessage({ id, text: "ping" })]);
    await server.until(() => server!.deliveredIds().includes(id));
    await server.tool("reply", { chat_id: GROUP, text: "pong" });
  }
  const status = await statusText(server);
  expect(status).toContain("Reply times, last 24 hours:\n");
  expect(status).toMatch(
    new RegExp(`  ${GROUP}: 2 replies, usual wait \\d+\\.\\d s, slowest `),
  );
});

// Found in review: a message the account holder answered on the phone is
// not waiting for Claude, and must not turn up later as a very slow reply.
test("timing on: a chat the account holder answered by hand has nothing waiting", async () => {
  server = await startFakeWaServer(access(), ON);
  const s = server;
  s.upsert([textMessage({ id: "IN-1", text: "anyone there?" })]);
  await s.until(() => s.deliveredIds().includes("IN-1"));
  // The account holder's own answer, typed on the phone; the marker behind
  // it shows the server has finished with it.
  await s.settle([
    textMessage({ id: "OWN-1", fromMe: true, text: "I am here" }),
  ]);
  await s.tool("reply", { chat_id: GROUP, text: "and so am I" });

  // One line, for the marker alone: IN-1 was answered by hand.
  const lines = timingLines(s);
  expect(lines).toHaveLength(1);
  expect(lines[0].messages).toBe(1);
  expect(lines[0].message_id).not.toBe("IN-1");
});

test('timing on: "/new" is not a message that waits for an answer', async () => {
  server = await startFakeWaServer(access(), ON);
  const s = server;
  s.upsert([textMessage({ id: "NEW-1", text: "/new" })]);
  await s.until(
    () =>
      s
        .delivered()
        .some((params) => String(params.content).includes("requested /new")),
    '"/new" to reach Claude',
  );
  await s.tool("reply", { chat_id: GROUP, text: "fresh start" });
  expect(timingLines(s)).toEqual([]);
});

// Found in the second review. The library can hand a send back as a message
// of the account's own before the server has recorded the send as its own;
// that echo is not a hand reply and must not wipe the reply's own line.
for (const echo of ["early", "late"])
  test(`timing on: a reply's own echo (${echo}) does not count as a hand reply`, async () => {
    server = await startFakeWaServer(access(), {
      env: { WHATSAPP_TIMING_LOG: "1", FAKE_WA_ECHO: echo },
    });
    const s = server;
    s.upsert([textMessage({ id: "IN-1", text: "ping" })]);
    await s.until(() => s.deliveredIds().includes("IN-1"));
    await s.tool("reply", { chat_id: GROUP, text: "pong" });
    expect(timingLines(s).map((line) => line.message_id)).toEqual(["IN-1"]);
  });

test("timing on: a reply that is refused before it sends does not hold the chat", async () => {
  server = await startFakeWaServer(access(), ON);
  const s = server;
  const refused = await s.tool("reply", {
    chat_id: GROUP,
    text: "with a file that is not there",
    files: ["/nonexistent/fixture-file.txt"],
  });
  expect(refused.isError).toBe(true);
  s.upsert([textMessage({ id: "IN-1", text: "anyone there?" })]);
  await s.until(() => s.deliveredIds().includes("IN-1"));
  await s.settle([
    textMessage({ id: "OWN-1", fromMe: true, text: "I am here" }),
  ]);
  await s.tool("reply", { chat_id: GROUP, text: "and so am I" });
  const lines = timingLines(s);
  expect(lines).toHaveLength(1);
  expect(lines[0].messages).toBe(1);
  expect(lines[0].message_id).not.toBe("IN-1");
});
