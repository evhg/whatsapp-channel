// The real server on its linked-device path, against a fake socket
// (scripts/fake-wa-test-helpers.ts). These tests pin what the server does
// with no optional setting turned on; a setting that is off by default must
// leave every one of them passing unchanged.

import { afterEach, expect, test } from "bun:test";
import {
  GROUP,
  MEMBER,
  OTHER_GROUP,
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

test("a group member's message reaches Claude and shows typing", async () => {
  server = await startFakeWaServer(access());
  const message = textMessage({ id: "IN-1", text: "what time is the match?" });
  server.upsert([message]);
  await server.until(() => server!.deliveredIds().includes("IN-1"));

  const [params] = server.delivered();
  expect(params.content).toBe("what time is the match?");
  expect(params.meta).toMatchObject({
    chat_id: GROUP,
    message_id: "IN-1",
    user_id: MEMBER,
    chat_type: "group",
  });
  expect(params.meta.from_owner).toBeUndefined();
  expect(server.presence(GROUP)).toEqual(["composing"]);
  expect(server.loggedLines()).toMatchObject([
    { id: "IN-1", chat_id: GROUP, direction: "in", replied: false },
  ]);
});

test("with the kept-up indicator off, one typing update is still sent at pickup", async () => {
  server = await startFakeWaServer(access(), {
    env: { WHATSAPP_TYPING_MAX_MINUTES: "0" },
  });
  await server.settle([textMessage({ id: "IN-1", text: "hello" })]);
  // One for IN-1 and one for the trailing marker message.
  expect(server.presence(GROUP)).toEqual(["composing", "composing"]);
});

test("a message from a group that is not enabled is dropped without typing", async () => {
  server = await startFakeWaServer(access());
  await server.settle([
    textMessage({ id: "IN-1", chat: OTHER_GROUP, text: "hello" }),
  ]);
  expect(server.deliveredIds()).not.toContain("IN-1");
  expect(server.presence(OTHER_GROUP)).toEqual([]);
  expect(server.loggedLines().map((line) => line.id)).not.toContain("IN-1");
});

test("what the owner types in a group is logged as a hand reply, not delivered", async () => {
  server = await startFakeWaServer(access());
  const marker = await server.settle([
    textMessage({ id: "IN-1", text: "anyone there?" }),
    textMessage({ id: "OWN-1", fromMe: true, text: "I am here" }),
  ]);

  expect(server.deliveredIds()).toEqual(["IN-1", marker]);
  const lines = server.loggedLines();
  expect(lines.find((line) => line.id === "OWN-1")).toMatchObject({
    chat_id: GROUP,
    user_id: OWN_JID,
    text: "I am here",
    direction: "out",
    by: "owner",
    replied: true,
  });
  // The hand reply answers what was waiting in that chat.
  expect(lines.find((line) => line.id === "IN-1")?.replied).toBe(true);
});

test("the server's own reply comes back as an echo and is neither delivered nor logged as a hand reply", async () => {
  server = await startFakeWaServer(access());
  await server.settle([textMessage({ id: "IN-1", text: "ping" })]);
  await server.tool("reply", { chat_id: GROUP, text: "pong" });
  const marker = await server.settle([]);

  expect(server.sends().map((call) => call.content.text)).toEqual(["pong"]);
  expect(server.deliveredIds()).toEqual(["IN-1", expect.any(String), marker]);
  expect(
    server.loggedLines().filter((line) => line.by === "owner"),
  ).toHaveLength(0);
  // The reply took the indicator down again.
  expect(server.presence(GROUP).at(-2)).toBe("paused");
});

test("set_presence shows and clears typing on request", async () => {
  server = await startFakeWaServer(access());
  await server.tool("set_presence", { chat_id: GROUP, state: "composing" });
  await server.tool("set_presence", { chat_id: GROUP, state: "paused" });
  expect(server.presence(GROUP)).toEqual(["composing", "paused"]);
});
