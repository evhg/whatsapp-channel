// New in the evhg/whatsapp-channel fork. WHATSAPP_SESSION and routes.json on
// the real server, against the fake socket (scripts/fake-wa-test-helpers.ts).
// The rule itself is unit-tested in lib/session-routes.test.ts, and
// scripts/linked-device-routing-acceptance.test.ts covers it from its
// specification; this file holds what those two leave out: catch_up, the
// status lines, scheduled tasks, and a file that breaks while running.

import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GROUP,
  OTHER_GROUP,
  startFakeWaServer,
  textMessage,
  type FakeWaServer,
} from "./fake-wa-test-helpers";

const access = () => ({
  dmPolicy: "allowlist",
  allowFrom: [],
  groups: {
    [GROUP]: { requireMention: false, allowFrom: [] },
    [OTHER_GROUP]: { requireMention: false, allowFrom: [] },
  },
  pending: {},
});
const routesFile = (routes: Record<string, string>) => ({
  "routes.json": JSON.stringify({ routes }),
});

let primary: FakeWaServer | undefined;
let secondary: FakeWaServer | undefined;
afterEach(async () => {
  await secondary?.close();
  secondary = undefined;
  await primary?.close();
  primary = undefined;
});

const textOf = (result: any): string =>
  result.content.map((item: any) => item.text ?? "").join("\n");

/** An unnamed primary and a secondary named "kitchen" that GROUP is routed
 *  to. OTHER_GROUP is not routed, so it is the primary's. */
async function kitchenPair(env: Record<string, string> = {}) {
  primary = await startFakeWaServer(access(), {
    env,
    files: routesFile({ [GROUP]: "kitchen" }),
  });
  secondary = await startFakeWaServer(
    {},
    { secondaryOf: primary.dir, env: { ...env, WHATSAPP_SESSION: "kitchen" } },
  );
  return { primary, secondary };
}

/** Puts one message in each group and waits until each reached its session. */
async function oneInEach(p: FakeWaServer, s: FakeWaServer) {
  p.upsert([
    textMessage({ id: "K-1", chat: GROUP, text: "for the kitchen" }),
    textMessage({ id: "U-1", chat: OTHER_GROUP, text: "for the rest" }),
  ]);
  await s.until(() => s.deliveredIds().includes("K-1"));
  await p.until(() => p.deliveredIds().includes("U-1"));
}

test("routing: each session is told its name at startup, and the primary logs who attached", async () => {
  const { primary: p } = await kitchenPair();
  const diag = readFileSync(join(p.dir, "diag.log"), "utf8");
  expect(diag).toContain("that secondary is the session kitchen");
  expect(p.stderr()).not.toContain("WHATSAPP_SESSION");
});

test("routing: a named primary says so in diag.log", async () => {
  primary = await startFakeWaServer(access(), {
    env: { WHATSAPP_SESSION: "kitchen" },
  });
  expect(primary.stderr()).toContain("WHATSAPP_SESSION=kitchen");
});

test("routing: catch_up shows a session its own chats only", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  await oneInEach(p, s);

  // The counts list names a chat by its group name, and the fake gives both
  // groups the same one: each session lists one chat, not two.
  const chatsListed = (text: string) => text.split("Fixture Group").length - 1;
  expect(chatsListed(textOf(await s.tool("catch_up")))).toBe(1);
  expect(chatsListed(textOf(await p.tool("catch_up")))).toBe(1);
  // Asking for the other session's chat by its id finds nothing to show.
  expect(textOf(await p.tool("catch_up", { chat: GROUP }))).not.toContain(
    "for the kitchen",
  );
  expect(textOf(await s.tool("catch_up", { chat: GROUP }))).toContain(
    "for the kitchen",
  );
});

test("routing: wait_for_messages hands a session its own chats only", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  await oneInEach(p, s);

  const mine = textOf(await s.tool("wait_for_messages"));
  expect(mine).toContain("K-1");
  expect(mine).not.toContain("U-1");
  const rest = textOf(await p.tool("wait_for_messages"));
  expect(rest).toContain("U-1");
  expect(rest).not.toContain("K-1");
});

test("routing: a reply marks only the replying session's chat as answered", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  await oneInEach(p, s);
  expect(
    (await s.tool("reply", { chat_id: GROUP, text: "on it" })).isError,
  ).toBeFalsy();

  const waiting = p
    .loggedLines()
    .filter((line) => line.direction === "in" && !line.replied)
    .map((line) => line.id);
  expect(waiting).toEqual(["U-1"]);
});

test("routing: status names the session, who is attached, the routes and who is missing", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  writeFileSync(
    join(p.dir, "routes.json"),
    JSON.stringify({ routes: { [GROUP]: "kitchen", [OTHER_GROUP]: "garden" } }),
  );
  const mine = textOf(await s.tool("status"));
  expect(mine).toContain("Session: kitchen\n");
  expect(mine).toContain("Attached sessions: (unnamed), kitchen\n");
  expect(mine).toContain("Routes: 2 chat(s) in routes.json\n");
  expect(mine).toContain(`  ${GROUP} -> kitchen\n`);
  expect(mine).toContain(
    'No attached session is named "garden": messages in its chats wait in the log.',
  );
  expect(textOf(await p.tool("status"))).toContain("Session: (unnamed)\n");
});

test("routing: a file that breaks while running keeps the routes it had", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  await oneInEach(p, s);
  writeFileSync(join(p.dir, "routes.json"), "{ not json");

  p.upsert([
    textMessage({ id: "K-2", chat: GROUP, text: "still for the kitchen" }),
    textMessage({ id: "U-2", chat: OTHER_GROUP, text: "still for the rest" }),
  ]);
  await s.until(() => s.deliveredIds().includes("K-2"));
  await p.until(() => p.deliveredIds().includes("U-2"));
  expect(p.deliveredIds()).toEqual(["U-1", "U-2"]);
  expect(s.deliveredIds()).toEqual(["K-1", "K-2"]);
  expect(textOf(await p.tool("status"))).toContain(
    "The last version that could be read is still in force.",
  );
  expect((await p.tool("reply", { chat_id: GROUP, text: "x" })).isError).toBe(
    true,
  );
  expect(
    (await s.tool("reply", { chat_id: GROUP, text: "y" })).isError,
  ).toBeFalsy();
});

test("routing: a refused call says whose chat it is", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  const fromUnnamed = await p.tool("reply", { chat_id: GROUP, text: "x" });
  expect(fromUnnamed.isError).toBe(true);
  expect(textOf(fromUnnamed)).toContain('belongs to the session "kitchen"');
  const fromKitchen = await s.tool("reply", {
    chat_id: OTHER_GROUP,
    text: "x",
  });
  expect(fromKitchen.isError).toBe(true);
  expect(textOf(fromKitchen)).toContain(
    "is not routed to this session (kitchen)",
  );
  expect(p.sends()).toEqual([]);
});

test("routing: the timing log names the session that replied", async () => {
  const { primary: p, secondary: s } = await kitchenPair({
    WHATSAPP_TIMING_LOG: "1",
  });
  await oneInEach(p, s);
  await s.tool("reply", { chat_id: GROUP, text: "on it" });
  await p.tool("reply", { chat_id: OTHER_GROUP, text: "ok" });

  const lines = readFileSync(join(p.dir, "timing.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(lines.map((l) => [l.chat_id, l.message_id, l.session])).toEqual([
    [GROUP, "K-1", "kitchen"],
    [OTHER_GROUP, "U-1", undefined],
  ]);
});

// The scheduler looks at the clock every 20 seconds, so this one test waits
// for its first look. A scheduled task used to reach the primary's session
// only; for a group routed elsewhere it has to go there instead.
test("routing: a scheduled task runs in the session its group is routed to", async () => {
  const cron = (name: string) =>
    `# Group\n\n## Cron Jobs\n\n- **${name}**: every minute (cron: "* * * * *")\n`;
  primary = await startFakeWaServer(access(), {
    files: {
      ...routesFile({ [GROUP]: "kitchen" }),
      [`groups/${GROUP}/config.md`]: cron("Kitchen task"),
      [`groups/${OTHER_GROUP}/config.md`]: cron("Other task"),
    },
  });
  secondary = await startFakeWaServer(
    {},
    { secondaryOf: primary.dir, env: { WHATSAPP_SESSION: "kitchen" } },
  );
  const p = primary;
  const s = secondary;
  const tasks = (session: FakeWaServer) =>
    session
      .delivered()
      .filter((params) => String(params.content).startsWith("[CRON]"))
      .map((params) => params.meta.chat_id);
  const deadline = Date.now() + 28_000;
  while (Date.now() < deadline && !(tasks(p).length > 0 && tasks(s).length > 0))
    await new Promise((resolve) => setTimeout(resolve, 100));

  expect([...new Set(tasks(s))]).toEqual([GROUP]);
  expect([...new Set(tasks(p))]).toEqual([OTHER_GROUP]);
}, 35_000);
