// Acceptance tests for per-chat session routing (WHATSAPP_SESSION +
// routes.json) on the real server.ts linked-device path (against
// scripts/fake-wa-socket.ts). Written from the specification alone,
// independently of the implementation.

import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GROUP,
  MEMBER,
  OTHER_GROUP,
  startFakeWaServer,
  textMessage,
  type FakeWaServer,
} from "./fake-wa-test-helpers";

const twoGroupsAccess = (over: Record<string, unknown> = {}) => ({
  dmPolicy: "allowlist",
  allowFrom: [],
  groups: {
    [GROUP]: { requireMention: false, allowFrom: [] },
    [OTHER_GROUP]: { requireMention: false, allowFrom: [] },
  },
  pending: {},
  ...over,
});

function writeRoutes(dir: string, routes: Record<string, string>): void {
  writeFileSync(join(dir, "routes.json"), JSON.stringify({ routes }));
}

function timingLines(dir: string): Record<string, any>[] {
  const path = join(dir, "timing.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Starts a primary server whose state dir already contains `preFiles` (such as
 *  a broken routes.json) before server.ts launches. Uses startFakeWaServer
 *  under the hood without modifying scripts/fake-wa-test-helpers.ts. */
async function startPrimaryWithFiles(
  access: Record<string, unknown>,
  preFiles: Record<string, string>,
  options: { env?: Record<string, string> } = {},
): Promise<FakeWaServer> {
  const dir = mkdtempSync(join(tmpdir(), "wa-fake-pre-"));
  const eventsDir = join(dir, "fake-wa-events");
  const callsLog = join(dir, "fake-wa-calls.jsonl");
  mkdirSync(eventsDir, { recursive: true });
  writeFileSync(join(dir, "access.json"), JSON.stringify(access));
  for (const [name, content] of Object.entries(preFiles)) {
    writeFileSync(join(dir, name), content);
  }

  let base: FakeWaServer;
  try {
    base = await startFakeWaServer(
      {},
      {
        env: {
          ...options.env,
          WHATSAPP_STATE_DIR: dir,
          FAKE_WA_DIR: dir,
        },
      },
    );
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  let nextEvent = 0;
  function emit(event: string, payload: unknown): void {
    const name = String(++nextEvent).padStart(6, "0");
    const tmp = join(eventsDir, `${name}.tmp`);
    writeFileSync(tmp, JSON.stringify({ event, payload }));
    renameSync(tmp, join(eventsDir, `${name}.json`));
  }
  function upsert(
    messages: unknown[],
    type: "notify" | "append" = "notify",
  ): void {
    emit("messages.upsert", { messages, type });
  }
  const jsonLines = (path: string): any[] =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const calls = (): any[] => jsonLines(callsLog);
  const presence = (chat: string): string[] =>
    calls()
      .filter((c) => c.call === "sendPresenceUpdate" && c.jid === chat)
      .map((c) => c.state);
  const sends = (): any[] => calls().filter((c) => c.call === "sendMessage");
  const loggedLines = (): any[] => jsonLines(join(dir, "messages.jsonl"));

  async function settle(
    messages: unknown[],
    type: "notify" | "append" = "notify",
    marker = textMessage({ text: "fixture marker" }),
  ): Promise<string> {
    upsert([...messages, marker], type);
    await base.until(
      () => base.deliveredIds().includes(marker.key.id),
      "the batch to be handled",
    );
    return marker.key.id;
  }

  async function close(): Promise<void> {
    await base.close();
    rmSync(dir, { recursive: true, force: true });
  }

  return {
    ...base,
    dir,
    emit,
    upsert,
    settle,
    calls,
    presence,
    sends,
    loggedLines,
    close,
  };
}

let primary: FakeWaServer | undefined;
const secondaries: FakeWaServer[] = [];

async function addSecondary(
  env: Record<string, string> = {},
): Promise<FakeWaServer> {
  if (!primary) throw new Error("primary must be started first");
  const s = await startFakeWaServer({}, { secondaryOf: primary.dir, env });
  secondaries.push(s);
  return s;
}

afterEach(async () => {
  // Always close secondaries before primary.
  while (secondaries.length > 0) {
    await secondaries.pop()!.close();
  }
  await primary?.close();
  primary = undefined;
});

// ─── (1) Unchanged baseline ────────────────────────────────────────────

test("(1) no routes.json and no named sessions preserves broadcast delivery, shared waiting list, and acting from either session", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  const secondary = await addSecondary();

  primary.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "hello group one" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "hello group two" }),
  ]);
  await primary.until(
    () =>
      primary!.deliveredIds().includes("O-1") &&
      secondary.deliveredIds().includes("O-1"),
  );

  expect(primary.deliveredIds()).toEqual(["G-1", "O-1"]);
  expect(secondary.deliveredIds()).toEqual(["G-1", "O-1"]);

  // Both sessions see both waiting messages and neither shows a Session line.
  for (const session of [primary, secondary]) {
    const unrepliedText = session.text(await session.tool("unreplied"));
    expect(unrepliedText).toContain("message_id=G-1");
    expect(unrepliedText).toContain("message_id=O-1");

    const statusText = session.text(await session.tool("status"));
    expect(statusText).toContain("[2 unreplied WhatsApp message(s) waiting");
    expect(statusText).not.toContain("Session:");
    expect(statusText).not.toContain("routes.json");
  }

  // Both sessions can reply and react.
  const r1 = await primary.tool("reply", {
    chat_id: GROUP,
    text: "from primary",
  });
  const r2 = await primary.tool("react", {
    chat_id: GROUP,
    message_id: "G-1",
    emoji: "👍",
  });
  const r3 = await secondary.tool("reply", {
    chat_id: OTHER_GROUP,
    text: "from secondary",
  });
  const r4 = await secondary.tool("react", {
    chat_id: OTHER_GROUP,
    message_id: "O-1",
    emoji: "✅",
  });
  expect(r1.isError).not.toBe(true);
  expect(r2.isError).not.toBe(true);
  expect(r3.isError).not.toBe(true);
  expect(r4.isError).not.toBe(true);
  expect(primary.sends()).toHaveLength(4);
});

// ─── (2) Named secondary + unnamed primary ─────────────────────────────

test("(2) group routed to named secondary goes only to secondary; unrouted group goes only to unnamed primary", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const secondary = await addSecondary({ WHATSAPP_SESSION: "worker" });

  expect(secondary.text(await secondary.tool("status"))).toContain(
    "Session: worker",
  );
  expect(primary.text(await primary.tool("status"))).not.toContain(
    "Session: worker",
  );

  primary.upsert([
    textMessage({ id: "M-ROUTED", chat: GROUP, text: "for worker" }),
    textMessage({ id: "M-UNROUTED", chat: OTHER_GROUP, text: "for unnamed" }),
  ]);
  await primary.until(
    () =>
      secondary.deliveredIds().includes("M-ROUTED") &&
      primary!.deliveredIds().includes("M-UNROUTED"),
  );
  // Flush both IPC/stdio channels so any stray delivery would have arrived.
  await primary.tool("status");
  await secondary.tool("status");

  expect(secondary.deliveredIds()).toEqual(["M-ROUTED"]);
  expect(primary.deliveredIds()).toEqual(["M-UNROUTED"]);
});

// ─── (3) Named primary + unnamed secondary ─────────────────────────────

test("(3) group routed to named primary goes only to primary; unrouted group goes only to unnamed secondary", async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_SESSION: "lead" },
  });
  writeRoutes(primary.dir, { [GROUP]: "lead" });
  const secondary = await addSecondary();

  expect(primary.text(await primary.tool("status"))).toContain("Session: lead");
  expect(secondary.text(await secondary.tool("status"))).not.toContain(
    "Session: lead",
  );

  primary.upsert([
    textMessage({ id: "M-ROUTED", chat: GROUP, text: "for lead" }),
    textMessage({ id: "M-UNROUTED", chat: OTHER_GROUP, text: "for unnamed" }),
  ]);
  await primary.until(
    () =>
      primary!.deliveredIds().includes("M-ROUTED") &&
      secondary.deliveredIds().includes("M-UNROUTED"),
  );
  await primary.tool("status");
  await secondary.tool("status");

  expect(primary.deliveredIds()).toEqual(["M-ROUTED"]);
  expect(secondary.deliveredIds()).toEqual(["M-UNROUTED"]);
});

// ─── (4) Two named sessions with one group each ────────────────────────

test("(4) two named sessions each hear only their routed group, and neither hears an unrouted DM", async () => {
  primary = await startFakeWaServer(twoGroupsAccess({ allowFrom: [MEMBER] }), {
    env: { WHATSAPP_SESSION: "alpha-1" },
  });
  writeRoutes(primary.dir, {
    [GROUP]: "alpha-1",
    [OTHER_GROUP]: "beta_2",
  });
  const beta = await addSecondary({ WHATSAPP_SESSION: "beta_2" });

  expect(primary.text(await primary.tool("status"))).toContain(
    "Session: alpha-1",
  );
  expect(beta.text(await beta.tool("status"))).toContain("Session: beta_2");

  primary.upsert([
    textMessage({ id: "DM-UNROUTED", chat: MEMBER, text: "unrouted dm" }),
    textMessage({ id: "M-A", chat: GROUP, text: "for alpha" }),
    textMessage({ id: "M-B", chat: OTHER_GROUP, text: "for beta" }),
  ]);
  await primary.until(
    () =>
      primary!.deliveredIds().includes("M-A") &&
      beta.deliveredIds().includes("M-B"),
  );
  await primary.tool("status");
  await beta.tool("status");

  expect(primary.deliveredIds()).toEqual(["M-A"]);
  expect(beta.deliveredIds()).toEqual(["M-B"]);
});

// ─── (5) Route to a name no attached session has ───────────────────────

test("(5) chat routed to an unattached session name notifies nobody, stays unreplied in messages.jsonl, and appears when that session attaches later", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  writeRoutes(primary.dir, { [GROUP]: "ghost" });
  const other = await addSecondary({ WHATSAPP_SESSION: "other" });

  primary.upsert([
    textMessage({ id: "GHOST-1", chat: GROUP, text: "waiting for ghost" }),
    textMessage({ id: "OTHER-1", chat: OTHER_GROUP, text: "unrouted barrier" }),
  ]);
  await primary.until(() => primary!.deliveredIds().includes("OTHER-1"));
  await other.tool("status");

  expect(primary.deliveredIds()).toEqual(["OTHER-1"]);
  expect(other.deliveredIds()).toEqual([]);

  const logged = primary.loggedLines().find((line) => line.id === "GHOST-1");
  expect(logged).toBeDefined();
  expect(logged.chat_id).toBe(GROUP);
  expect(logged.replied).toBe(false);

  expect(primary.text(await primary.tool("unreplied"))).not.toContain(
    "GHOST-1",
  );
  expect(other.text(await other.tool("unreplied"))).not.toContain("GHOST-1");

  // Close `other` so we stay at two attached sessions, then attach `ghost`.
  await secondaries.pop()!.close();
  const ghost = await addSecondary({ WHATSAPP_SESSION: "ghost" });

  const ghostUnreplied = ghost.text(await ghost.tool("unreplied"));
  expect(ghostUnreplied).toContain("message_id=GHOST-1");
  expect(ghostUnreplied).toContain("waiting for ghost");
  expect(ghostUnreplied).not.toContain("OTHER-1");
});

// ─── (6) Waiting-list rule from both sides ─────────────────────────────

test("(6) unreplied and the appended waiting-count note only include chats the caller may hear", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const worker = await addSecondary({ WHATSAPP_SESSION: "worker" });

  primary.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "worker msg 1" }),
    textMessage({ id: "G-2", chat: GROUP, text: "worker msg 2" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "unnamed msg 1" }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("G-2") &&
      primary!.deliveredIds().includes("O-1"),
  );

  // Unnamed primary sees only OTHER_GROUP (1 waiting).
  const primaryUnreplied = primary.text(await primary.tool("unreplied"));
  expect(primaryUnreplied).toContain("message_id=O-1");
  expect(primaryUnreplied).not.toContain("G-1");
  expect(primaryUnreplied).not.toContain("G-2");
  expect(primary.text(await primary.tool("status"))).toContain(
    "[1 unreplied WhatsApp message(s) waiting",
  );

  // Named worker sees only GROUP (2 waiting).
  const workerUnreplied = worker.text(await worker.tool("unreplied"));
  expect(workerUnreplied).toContain("message_id=G-1");
  expect(workerUnreplied).toContain("message_id=G-2");
  expect(workerUnreplied).not.toContain("O-1");
  expect(worker.text(await worker.tool("status"))).toContain(
    "[2 unreplied WhatsApp message(s) waiting",
  );

  // Explicitly passing the excluded chat_id to unreplied never leaks its messages.
  expect(
    primary.text(await primary.tool("unreplied", { chat_id: GROUP })),
  ).not.toContain("G-1");
  expect(
    worker.text(await worker.tool("unreplied", { chat_id: OTHER_GROUP })),
  ).not.toContain("O-1");

  // Replying in OTHER_GROUP clears primary's waiting count while worker keeps 2.
  await primary.tool("reply", { chat_id: OTHER_GROUP, text: "answered" });
  expect(primary.text(await primary.tool("status"))).not.toContain(
    "unreplied WhatsApp message(s) waiting",
  );
  expect(worker.text(await worker.tool("status"))).toContain(
    "[2 unreplied WhatsApp message(s) waiting",
  );
});

// ─── (7) Act rule: reply, react, and other chat_id tools ───────────────

test("(7) reply and react are refused from the wrong session and accepted from the right session in both directions", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const worker = await addSecondary({ WHATSAPP_SESSION: "worker" });

  primary.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "in routed group" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "in unrouted group" }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("G-1") &&
      primary!.deliveredIds().includes("O-1"),
  );

  // Unnamed primary refused in routed GROUP.
  const badPrimaryReply = await primary.tool("reply", {
    chat_id: GROUP,
    text: "unauthorized from primary",
  });
  expect(badPrimaryReply.isError).toBe(true);
  expect(primary.text(badPrimaryReply).toLowerCase()).toContain("session");

  const badPrimaryReact = await primary.tool("react", {
    chat_id: GROUP,
    message_id: "G-1",
    emoji: "👍",
  });
  expect(badPrimaryReact.isError).toBe(true);
  expect(primary.text(badPrimaryReact).toLowerCase()).toContain("session");

  // Named secondary refused in unrouted OTHER_GROUP.
  const badWorkerReply = await worker.tool("reply", {
    chat_id: OTHER_GROUP,
    text: "unauthorized from worker",
  });
  expect(badWorkerReply.isError).toBe(true);
  expect(worker.text(badWorkerReply).toLowerCase()).toContain("session");

  const badWorkerReact = await worker.tool("react", {
    chat_id: OTHER_GROUP,
    message_id: "O-1",
    emoji: "👍",
  });
  expect(badWorkerReact.isError).toBe(true);
  expect(worker.text(badWorkerReact).toLowerCase()).toContain("session");

  // Nothing was sent on the socket for any refused call.
  expect(primary.sends()).toEqual([]);

  // Accepted from the right session in both directions.
  const okWorkerReply = await worker.tool("reply", {
    chat_id: GROUP,
    text: "from worker",
  });
  const okWorkerReact = await worker.tool("react", {
    chat_id: GROUP,
    message_id: "G-1",
    emoji: "✅",
  });
  const okPrimaryReply = await primary.tool("reply", {
    chat_id: OTHER_GROUP,
    text: "from primary",
  });
  const okPrimaryReact = await primary.tool("react", {
    chat_id: OTHER_GROUP,
    message_id: "O-1",
    emoji: "✅",
  });
  expect(okWorkerReply.isError).not.toBe(true);
  expect(okWorkerReact.isError).not.toBe(true);
  expect(okPrimaryReply.isError).not.toBe(true);
  expect(okPrimaryReact.isError).not.toBe(true);

  expect(primary.sends()).toHaveLength(4);
  expect(
    primary
      .sends()
      .filter((c) => typeof c.content?.text === "string")
      .map((c) => c.content.text),
  ).toEqual(["from worker", "from primary"]);
});

test("(7) other chat_id tools (set_presence, send_poll, mark_read) are also refused from the wrong session", async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_AUTO_TYPING: "0" },
  });
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const worker = await addSecondary({
    WHATSAPP_SESSION: "worker",
    WHATSAPP_AUTO_TYPING: "0",
  });

  primary.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "for worker" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "for unnamed" }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("G-1") &&
      primary!.deliveredIds().includes("O-1"),
  );

  // Unnamed primary refused on GROUP.
  for (const res of [
    await primary.tool("set_presence", { chat_id: GROUP, state: "composing" }),
    await primary.tool("send_poll", {
      chat_id: GROUP,
      question: "Allowed?",
      options: ["Yes", "No"],
    }),
    await primary.tool("mark_read", { chat_id: GROUP, message_id: "G-1" }),
  ]) {
    expect(res.isError).toBe(true);
    expect(primary.text(res).toLowerCase()).toContain("session");
  }

  // Named worker refused on OTHER_GROUP.
  for (const res of [
    await worker.tool("set_presence", {
      chat_id: OTHER_GROUP,
      state: "composing",
    }),
    await worker.tool("send_poll", {
      chat_id: OTHER_GROUP,
      question: "Allowed?",
      options: ["Yes", "No"],
    }),
    await worker.tool("mark_read", { chat_id: OTHER_GROUP, message_id: "O-1" }),
  ]) {
    expect(res.isError).toBe(true);
    expect(worker.text(res).toLowerCase()).toContain("session");
  }

  expect(primary.sends()).toEqual([]);
  expect(primary.presence(GROUP)).toEqual([]);
  expect(primary.presence(OTHER_GROUP)).toEqual([]);
});

// ─── (8) Owner-typed messages with WHATSAPP_OWNER_MESSAGES=1 ───────────

test("(8) owner-typed messages under WHATSAPP_OWNER_MESSAGES=1 are routed by the same rule", async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_OWNER_MESSAGES: "1" },
  });
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const worker = await addSecondary({
    WHATSAPP_SESSION: "worker",
    WHATSAPP_OWNER_MESSAGES: "1",
  });

  primary.upsert([
    textMessage({
      id: "OWN-ROUTED",
      chat: GROUP,
      fromMe: true,
      text: "owner in routed group",
    }),
    textMessage({
      id: "OWN-UNROUTED",
      chat: OTHER_GROUP,
      fromMe: true,
      text: "owner in unrouted group",
    }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("OWN-ROUTED") &&
      primary!.deliveredIds().includes("OWN-UNROUTED"),
  );
  await primary.tool("status");
  await worker.tool("status");

  expect(worker.deliveredIds()).toEqual(["OWN-ROUTED"]);
  expect(worker.delivered()[0].meta.from_owner).toBe("true");
  expect(primary.deliveredIds()).toEqual(["OWN-UNROUTED"]);
  expect(primary.delivered()[0].meta.from_owner).toBe("true");
});

// ─── (9) Wildcard "*" route ────────────────────────────────────────────

test('(9) "*" routes every unlisted chat to the named fallback while explicit routes still win', async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_SESSION: "alpha" },
  });
  writeRoutes(primary.dir, {
    [GROUP]: "alpha",
    "*": "catchall",
  });
  const catchall = await addSecondary({ WHATSAPP_SESSION: "catchall" });

  primary.upsert([
    textMessage({ id: "M-G", chat: GROUP, text: "explicit route" }),
    textMessage({ id: "M-O", chat: OTHER_GROUP, text: "wildcard route" }),
  ]);
  await primary.until(
    () =>
      primary!.deliveredIds().includes("M-G") &&
      catchall.deliveredIds().includes("M-O"),
  );
  await primary.tool("status");
  await catchall.tool("status");

  expect(primary.deliveredIds()).toEqual(["M-G"]);
  expect(catchall.deliveredIds()).toEqual(["M-O"]);

  // Acting follows the same split.
  expect(
    (await primary.tool("reply", { chat_id: OTHER_GROUP, text: "no" })).isError,
  ).toBe(true);
  expect(
    (await catchall.tool("reply", { chat_id: GROUP, text: "no" })).isError,
  ).toBe(true);
  expect(primary.sends()).toEqual([]);

  expect(
    (await primary.tool("reply", { chat_id: GROUP, text: "yes alpha" }))
      .isError,
  ).not.toBe(true);
  expect(
    (await catchall.tool("reply", { chat_id: OTHER_GROUP, text: "yes all" }))
      .isError,
  ).not.toBe(true);
  expect(primary.sends()).toHaveLength(2);
});

test('(9) "*" leaves no unrouted chats for an unnamed session', async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  writeRoutes(primary.dir, { "*": "catchall" });
  const catchall = await addSecondary({ WHATSAPP_SESSION: "catchall" });

  primary.upsert([
    textMessage({ id: "M-G", chat: GROUP, text: "first" }),
    textMessage({ id: "M-O", chat: OTHER_GROUP, text: "second" }),
  ]);
  await primary.until(() => catchall.deliveredIds().includes("M-O"));
  await primary.tool("status");

  expect(catchall.deliveredIds()).toEqual(["M-G", "M-O"]);
  expect(primary.deliveredIds()).toEqual([]);

  const refused = await primary.tool("reply", {
    chat_id: GROUP,
    text: "unnamed blocked by wildcard",
  });
  expect(refused.isError).toBe(true);
  expect(primary.text(refused).toLowerCase()).toContain("session");
  expect(primary.sends()).toEqual([]);

  const accepted = await catchall.tool("reply", {
    chat_id: GROUP,
    text: "catchall reply",
  });
  expect(accepted.isError).not.toBe(true);
  expect(primary.sends()).toHaveLength(1);
});

// ─── (10) Broken routes.json at server start ───────────────────────────

test("(10) invalid JSON in routes.json at start blocks all sessions from hearing or acting until fixed, and status mentions routes.json", async () => {
  primary = await startPrimaryWithFiles(twoGroupsAccess(), {
    "routes.json": "{ not valid json",
  });
  const worker = await addSecondary({ WHATSAPP_SESSION: "worker" });

  expect(primary.text(await primary.tool("status"))).toContain("routes.json");
  expect(worker.text(await worker.tool("status"))).toContain("routes.json");

  primary.upsert([
    textMessage({ id: "BROKEN-1", chat: GROUP, text: "while broken" }),
  ]);
  const diagPath = join(primary.dir, "diag.log");
  await primary.until(
    () =>
      existsSync(diagPath) &&
      readFileSync(diagPath, "utf8").includes("inbound upsert type=notify"),
    "the inbound batch to reach the server",
  );
  await primary.tool("status");
  await worker.tool("status");

  expect(primary.deliveredIds()).toEqual([]);
  expect(worker.deliveredIds()).toEqual([]);

  const badPrimary = await primary.tool("reply", {
    chat_id: GROUP,
    text: "should fail",
  });
  const badWorker = await worker.tool("reply", {
    chat_id: GROUP,
    text: "should fail",
  });
  expect(badPrimary.isError).toBe(true);
  expect(badWorker.isError).toBe(true);
  expect(primary.sends()).toEqual([]);

  // Fixing routes.json restores hearing and acting without restarting.
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  primary.upsert([
    textMessage({ id: "FIXED-1", chat: GROUP, text: "after fix" }),
  ]);
  await primary.until(() => worker.deliveredIds().includes("FIXED-1"));
  await primary.tool("status");

  expect(worker.deliveredIds()).toEqual(["FIXED-1"]);
  expect(primary.deliveredIds()).toEqual([]);

  const recovered = await worker.tool("reply", {
    chat_id: GROUP,
    text: "back in business",
  });
  expect(recovered.isError).not.toBe(true);
  expect(primary.sends()).toHaveLength(1);
});

test("(10) valid JSON with wrong shape in routes.json at start blocks all sessions and status mentions routes.json", async () => {
  primary = await startPrimaryWithFiles(twoGroupsAccess(), {
    "routes.json": JSON.stringify({ wrong_key: { [GROUP]: "worker" } }),
  });
  const worker = await addSecondary({ WHATSAPP_SESSION: "worker" });

  expect(primary.text(await primary.tool("status"))).toContain("routes.json");
  expect(worker.text(await worker.tool("status"))).toContain("routes.json");

  primary.upsert([
    textMessage({ id: "BADSHAPE-1", chat: GROUP, text: "wrong shape" }),
  ]);
  const diagPath = join(primary.dir, "diag.log");
  await primary.until(
    () =>
      existsSync(diagPath) &&
      readFileSync(diagPath, "utf8").includes("inbound upsert type=notify"),
    "the inbound batch to reach the server",
  );
  await primary.tool("status");
  await worker.tool("status");

  expect(primary.deliveredIds()).toEqual([]);
  expect(worker.deliveredIds()).toEqual([]);
  expect(
    (await primary.tool("reply", { chat_id: GROUP, text: "blocked" })).isError,
  ).toBe(true);
  expect(
    (await worker.tool("reply", { chat_id: GROUP, text: "blocked" })).isError,
  ).toBe(true);
  expect(primary.sends()).toEqual([]);
});

// ─── (11) Route written and changed after start ────────────────────────

test("(11) writing and updating routes.json while servers run takes effect for the next message without restart", async () => {
  primary = await startFakeWaServer(twoGroupsAccess());
  const worker = await addSecondary({ WHATSAPP_SESSION: "worker" });

  // Initially no routes.json: GROUP is unrouted -> unnamed primary only.
  primary.upsert([
    textMessage({ id: "BEFORE-1", chat: GROUP, text: "before route" }),
  ]);
  await primary.until(() => primary!.deliveredIds().includes("BEFORE-1"));
  await worker.tool("status");
  expect(primary.deliveredIds()).toEqual(["BEFORE-1"]);
  expect(worker.deliveredIds()).toEqual([]);

  // Write routes.json routing GROUP to worker without restarting.
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  primary.upsert([
    textMessage({ id: "AFTER-1", chat: GROUP, text: "now routed to worker" }),
    textMessage({ id: "MARKER-O", chat: OTHER_GROUP, text: "still unrouted" }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("AFTER-1") &&
      primary!.deliveredIds().includes("MARKER-O"),
  );
  await primary.tool("status");
  await worker.tool("status");

  expect(worker.deliveredIds()).toEqual(["AFTER-1"]);
  expect(primary.deliveredIds()).toEqual(["BEFORE-1", "MARKER-O"]);

  // Acting reflects the new route immediately too.
  expect(
    (await primary.tool("reply", { chat_id: GROUP, text: "primary blocked" }))
      .isError,
  ).toBe(true);
  expect(
    (await worker.tool("reply", { chat_id: GROUP, text: "worker allowed" }))
      .isError,
  ).not.toBe(true);
  expect(primary.sends()).toHaveLength(1);

  // Change routes.json back to empty routes without restarting.
  writeRoutes(primary.dir, {});
  primary.upsert([
    textMessage({ id: "AFTER-2", chat: GROUP, text: "unrouted again" }),
  ]);
  await primary.until(() => primary!.deliveredIds().includes("AFTER-2"));
  await worker.tool("status");

  expect(primary.deliveredIds()).toEqual(["BEFORE-1", "MARKER-O", "AFTER-2"]);
  expect(worker.deliveredIds()).toEqual(["AFTER-1"]);
});

// ─── (12) Combined Feature A + Feature B: timing.jsonl session field ───

test("(12) timing.jsonl includes session when a named secondary replies and omits it when an unnamed primary replies", async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_TIMING_LOG: "1" },
  });
  writeRoutes(primary.dir, { [GROUP]: "worker" });
  const worker = await addSecondary({
    WHATSAPP_SESSION: "worker",
    WHATSAPP_TIMING_LOG: "1",
  });

  primary.upsert([
    textMessage({ id: "G-1", chat: GROUP, text: "for worker" }),
    textMessage({ id: "O-1", chat: OTHER_GROUP, text: "for unnamed" }),
  ]);
  await primary.until(
    () =>
      worker.deliveredIds().includes("G-1") &&
      primary!.deliveredIds().includes("O-1"),
  );

  await worker.tool("reply", { chat_id: GROUP, text: "worker reply" });
  await primary.tool("reply", { chat_id: OTHER_GROUP, text: "primary reply" });

  const lines = timingLines(primary.dir);
  expect(lines).toHaveLength(2);

  const workerLine = lines.find((l) => l.chat_id === GROUP);
  const primaryLine = lines.find((l) => l.chat_id === OTHER_GROUP);
  expect(workerLine).toBeDefined();
  expect(primaryLine).toBeDefined();

  expect(workerLine!.message_id).toBe("G-1");
  expect(workerLine!.session).toBe("worker");
  expect(primaryLine!.message_id).toBe("O-1");
  expect(Object.hasOwn(primaryLine!, "session")).toBe(false);
});

test("(12) timing.jsonl includes session when a named primary replies", async () => {
  primary = await startFakeWaServer(twoGroupsAccess(), {
    env: { WHATSAPP_SESSION: "lead", WHATSAPP_TIMING_LOG: "1" },
  });
  writeRoutes(primary.dir, { [GROUP]: "lead" });

  primary.upsert([textMessage({ id: "G-1", chat: GROUP, text: "for lead" })]);
  await primary.until(() => primary!.deliveredIds().includes("G-1"));

  await primary.tool("reply", { chat_id: GROUP, text: "lead reply" });

  const lines = timingLines(primary.dir);
  expect(lines).toHaveLength(1);
  expect(lines[0].chat_id).toBe(GROUP);
  expect(lines[0].message_id).toBe("G-1");
  expect(lines[0].session).toBe("lead");
});
