// WHATSAPP_OWNER_MESSAGES and WHATSAPP_AUTO_TYPING on the real server, against
// the fake socket (scripts/fake-wa-test-helpers.ts). The rules themselves are
// unit-tested in lib/owner-messages.test.ts and lib/auto-typing.test.ts; this
// file proves server.ts is wired to them. scripts/linked-device-acceptance
// .test.ts covers the same two settings from their specification.

import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { aesEncryptGCM, hmacSign, proto } from "@whiskeysockets/baileys";
import { optionHash } from "../lib/polls";
import {
  GROUP,
  MEMBER,
  OWN_JID,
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

const instructions = (s: FakeWaServer): string =>
  s.replies.get(1).result.instructions;

// ─── WHATSAPP_OWNER_MESSAGES ────────────────────────────────────────────

test("owner messages on: the server says so at startup and tells Claude what from_owner means", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_OWNER_MESSAGES: "1" },
  });
  expect(server.stderr()).toContain("WHATSAPP_OWNER_MESSAGES=1");
  expect(instructions(server)).toContain('from_owner="true"');
});

test("owner messages off: nothing about it at startup or in the instructions", async () => {
  server = await startFakeWaServer(access());
  expect(server.stderr()).not.toContain("WHATSAPP_OWNER_MESSAGES");
  expect(instructions(server)).not.toContain("from_owner");
});

test("owner messages on: a typed group message is delivered marked from_owner, and still logged as a hand reply", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_OWNER_MESSAGES: "1" },
  });
  const marker = await server.settle([
    textMessage({ id: "IN-1", text: "anyone there?" }),
    textMessage({ id: "OWN-1", fromMe: true, text: "what is the score?" }),
  ]);

  expect(server.deliveredIds()).toEqual(["IN-1", "OWN-1", marker]);
  const owner = server.delivered()[1];
  expect(owner.content).toBe("what is the score?");
  expect(owner.meta).toMatchObject({
    chat_id: GROUP,
    message_id: "OWN-1",
    user_id: OWN_JID,
    from_owner: "true",
    chat_type: "group",
    group_name: "Fixture Group",
  });
  // A member's message never carries the mark.
  expect(server.delivered()[0].meta.from_owner).toBeUndefined();
  expect(server.delivered()[2].meta.from_owner).toBeUndefined();

  // The hand-reply log is exactly what it is with the setting off.
  const lines = server.loggedLines();
  expect(lines.find((line) => line.id === "OWN-1")).toMatchObject({
    chat_id: GROUP,
    user_id: OWN_JID,
    text: "what is the score?",
    direction: "out",
    by: "owner",
    replied: true,
  });
  expect(lines.filter((line) => line.id === "OWN-1")).toHaveLength(1);
  expect(lines.find((line) => line.id === "IN-1")?.replied).toBe(true);
});

// See scripts/fake-wa-socket.ts for the three ways the echo can arrive.
for (const echo of ["append", "early", "late"]) {
  test(`owner messages on: the server's own reply is never handed back to Claude (echo: ${echo})`, async () => {
    server = await startFakeWaServer(access(), {
      env: { WHATSAPP_OWNER_MESSAGES: "1", FAKE_WA_ECHO: echo },
    });
    await server.settle([textMessage({ id: "IN-1", text: "ping" })]);
    await server.tool("reply", { chat_id: GROUP, text: "pong" });
    await server.tool("reply", { chat_id: GROUP, text: "pong again" });
    const marker = await server.settle([]);

    expect(server.sends().map((call) => call.content.text)).toEqual([
      "pong",
      "pong again",
    ]);
    expect(server.deliveredIds()).toEqual(["IN-1", expect.any(String), marker]);
    for (const params of server.delivered())
      expect(params.meta.from_owner).toBeUndefined();
  });
}

test("owner messages on: Claude can quote the owner's message in its reply", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_OWNER_MESSAGES: "1" },
  });
  await server.settle([
    textMessage({ id: "OWN-1", fromMe: true, text: "what is the score?" }),
  ]);
  await server.tool("reply", {
    chat_id: GROUP,
    text: "6-4",
    reply_to: "OWN-1",
  });
  const quoted = server
    .calls()
    .filter((call) => call.call === "sendMessage")
    .at(-1);
  expect(quoted.content.text).toBe("6-4");
  expect(quoted.quoted).toBe("OWN-1");
});

// ─── WHATSAPP_AUTO_TYPING ───────────────────────────────────────────────

test("auto typing off: the server says so at startup", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_AUTO_TYPING: "0" },
  });
  expect(server.stderr()).toContain("WHATSAPP_AUTO_TYPING=0");
});

test("auto typing: a value that is not 0 is reported and changes nothing", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_AUTO_TYPING: "off" },
  });
  expect(server.stderr()).toContain('WHATSAPP_AUTO_TYPING="off" is not 0');
  server.upsert([textMessage({ id: "IN-1", text: "hello" })]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));
  expect(server.presence(GROUP)).toEqual(["composing"]);
});

for (const maxMinutes of [undefined, "0"]) {
  test(`auto typing off: a delivered message sends no typing at all (WHATSAPP_TYPING_MAX_MINUTES ${maxMinutes ?? "unset"})`, async () => {
    server = await startFakeWaServer(access(), {
      env: {
        WHATSAPP_AUTO_TYPING: "0",
        ...(maxMinutes ? { WHATSAPP_TYPING_MAX_MINUTES: maxMinutes } : {}),
      },
    });
    const marker = await server.settle([
      textMessage({ id: "IN-1", text: "hello" }),
    ]);
    expect(server.deliveredIds()).toEqual(["IN-1", marker]);
    await server.tool("reply", { chat_id: GROUP, text: "hi" });
    await server.settle([]);
    expect(server.presence(GROUP)).toEqual([]);
  });
}

// What a voter's phone does (lib/polls.test.ts has the same helper): seal the
// picked option's hash with a key derived from the poll's secret.
function sealVote(
  picked: string[],
  ctx: { pollId: string; creator: string; voter: string; secret: Buffer },
): proto.Message.IPollEncValue {
  const sign = Buffer.concat([
    Buffer.from(ctx.pollId),
    Buffer.from(ctx.creator),
    Buffer.from(ctx.voter),
    Buffer.from("Poll Vote"),
    new Uint8Array([1]),
  ]);
  const key = hmacSign(sign, hmacSign(ctx.secret, new Uint8Array(32)));
  const iv = randomBytes(12);
  const plain = proto.Message.PollVoteMessage.encode({
    selectedOptions: picked.map(optionHash),
  }).finish();
  return {
    encPayload: aesEncryptGCM(
      plain,
      key,
      iv,
      Buffer.from(`${ctx.pollId}\u0000${ctx.voter}`),
    ),
    encIv: iv,
  };
}

/** Sends a poll through the server and has a group member vote on it.
 *  Resolves once the vote reached Claude. */
async function voteOnAPoll(s: FakeWaServer): Promise<void> {
  await s.tool("send_poll", {
    chat_id: GROUP,
    question: "Ship it?",
    options: ["Yes", "No"],
  });
  const poll = s.sends().at(-1);
  const vote = sealVote(["Yes"], {
    pollId: poll.id,
    creator: OWN_JID,
    voter: MEMBER,
    secret: Buffer.from(poll.content.poll.messageSecret.data),
  });
  s.upsert([
    {
      key: {
        remoteJid: GROUP,
        id: "VOTE-1",
        fromMe: false,
        participant: MEMBER,
      },
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: {
            remoteJid: GROUP,
            id: poll.id,
            fromMe: true,
          },
          vote,
        },
      },
      messageTimestamp: Math.floor(Date.now() / 1000),
      pushName: "Fixture Member",
    },
  ]);
  await s.until(
    () => s.deliveredIds().includes("VOTE-1"),
    "the vote to reach Claude",
  );
}

test("a poll vote shows typing by default", async () => {
  server = await startFakeWaServer(access());
  await voteOnAPoll(server);
  expect(server.presence(GROUP)).toEqual(["composing"]);
});

test("auto typing off: a poll vote is delivered without typing", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_AUTO_TYPING: "0" },
  });
  await voteOnAPoll(server);
  expect(server.delivered().at(-1).meta.poll_id).toBeDefined();
  expect(server.presence(GROUP)).toEqual([]);
});

test("auto typing off: set_presence still shows typing, and the reply clears it", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_AUTO_TYPING: "0" },
  });
  await server.settle([textMessage({ id: "IN-1", text: "hello" })]);
  await server.tool("set_presence", { chat_id: GROUP, state: "composing" });
  await server.tool("reply", { chat_id: GROUP, text: "hi" });
  await server.tool("set_presence", { chat_id: GROUP, state: "recording" });
  await server.tool("set_presence", { chat_id: GROUP, state: "paused" });
  expect(server.presence(GROUP)).toEqual([
    "composing",
    "paused",
    "recording",
    "paused",
  ]);
});
