// New in the evhg/whatsapp-channel fork (not in Rich627/whatsapp-claude-plugin).
//
// Routing each chat to one session. Several Claude Code sessions can attach
// to one WhatsApp connection (USAGE.md, "Session conflicts"), and without
// this every one of them hears every message and may answer it.
//
//   - A session gets a name from WHATSAPP_SESSION in its own environment.
//   - <state dir>/routes.json says which session each chat belongs to:
//       { "routes": { "<chat_id>": "<name>", "*": "<name for the rest>" } }
//
// ONE RULE decides everything: a session may hear a chat and act in it if
// and only if the chat's route is the session's name. A chat that is not
// listed (and no "*") has the empty route, and a session without a name has
// the empty name, so unnamed sessions get exactly the unrouted chats. With
// no file and no names every chat is unrouted and every session unnamed:
// the original behaviour.
//
// "Hear": channel notifications, and the waiting lists (unreplied, catch_up,
// wait_for_messages, the "[N unreplied…]" note). "Act": every tool that
// takes a chat_id. The server's own sends (permission prompts, automatic
// reactions) are not a session's and are not restricted.
//
// This is a way to keep sessions out of each other's chats, not a wall
// between them: every session on the machine runs as the same user and can
// read the same files.

import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, readFileSync, statSync } from "node:fs";

/** WHATSAPP_SESSION as the process was started with it, read when this
 *  module loads: before server.ts copies ~/.whatsapp-channel/.env into
 *  process.env. That file is shared by every session on the machine, so a
 *  name in it would name them all alike; it is ignored (sessionEnvNote). */
export const SESSION_FROM_ENVIRONMENT: string | undefined =
  process.env.WHATSAPP_SESSION;

const NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** What a name that cannot be used turns into. It is not a valid name, so it
 *  equals no route: such a session hears nothing and may act nowhere, which
 *  is the safe reading of a typing mistake. */
export const UNUSABLE_SESSION = "!";

/** "" for a session without a name. */
export function sessionName(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return UNUSABLE_SESSION;
  const name = raw.trim();
  if (name === "") return "";
  return NAME.test(name) ? name : UNUSABLE_SESSION;
}

/** How a session is shown to a person. */
export function sessionLabel(session: string): string {
  if (session === "") return "(unnamed)";
  if (session === UNUSABLE_SESSION) return "(unusable name)";
  return session;
}

/** Lines for diag.log about this process's name, at most two. */
export function sessionNotes(
  fromEnvironment: string | undefined,
  afterEnvFile: string | undefined,
): string[] {
  const notes: string[] = [];
  const session = sessionName(fromEnvironment);
  if (session === UNUSABLE_SESSION)
    notes.push(
      `WHATSAPP_SESSION=${JSON.stringify(fromEnvironment)} is not a usable name (letters, digits, - and _, at most 32); this session hears no chat and may act in none`,
    );
  else if (session !== "")
    notes.push(
      `WHATSAPP_SESSION=${session}: this session hears and acts in the chats routes.json gives to "${session}", and no others`,
    );
  if (
    (fromEnvironment === undefined || fromEnvironment.trim() === "") &&
    afterEnvFile !== undefined &&
    afterEnvFile.trim() !== ""
  )
    notes.push(
      "WHATSAPP_SESSION in ~/.whatsapp-channel/.env is ignored: that file is shared by every session; set it in the environment the session is started from",
    );
  return notes;
}

export interface Routes {
  /** chat_id -> session name. */
  byChat: Map<string, string>;
  /** The "*" entry: the session for every chat not listed. "" when absent. */
  rest: string;
}

export const NO_ROUTES: Routes = { byChat: new Map(), rest: "" };

export type ParsedRoutes =
  { ok: true; routes: Routes } | { ok: false; error: string };

/** Reads routes.json's text. Anything that is not exactly the documented
 *  shape is an error, never a guess: a route read wrongly sends a chat to
 *  the wrong session. */
export function parseRoutes(text: string): ParsedRoutes {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `not valid JSON (${(err as Error).message})` };
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(value) || !isObject(value.routes))
    return { ok: false, error: 'expected { "routes": { … } }' };
  // A "*" written one level too high would otherwise be dropped in silence.
  const extra = Object.keys(value).filter((key) => key !== "routes");
  if (extra.length)
    return {
      ok: false,
      error: `only "routes" belongs at the top; found ${extra.map((key) => JSON.stringify(key)).join(", ")}`,
    };
  const byChat = new Map<string, string>();
  let rest = "";
  for (const [chat, name] of Object.entries(value.routes)) {
    if (typeof name !== "string" || !NAME.test(name))
      return {
        ok: false,
        error: `the session for ${JSON.stringify(chat)} is not a usable name (letters, digits, - and _, at most 32)`,
      };
    if (chat === "*") rest = name;
    else if (chat === "" || chat !== chat.trim())
      return {
        ok: false,
        error: `the chat id ${JSON.stringify(chat)} is empty or has a space around it`,
      };
    else byChat.set(chat, name);
  }
  return { ok: true, routes: { byChat, rest } };
}

/** Brings the ways one chat can be written to one form. WhatsApp writes a
 *  direct chat several ways (with a device number, as @c.us, or as an @lid
 *  id that maps to the phone number), and server.ts's allowlist treats them
 *  as one chat (contactKey); the routes must do the same, or a chat routed
 *  under one spelling is unrouted under another. */
export type NormalizeChat = (chatId: string) => string;

const asWritten: NormalizeChat = (chatId) => chatId;

/** The session `chatId` belongs to; "" when it is not routed. */
export function routeOf(
  routes: Routes,
  chatId: string,
  normalize: NormalizeChat = asWritten,
): string {
  const exact = routes.byChat.get(chatId);
  if (exact !== undefined) return exact;
  if (normalize !== asWritten) {
    // An id the normaliser makes nothing of (no "@", say) comes back empty.
    // Two of those are not the same chat.
    const wanted = normalize(chatId);
    if (wanted !== "")
      for (const [chat, name] of routes.byChat)
        if (normalize(chat) === wanted) return name;
  }
  return routes.rest;
}

/** The chat a channel notification is about, or undefined when it is about
 *  none: another method, no chat_id, or one of the server's own notices
 *  ("connected", a pairing code), which carry chat_id "system" and are for
 *  every session. */
export function notificationChat(
  method: unknown,
  params: unknown,
): string | undefined {
  if (method !== "notifications/claude/channel") return undefined;
  const chatId = (params as { meta?: { chat_id?: unknown } } | null | undefined)
    ?.meta?.chat_id;
  return typeof chatId === "string" && chatId !== "system" ? chatId : undefined;
}

/** What the table is at one moment. `routes` is null when no session may
 *  hear or act anywhere: the file is there and cannot be read, and no
 *  earlier version was. */
export interface RouteState {
  routes: Routes | null;
  /** True when routes.json exists. */
  present: boolean;
  /** Why the file could not be read, when it could not. With `routes` set,
   *  the last version that could be read is still in use. */
  error?: string;
}

/** routes.json, read again whenever the file changed. */
export class RouteTable {
  private stamp = "";
  private current: RouteState = { routes: NO_ROUTES, present: false };
  private lastGood: Routes | undefined;
  private readonly normalize: NormalizeChat;

  constructor(
    private readonly file: string,
    normalize: NormalizeChat = asWritten,
  ) {
    // A chat id the normaliser cannot take is compared as written.
    this.normalize =
      normalize === asWritten
        ? asWritten
        : (chatId) => {
            try {
              return normalize(chatId);
            } catch {
              return chatId;
            }
          };
  }

  state(): RouteState {
    try {
      // lstat, not exists: a link that points nowhere is still something
      // put there on purpose, and must not read as "no routes".
      lstatSync(this.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        return this.failed(`cannot be read (${(err as Error).message})`);
      // Removing the file removes the routes; that is not a mistake to
      // guard against, so the last version is forgotten with it.
      this.stamp = "";
      this.lastGood = undefined;
      return (this.current = { routes: NO_ROUTES, present: false });
    }
    let parsed: ParsedRoutes;
    try {
      const st = statSync(this.file);
      const stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
      if (stamp === this.stamp) return this.current;
      parsed = parseRoutes(readFileSync(this.file, "utf8"));
      if (parsed.ok) this.stamp = stamp;
    } catch (err) {
      return this.failed(`cannot be read (${(err as Error).message})`);
    }
    if (!parsed.ok) return this.failed(parsed.error);
    this.lastGood = parsed.routes;
    return (this.current = { routes: parsed.routes, present: true });
  }

  /** A file that broke while running keeps the last good routes in force,
   *  so a slip of the hand in an edit changes nothing until it is fixed. A
   *  file that was never readable closes everything. A broken file is read
   *  again at every question, so the fix is seen however it was saved. */
  private failed(error: string): RouteState {
    this.stamp = "";
    return (this.current = {
      routes: this.lastGood ?? null,
      present: true,
      error,
    });
  }

  /** The rule. */
  allows(session: string, chatId: string): boolean {
    return this.view(session)(chatId);
  }

  /** The rule for many chats at once, reading the file once. */
  view(session: string): (chatId: string) => boolean {
    const { routes } = this.state();
    if (!routes) return () => false;
    return (chatId) => routeOf(routes, chatId, this.normalize) === session;
  }

  /** Why `session` may not act in `chatId`, or undefined when it may. */
  refusal(session: string, chatId: string): string | undefined {
    const { routes, error } = this.state();
    if (!routes)
      return `routes.json cannot be used (${error}); no session may act in any chat until it is fixed`;
    const owner = routeOf(routes, chatId, this.normalize);
    if (owner === session) return undefined;
    const mine = sessionLabel(session);
    return owner === ""
      ? `chat ${chatId} is not routed to this session (${mine}): routes.json gives it no session, so only a session without a name may act in it`
      : `chat ${chatId} belongs to the session "${owner}" (routes.json), not to this session (${mine}); ask that session`;
  }
}

/** Which session a tool call is being run for. The primary runs the calls
 *  of every attached session through one function, so the name travels with
 *  the call here instead of through every function in between. */
export const callerSession = new AsyncLocalStorage<string>();

/** Lets `server` send a channel notification to its Claude session only for
 *  a chat this process's session may hear. Every process, primary and
 *  secondary, filters for itself; a notification that is about no chat
 *  (notificationChat) and every other method pass. A dropped one
 *  resolves like a sent one: the message is in the log and waits there for
 *  the session it belongs to. */
export function routeChannelNotifications(
  server: {
    notification: (notification: any, ...rest: any[]) => Promise<void>;
  },
  mayHear: (chatId: string) => boolean,
): void {
  const send = server.notification.bind(server);
  server.notification = (notification, ...rest) => {
    const chatId = notificationChat(notification?.method, notification?.params);
    if (chatId !== undefined && !mayHear(chatId)) return Promise.resolve();
    return send(notification, ...rest);
  };
}

/** What the `status` tool adds. Nothing at all when routing is not in use:
 *  no routes.json, the caller unnamed and every attached session unnamed. */
export function routingStatusLines(
  caller: string,
  state: RouteState,
  /** Every attached session's name, this process's own included. */
  attached: readonly string[],
): string[] {
  if (!state.present && caller === "" && attached.every((s) => s === ""))
    return [];
  const lines = [`Session: ${sessionLabel(caller)}`];
  if (caller === UNUSABLE_SESSION)
    lines.push(
      "  WHATSAPP_SESSION is not a usable name (letters, digits, - and _, at most 32): this session hears no chat.",
    );
  lines.push(`Attached sessions: ${attached.map(sessionLabel).join(", ")}`);
  const { routes, error } = state;
  if (error)
    lines.push(
      routes
        ? `routes.json cannot be used (${error}). The last version that could be read is still in force.`
        : `routes.json cannot be used (${error}). No session hears or may act in any chat until it is fixed.`,
    );
  if (!routes) return lines;
  if (!state.present) {
    lines.push(
      "Routes: no routes.json, so every chat belongs to the sessions without a name.",
    );
    return lines;
  }
  lines.push(`Routes: ${routes.byChat.size} chat(s) in routes.json`);
  for (const [chat, name] of routes.byChat) lines.push(`  ${chat} -> ${name}`);
  lines.push(
    `  every other chat -> ${routes.rest || "the sessions without a name"}`,
  );
  const wanted = new Set([...routes.byChat.values(), routes.rest]);
  for (const name of wanted) {
    const count = attached.filter((s) => s === name).length;
    if (count === 0)
      lines.push(
        name === ""
          ? "No attached session is without a name: messages in unrouted chats wait in the log."
          : `No attached session is named "${name}": messages in its chats wait in the log.`,
      );
    else if (count > 1 && name !== "")
      lines.push(
        `${count} attached sessions are named "${name}": each of them hears its chats and may answer.`,
      );
  }
  return lines;
}
