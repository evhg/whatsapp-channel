// Test rig: the real server.ts on its linked-device (Baileys) path, with the
// socket replaced by scripts/fake-wa-socket.ts. A test puts messages on the
// socket and reads back what the server did with them: the notifications it
// sent to Claude (stdout), the calls it made on the socket (typing, sends) and
// the lines it wrote to messages.jsonl. Nothing leaves the machine.
//
// scripts/cloud-server.test.ts is the same idea for the Cloud API path.

import { spawn } from "node:child_process";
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
import { dirname, join } from "node:path";

export const pause = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** The linked account, as server.ts normalizes scripts/fake-wa-socket.ts's
 *  FAKE_OWN_ID. */
export const OWN_JID = "15550000001@s.whatsapp.net";
export const GROUP = "120363000000000001@g.us";
export const OTHER_GROUP = "120363000000000002@g.us";
export const MEMBER = "15550002222@s.whatsapp.net";

/** How many secondaries the primary on this state dir has accepted so far. */
function secondariesConnected(diagLog: string): number {
  if (!existsSync(diagLog)) return 0;
  return (
    readFileSync(diagLog, "utf8").split("ipc: secondary connected").length - 1
  );
}

export type FakeWaServer = Awaited<ReturnType<typeof startFakeWaServer>>;

let nextMessage = 0;

/** A text message as Baileys hands it to server.ts. `fromMe` is the linked
 *  account's own message: typed on the phone, or an echo of a send. */
export function textMessage(over: {
  chat?: string;
  from?: string;
  fromMe?: boolean;
  id?: string;
  text: string;
  /** Seconds since the epoch; now by default. */
  ts?: number;
  /** The sender's self-chosen display name. */
  pushName?: string;
}) {
  const chat = over.chat ?? GROUP;
  const fromMe = over.fromMe ?? false;
  return {
    key: {
      remoteJid: chat,
      id: over.id ?? `FIXTURE-${++nextMessage}`,
      fromMe,
      ...(chat.endsWith("@g.us")
        ? { participant: fromMe ? OWN_JID : (over.from ?? MEMBER) }
        : {}),
    },
    message: { conversation: over.text },
    messageTimestamp: over.ts ?? Math.floor(Date.now() / 1000),
    pushName: over.pushName ?? (fromMe ? "Fixture Owner" : "Fixture Member"),
  };
}

/** Spawns the real MCP server against a temp state dir and the fake socket.
 *  Resolves once `initialize` answered and the fake socket is "connected".
 *
 *  With `secondaryOf` (the `dir` of a server already started here) it spawns
 *  a second session on that same state dir instead: it finds the lock held,
 *  becomes a secondary and gets the primary's notifications relayed. Resolves
 *  once the primary has it connected. `access` is ignored for a secondary. */
export async function startFakeWaServer(
  access: Record<string, unknown>,
  options: {
    env?: Record<string, string>;
    secondaryOf?: string;
    /** Files to put in the state dir before the server starts, by their
     *  path inside it (a primary only). */
    files?: Record<string, string>;
  } = {},
) {
  const secondary = options.secondaryOf !== undefined;
  const dir =
    options.secondaryOf ?? mkdtempSync(join(tmpdir(), "wa-fake-server-"));
  const eventsDir = join(dir, "fake-wa-events");
  const callsLog = join(dir, "fake-wa-calls.jsonl");
  mkdirSync(eventsDir, { recursive: true });
  if (!secondary) {
    writeFileSync(join(dir, "access.json"), JSON.stringify(access));
    for (const [path, content] of Object.entries(options.files ?? {})) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  }
  const diagLog = join(dir, "diag.log");
  const secondariesBefore = secondary ? secondariesConnected(diagLog) : 0;

  // No WHATSAPP_* setting from the shell that runs the tests may reach the
  // server: each test names every setting it relies on.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("WHATSAPP_")),
  );
  const child = spawn(
    "bun",
    [
      "--preload",
      join(import.meta.dir, "fake-wa-preload.ts"),
      join(import.meta.dir, "..", "server.ts"),
    ],
    {
      env: {
        ...inherited,
        WHATSAPP_STATE_DIR: dir,
        WHATSAPP_QUIET: "1",
        FAKE_WA_DIR: dir,
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  let partial = "";
  const replies = new Map<number, any>();
  const notifications: any[] = [];
  child.stdout.on("data", (data) => {
    partial += data.toString();
    const lines = partial.split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      const value = JSON.parse(line);
      if (typeof value.id === "number") replies.set(value.id, value);
      else notifications.push(value);
    }
  });

  async function until(
    check: () => boolean,
    what = "condition",
  ): Promise<void> {
    const deadline = Date.now() + 15000;
    while (!check() && Date.now() < deadline) await pause(20);
    if (!check())
      throw new Error(`timed out waiting for ${what}\nstderr:\n${stderr}`);
  }

  let nextCall = 10;
  const send = (value: unknown) =>
    child.stdin.write(JSON.stringify(value) + "\n");
  async function tool(name: string, args: unknown = {}): Promise<any> {
    const id = ++nextCall;
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    await until(() => replies.has(id), `the ${name} tool to answer`);
    return replies.get(id).result;
  }
  const text = (result: any): string =>
    result.content.map((item: any) => item.text ?? "").join("\n");

  let nextEvent = 0;
  /** Emits `event` on the fake socket, as Baileys would. */
  function emit(event: string, payload: unknown): void {
    const name = String(++nextEvent).padStart(6, "0");
    const tmp = join(eventsDir, `${name}.tmp`);
    writeFileSync(tmp, JSON.stringify({ event, payload }));
    renameSync(tmp, join(eventsDir, `${name}.json`));
  }
  /** One messages.upsert batch. server.ts handles a batch one message at a
   *  time, in order, finishing each before it starts the next. */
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
  /** Every call server.ts made on the socket, oldest first. */
  const calls = (): any[] => jsonLines(callsLog);
  /** The "typing…" / "recording…" / cleared states sent to one chat. */
  const presence = (chat: string): string[] =>
    calls()
      .filter((c) => c.call === "sendPresenceUpdate" && c.jid === chat)
      .map((c) => c.state);
  const sends = (): any[] => calls().filter((c) => c.call === "sendMessage");
  const loggedLines = (): any[] => jsonLines(join(dir, "messages.jsonl"));
  /** The messages handed to Claude, oldest first. */
  const delivered = (): any[] =>
    notifications
      .filter((n) => n.method === "notifications/claude/channel")
      .map((n) => n.params);
  const deliveredIds = (): string[] =>
    delivered().map((params) => params.meta?.message_id);

  /** Puts `messages` on the socket followed by one more message from a group
   *  member, in the same batch, and waits until that last one reached Claude.
   *  The batch is handled in order, so by then the server has finished with
   *  every message before it: what it delivered, logged and sent for them is
   *  complete, and "nothing happened" can be asserted without a sleep.
   *  Returns the id of the trailing message. The default marker is a plain
   *  text from MEMBER in GROUP; pass one that the access file under test
   *  delivers when that one would be dropped (a mention-gated GROUP, say). */
  async function settle(
    messages: unknown[],
    type: "notify" | "append" = "notify",
    marker = textMessage({ text: "fixture marker" }),
  ): Promise<string> {
    upsert([...messages, marker], type);
    await until(
      () => deliveredIds().includes(marker.key.id),
      "the batch to be handled",
    );
    return marker.key.id;
  }

  async function close(): Promise<void> {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        pause(3000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    // The state dir belongs to the primary; it removes it.
    if (!secondary) rmSync(dir, { recursive: true, force: true });
  }

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "fake-wa-fixture", version: "1" },
      },
    });
    await until(
      () =>
        replies.has(1) &&
        (secondary
          ? secondariesConnected(diagLog) > secondariesBefore
          : stderr.includes("connected as")),
      secondary
        ? "the primary to accept this session as a secondary"
        : "the server to connect to the fake socket",
    );
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (err) {
    await close();
    throw err;
  }

  return {
    dir,
    replies,
    notifications,
    stderr: () => stderr,
    send,
    tool,
    text,
    emit,
    upsert,
    settle,
    until,
    calls,
    presence,
    sends,
    loggedLines,
    delivered,
    deliveredIds,
    close,
  };
}
