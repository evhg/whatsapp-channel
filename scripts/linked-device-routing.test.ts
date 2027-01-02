// New in the evhg/whatsapp-channel fork. WHATSAPP_SESSION and routes.json on
// the real server, against the fake socket (scripts/fake-wa-test-helpers.ts).
// The rule itself is unit-tested in lib/session-routes.test.ts, and
// scripts/linked-device-routing-acceptance.test.ts covers it from its
// specification; this file holds what those two leave out: catch_up, the
// status lines, scheduled tasks, and a file that breaks while running.

import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { ipcSocketPath } from "./ipc";
import {
  GROUP,
  MEMBER,
  OTHER_GROUP,
  pause,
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
let extras: FakeWaServer[] = [];
afterEach(async () => {
  // A server takes about two seconds to stop: the secondaries together,
  // then the primary, which removes the state dir.
  await Promise.all([...extras, secondary].map((session) => session?.close()));
  extras = [];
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

// ─── Found in review: ways around the rule ──────────────────────────────

test("routing: the server's own notices reach a named session too", async () => {
  primary = await startFakeWaServer(access(), {
    env: { WHATSAPP_SESSION: "kitchen", WHATSAPP_QUIET: "0" },
    files: routesFile({ [GROUP]: "garden", "*": "home" }),
  });
  const p = primary;
  await p.until(
    () => p.delivered().some((params) => params.meta?.chat_id === "system"),
    "the connected notice",
  );
  // And a message for another session still does not.
  p.upsert([textMessage({ id: "G-1", chat: GROUP, text: "for the garden" })]);
  await pause(400);
  expect(p.deliveredIds()).not.toContain("G-1");
});

test("routing: a direct chat is one chat however its id is written", async () => {
  primary = await startFakeWaServer(
    { ...access(), allowFrom: [MEMBER] },
    { files: routesFile({ [MEMBER]: "kitchen" }) },
  );
  secondary = await startFakeWaServer(
    {},
    { secondaryOf: primary.dir, env: { WHATSAPP_SESSION: "kitchen" } },
  );
  const p = primary;
  const s = secondary;
  const withDevice = MEMBER.replace("@", ":0@");
  const oldStyle = MEMBER.replace("@s.whatsapp.net", "@c.us");

  // A message that arrives under another spelling still goes to its session.
  p.upsert([
    textMessage({ id: "D-1", chat: withDevice, text: "hello" }),
    textMessage({ id: "U-1", chat: OTHER_GROUP, text: "for the rest" }),
  ]);
  await s.until(() => s.deliveredIds().includes("D-1"));
  await p.until(() => p.deliveredIds().includes("U-1"));
  expect(p.deliveredIds()).toEqual(["U-1"]);

  for (const spelling of [MEMBER, withDevice, oldStyle]) {
    const refused = await p.tool("reply", { chat_id: spelling, text: "x" });
    expect([spelling, refused.isError]).toEqual([spelling, true]);
    expect(textOf(refused)).toContain('belongs to the session "kitchen"');
  }
  expect(p.sends()).toEqual([]);
  expect(
    (await s.tool("reply", { chat_id: withDevice, text: "hi" })).isError,
  ).toBeFalsy();
  expect(p.sends()).toHaveLength(1);
});

// Found in the second review: a secondary read lid-map.json once, at start.
test("routing: a direct chat whose @lid id the primary learns later still reaches its session", async () => {
  primary = await startFakeWaServer(
    { ...access(), allowFrom: [MEMBER] },
    { files: routesFile({ [MEMBER]: "kitchen" }) },
  );
  secondary = await startFakeWaServer(
    {},
    { secondaryOf: primary.dir, env: { WHATSAPP_SESSION: "kitchen" } },
  );
  const p = primary;
  const s = secondary;
  const LID = "777000111@lid";
  p.emit("lid-mapping.update", { lid: LID, pn: MEMBER });
  p.upsert([
    textMessage({ id: "LID-1", chat: LID, text: "hello under the other id" }),
    textMessage({ id: "U-1", chat: OTHER_GROUP, text: "for the rest" }),
  ]);
  await s.until(() => s.deliveredIds().includes("LID-1"));
  await p.until(() => p.deliveredIds().includes("U-1"));
  expect(p.deliveredIds()).toEqual(["U-1"]);
  expect(
    (await s.tool("reply", { chat_id: LID, text: "hi" })).isError,
  ).toBeFalsy();
  const refused = await p.tool("reply", { chat_id: LID, text: "x" });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain('belongs to the session "kitchen"');
});

// Found in the second family's review: a secondary that takes over as the
// primary kept the id map it read at its own start.
test("routing: a secondary that becomes the primary knows the ids the old primary learned", async () => {
  primary = await startFakeWaServer(
    { ...access(), allowFrom: [MEMBER] },
    { files: routesFile({ [MEMBER]: "kitchen" }) },
  );
  secondary = await startFakeWaServer({}, { secondaryOf: primary.dir });
  const p = primary;
  const s = secondary;
  const LID = "777000111@lid";
  p.emit("lid-mapping.update", { lid: LID, pn: MEMBER });
  // For the kitchen, which is not attached: it waits in the log.
  p.upsert([
    textMessage({ id: "LID-1", chat: LID, text: "for the kitchen only" }),
    textMessage({ id: "U-1", chat: OTHER_GROUP, text: "for the rest" }),
  ]);
  await p.until(() => p.deliveredIds().includes("U-1"));
  expect(p.loggedLines().map((line) => line.id)).toContain("LID-1");

  // The primary dies; the unnamed secondary takes over.
  const connections = () =>
    readFileSync(join(p.dir, "diag.log"), "utf8").split("connected as").length -
    1;
  const before = connections();
  const pid = Number(
    readFileSync(join(p.dir, ".server.lock"), "utf8").split("\n")[0],
  );
  process.kill(pid, "SIGKILL");
  await s.until(() => connections() > before, "the secondary to take over");

  const waiting = textOf(await s.tool("unreplied"));
  expect(waiting).toContain("for the rest");
  expect(waiting).not.toContain("for the kitchen only");
  const refused = await s.tool("reply", { chat_id: LID, text: "x" });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain('belongs to the session "kitchen"');
  // Stopped here: together with the dead primary it is too slow for the
  // hook that runs after each test.
  await s.close();
  secondary = undefined;
}, 30_000);

test("routing: a message id does not open another session's chat", async () => {
  const { primary: p, secondary: s } = await kitchenPair();
  await oneInEach(p, s);
  const sendsBefore = p.sends().length;
  const refusals = [
    // The message is the kitchen's, whatever chat_id is passed with it.
    await p.tool("download_attachment", { file_id: "K-1" }),
    await p.tool("react", {
      chat_id: OTHER_GROUP,
      message_id: "K-1",
      emoji: "👍",
    }),
    await p.tool("edit_message", {
      chat_id: OTHER_GROUP,
      message_id: "K-1",
      text: "x",
    }),
    // Quoting it would carry its text into the other chat.
    await p.tool("reply", {
      chat_id: OTHER_GROUP,
      text: "quoting",
      reply_to: "K-1",
    }),
    await p.tool("group_roster", { chat_id: GROUP }),
    await p.tool("mark_read", { chat_id: OTHER_GROUP, message_id: "K-1" }),
    // And the other way round.
    await s.tool("download_attachment", { file_id: "U-1" }),
    await s.tool("reply", { chat_id: GROUP, text: "quoting", reply_to: "U-1" }),
  ];
  for (const [i, refused] of refusals.entries()) {
    expect([i, refused.isError]).toEqual([i, true]);
    expect([i, textOf(refused)]).toEqual([
      i,
      expect.stringMatching(/belongs to the session|is not routed to this/),
    ]);
  }
  expect(p.sends()).toHaveLength(sendsBefore);
  // Its own message is still its own.
  expect(
    (
      await s.tool("react", {
        chat_id: GROUP,
        message_id: "K-1",
        emoji: "👍",
      })
    ).isError,
  ).toBeFalsy();
  expect(
    (
      await p.tool("reply", {
        chat_id: OTHER_GROUP,
        text: "ok",
        reply_to: "U-1",
      })
    ).isError,
  ).toBeFalsy();
});

test("routing: list_groups and status show a session its own groups only", async () => {
  const { primary: p, secondary: s } = await kitchenPair({
    FAKE_WA_GROUPS: `${GROUP},${OTHER_GROUP}`,
  });
  const mine = textOf(await s.tool("list_groups"));
  expect(mine).toContain(GROUP);
  expect(mine).not.toContain(OTHER_GROUP);
  const rest = textOf(await p.tool("list_groups"));
  expect(rest).toContain(OTHER_GROUP);
  expect(rest).not.toContain(GROUP);

  const kitchenStatus = textOf(await s.tool("status"));
  expect(kitchenStatus).toContain("Active groups: 1\n");
  expect(kitchenStatus).toContain(`  ${GROUP}: mention=`);
  expect(kitchenStatus).not.toContain(`  ${OTHER_GROUP}: mention=`);
  const restStatus = textOf(await p.tool("status"));
  expect(restStatus).toContain(`  ${OTHER_GROUP}: mention=`);
  expect(restStatus).not.toContain(`  ${GROUP}: mention=`);
});

test("routing: status shows a session the reply times of its own chats only", async () => {
  const { primary: p, secondary: s } = await kitchenPair({
    WHATSAPP_TIMING_LOG: "1",
  });
  await oneInEach(p, s);
  await s.tool("reply", { chat_id: GROUP, text: "on it" });
  await p.tool("reply", { chat_id: OTHER_GROUP, text: "ok" });
  const times = (text: string) =>
    text.slice(text.indexOf("Reply times, last 24 hours"));
  const mine = times(textOf(await s.tool("status")));
  expect(mine).toContain(`  ${GROUP}: 1 reply`);
  expect(mine).not.toContain(OTHER_GROUP);
  const rest = times(textOf(await p.tool("status")));
  expect(rest).toContain(`  ${OTHER_GROUP}: 1 reply`);
  expect(rest).not.toContain(GROUP);
});

// A session on the original plugin attaches without a name and does not
// filter for itself, so the primary must not send it another session's chat.
test("routing: a secondary that gives no name is sent the unrouted chats only", async () => {
  primary = await startFakeWaServer(access(), {
    files: routesFile({ [GROUP]: "kitchen" }),
  });
  const p = primary;
  const token = readFileSync(join(p.dir, ".ipc-token"), "utf8").trim();
  const socket = connect(ipcSocketPath(resolve(p.dir)));
  let received = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => (received += chunk));
  try {
    await new Promise((done, fail) => {
      socket.once("connect", done);
      socket.once("error", fail);
    });
    socket.write(JSON.stringify({ type: "hello", token }) + "\n");
    await p.until(() => received.includes('"hello"'), "the hello to be taken");
    p.upsert([
      textMessage({ id: "K-1", chat: GROUP, text: "for the kitchen" }),
      textMessage({ id: "U-1", chat: OTHER_GROUP, text: "for the rest" }),
    ]);
    await p.until(() => received.includes("U-1"), "the unrouted message");
    await pause(300);
    expect(received).not.toContain("K-1");
    expect(received).not.toContain("for the kitchen");
  } finally {
    socket.destroy();
  }
});

test('routing: "/new" in a routed chat reaches the session it belongs to', async () => {
  const { primary: p, secondary: s } = await kitchenPair({
    WHATSAPP_TIMING_LOG: "1",
  });
  const isNew = (params: any) =>
    String(params.content).startsWith("The user requested /new");
  p.upsert([textMessage({ id: "N-1", chat: GROUP, text: "/new" })]);
  await s.until(() => s.delivered().some(isNew), '"/new" at the kitchen');
  p.upsert([textMessage({ id: "N-2", chat: OTHER_GROUP, text: "/new" })]);
  await p.until(() => p.delivered().some(isNew), '"/new" at the primary');
  expect(
    s
      .delivered()
      .filter(isNew)
      .map((params) => params.meta.chat_id),
  ).toEqual([GROUP]);
  expect(
    p
      .delivered()
      .filter(isNew)
      .map((params) => params.meta.chat_id),
  ).toEqual([OTHER_GROUP]);

  // "/new" is not a message that waits for an answer: no time is recorded.
  await s.tool("reply", { chat_id: GROUP, text: "fresh start" });
  expect(() => readFileSync(join(p.dir, "timing.jsonl"), "utf8")).toThrow();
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
  // A second session with the same name, and one without a name: a task
  // must run once, in one session, and never in a session of another name.
  const twin = await startFakeWaServer(
    {},
    { secondaryOf: primary.dir, env: { WHATSAPP_SESSION: "kitchen" } },
  );
  const unnamed = await startFakeWaServer({}, { secondaryOf: primary.dir });
  extras = [twin, unnamed];
  const p = primary;
  const s = secondary;
  const tasks = (session: FakeWaServer) =>
    session
      .delivered()
      .filter((params) => String(params.content).startsWith("[CRON]"))
      .map((params) => params.meta.chat_id);
  const kitchen = () => [...tasks(s), ...tasks(twin)];
  const deadline = Date.now() + 28_000;
  while (
    Date.now() < deadline &&
    !(tasks(p).length > 0 && kitchen().length > 0)
  )
    await pause(100);
  await pause(300);

  // Each group's task ran once: the kitchen's in one of the two kitchens,
  // the other in the primary. The unnamed secondary ran none, as before.
  expect(kitchen()).toEqual([GROUP]);
  expect(tasks(p)).toEqual([OTHER_GROUP]);
  expect(tasks(unnamed)).toEqual([]);
}, 40_000);
