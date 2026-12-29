// New in the evhg/whatsapp-channel fork. Unit tests for lib/session-routes.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NO_ROUTES,
  RouteTable,
  UNUSABLE_SESSION,
  callerSession,
  notificationChat,
  parseRoutes,
  routeChannelNotifications,
  routeOf,
  routingStatusLines,
  sessionLabel,
  sessionName,
  sessionNotes,
  type Routes,
} from "./session-routes";

const GROUP = "120363000000000001@g.us";
const OTHER = "120363000000000002@g.us";
const THIRD = "120363000000000003@g.us";

describe("sessionName", () => {
  test("no variable, or a blank one, is a session without a name", () => {
    for (const raw of [undefined, null, "", "   "])
      expect(sessionName(raw)).toBe("");
  });

  test("letters, digits, - and _, up to 32, trimmed", () => {
    expect(sessionName("kitchen")).toBe("kitchen");
    expect(sessionName("  Kitchen-2_b ")).toBe("Kitchen-2_b");
    expect(sessionName("a".repeat(32))).toBe("a".repeat(32));
  });

  test("anything else is unusable, and stays unusable when read again", () => {
    for (const raw of [
      "two words",
      "a".repeat(33),
      "*",
      'x"y',
      "é",
      7,
      {},
      "!",
    ])
      expect(sessionName(raw)).toBe(UNUSABLE_SESSION);
    expect(sessionName(sessionName("two words"))).toBe(UNUSABLE_SESSION);
  });

  test("labels", () => {
    expect(sessionLabel("")).toBe("(unnamed)");
    expect(sessionLabel("kitchen")).toBe("kitchen");
    expect(sessionLabel(UNUSABLE_SESSION)).toBe("(unusable name)");
  });
});

describe("sessionNotes", () => {
  test("nothing to say without a name", () => {
    expect(sessionNotes(undefined, undefined)).toEqual([]);
    expect(sessionNotes("", "")).toEqual([]);
  });

  test("a name, and a name that cannot be used", () => {
    expect(sessionNotes("kitchen", "kitchen")).toEqual([
      expect.stringContaining("WHATSAPP_SESSION=kitchen: this session hears"),
    ]);
    expect(sessionNotes("two words", "two words")).toEqual([
      expect.stringContaining("not a usable name"),
    ]);
  });

  test("a name that only the shared .env file gives is ignored, and said so", () => {
    expect(sessionNotes(undefined, "kitchen")).toEqual([
      expect.stringContaining("is ignored"),
    ]);
    // The environment's own name stands; the file's value never replaces it.
    expect(sessionNotes("kitchen", "kitchen")).toHaveLength(1);
  });
});

describe("parseRoutes", () => {
  const routes = (text: string): Routes => {
    const parsed = parseRoutes(text);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.routes;
  };

  test("chats and the rest", () => {
    const r = routes(
      JSON.stringify({ routes: { [GROUP]: "kitchen", "*": "home" } }),
    );
    expect([...r.byChat]).toEqual([[GROUP, "kitchen"]]);
    expect(r.rest).toBe("home");
    expect(routeOf(r, GROUP)).toBe("kitchen");
    expect(routeOf(r, OTHER)).toBe("home");
  });

  test("no rest: an unlisted chat has the empty route", () => {
    const r = routes(JSON.stringify({ routes: { [GROUP]: "kitchen" } }));
    expect(routeOf(r, OTHER)).toBe("");
    expect(routeOf(routes('{"routes":{}}'), GROUP)).toBe("");
    expect(routeOf(NO_ROUTES, GROUP)).toBe("");
  });

  test("a chat named like a member of Object.prototype is just a chat", () => {
    const r = routes('{"routes":{"constructor":"kitchen"}}');
    expect(routeOf(r, "constructor")).toBe("kitchen");
    expect(routeOf(r, "toString")).toBe("");
    expect(routeOf(r, "__proto__")).toBe("");
  });

  test("anything but the documented shape is an error", () => {
    for (const text of [
      "",
      "{",
      "null",
      "[]",
      "{}",
      '{"routes":[]}',
      '{"routes":null}',
      '{"routes":"kitchen"}',
      `{"routes":{"${GROUP}":""}}`,
      `{"routes":{"${GROUP}":7}}`,
      `{"routes":{"${GROUP}":"two words"}}`,
      `{"routes":{"${GROUP}":null}}`,
      '{"routes":{"":"kitchen"}}',
      '{"routes":{"*":"!"}}',
      // A "*" one level too high, or anything else beside "routes".
      `{"routes":{"${GROUP}":"kitchen"},"*":"home"}`,
      '{"routes":{},"note":"x"}',
      // A chat id with a space around it would never match a chat.
      `{"routes":{" ${GROUP}":"kitchen"}}`,
      `{"routes":{"${GROUP}\n":"kitchen"}}`,
      '{"routes":{" ":"kitchen"}}',
    ])
      expect([text, parseRoutes(text).ok]).toEqual([text, false]);
  });
});

describe("RouteTable", () => {
  let dir: string;
  let file: string;
  let table: RouteTable;
  let tick = 0;
  /** Writes the file with a time stamp of its own, so that two writes in
   *  one millisecond still read as a change. */
  const write = (text: string) => {
    writeFileSync(file, text);
    const at = new Date(Date.parse("2026-12-29T08:00:00Z") + ++tick * 1000);
    utimesSync(file, at, at);
  };
  const routes = (r: Record<string, string>) =>
    write(JSON.stringify({ routes: r }));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wa-routes-"));
    file = join(dir, "routes.json");
    table = new RouteTable(file);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("no file: every chat belongs to the sessions without a name", () => {
    expect(table.state()).toEqual({ routes: NO_ROUTES, present: false });
    expect(table.allows("", GROUP)).toBe(true);
    expect(table.allows("kitchen", GROUP)).toBe(false);
    expect(table.refusal("", GROUP)).toBeUndefined();
    expect(table.refusal("kitchen", GROUP)).toContain(
      "is not routed to this session (kitchen)",
    );
  });

  test("the one rule, from every side", () => {
    routes({ [GROUP]: "kitchen", [OTHER]: "garden" });
    const cases: [string, string, boolean][] = [
      ["kitchen", GROUP, true],
      ["kitchen", OTHER, false],
      ["kitchen", THIRD, false],
      ["garden", OTHER, true],
      ["garden", GROUP, false],
      ["", THIRD, true],
      ["", GROUP, false],
      [UNUSABLE_SESSION, GROUP, false],
      [UNUSABLE_SESSION, THIRD, false],
    ];
    for (const [session, chat, allowed] of cases) {
      expect([session, chat, table.allows(session, chat)]).toEqual([
        session,
        chat,
        allowed,
      ]);
      expect(table.refusal(session, chat) === undefined).toBe(allowed);
    }
    expect(table.refusal("", GROUP)).toBe(
      `chat ${GROUP} belongs to the session "kitchen" (routes.json), not to this session ((unnamed)); ask that session`,
    );
  });

  test('"*" gives every unlisted chat to one session, and none to the unnamed', () => {
    routes({ [GROUP]: "kitchen", "*": "home" });
    expect(table.allows("home", OTHER)).toBe(true);
    expect(table.allows("home", GROUP)).toBe(false);
    expect(table.allows("", OTHER)).toBe(false);
    expect(table.allows("kitchen", OTHER)).toBe(false);
  });

  test("a change to the file is seen at the next question", () => {
    expect(table.allows("kitchen", GROUP)).toBe(false);
    routes({ [GROUP]: "kitchen" });
    expect(table.allows("kitchen", GROUP)).toBe(true);
    routes({ [GROUP]: "garden" });
    expect(table.allows("kitchen", GROUP)).toBe(false);
    expect(table.allows("garden", GROUP)).toBe(true);
    rmSync(file);
    expect(table.allows("garden", GROUP)).toBe(false);
    expect(table.allows("", GROUP)).toBe(true);
  });

  test("a view answers for many chats from one reading", () => {
    routes({ [GROUP]: "kitchen" });
    const mayHear = table.view("kitchen");
    routes({ [GROUP]: "garden" });
    // The view was taken before the change and keeps its answer.
    expect(mayHear(GROUP)).toBe(true);
    expect(table.view("kitchen")(GROUP)).toBe(false);
  });

  test("a file that never could be read closes every chat to every session", () => {
    write("{ not json");
    const state = table.state();
    expect(state.routes).toBeNull();
    expect(state.present).toBe(true);
    expect(state.error).toContain("not valid JSON");
    for (const session of ["", "kitchen"]) {
      expect(table.allows(session, GROUP)).toBe(false);
      expect(table.refusal(session, GROUP)).toContain(
        "routes.json cannot be used",
      );
      expect(table.refusal(session, GROUP)).toContain("session");
    }
    // Fixed: open again.
    routes({ [GROUP]: "kitchen" });
    expect(table.allows("kitchen", GROUP)).toBe(true);
    expect(table.state().error).toBeUndefined();
  });

  test("a file that breaks while running keeps the last good routes", () => {
    routes({ [GROUP]: "kitchen" });
    expect(table.allows("kitchen", GROUP)).toBe(true);
    write('{"routes":{"x":"two words"}}');
    const state = table.state();
    expect(state.error).toContain("not a usable name");
    expect(state.routes).not.toBeNull();
    expect(table.allows("kitchen", GROUP)).toBe(true);
    expect(table.allows("", GROUP)).toBe(false);
    // Asking again does not change the answer.
    expect(table.state().error).toContain("not a usable name");
    routes({ [GROUP]: "garden" });
    expect(table.allows("garden", GROUP)).toBe(true);
    expect(table.state().error).toBeUndefined();
  });

  test("removing the file forgets the last good routes", () => {
    routes({ [GROUP]: "kitchen" });
    table.state();
    rmSync(file);
    table.state();
    write("{ not json");
    expect(table.state().routes).toBeNull();
  });

  test("something that is not a file where the file should be closes everything", () => {
    mkdirSync(file);
    expect(table.state().routes).toBeNull();
    expect(table.allows("", GROUP)).toBe(false);
  });

  test("a link that points nowhere closes everything, it is not 'no file'", () => {
    symlinkSync(join(dir, "gone.json"), file);
    const state = table.state();
    expect(state.present).toBe(true);
    expect(state.routes).toBeNull();
    expect(table.allows("", GROUP)).toBe(false);
    expect(table.allows("kitchen", GROUP)).toBe(false);
  });

  test("a broken file is read again even when its stamp did not change", () => {
    // Same size, same time, same file: only the content differs.
    const at = new Date("2026-12-29T09:00:00Z");
    const put = (text: string) => {
      writeFileSync(file, text);
      utimesSync(file, at, at);
    };
    const good = JSON.stringify({ routes: { [GROUP]: "kitchen" } });
    put(good.replace('"routes"', '"routez"'));
    expect(table.state().routes).toBeNull();
    put(good);
    expect(table.state().error).toBeUndefined();
    expect(table.allows("kitchen", GROUP)).toBe(true);
  });

  test("one chat written several ways is one chat", () => {
    // Stands in for server.ts's contactKey: drops a device number, reads
    // @c.us as @s.whatsapp.net, and knows one @lid id.
    const normalize = (chatId: string) => {
      if (chatId === "777000111@lid") return "15550002222@s.whatsapp.net";
      return chatId.replace(/:\d+@/, "@").replace(/@c\.us$/, "@s.whatsapp.net");
    };
    const DM = "15550002222@s.whatsapp.net";
    const spellings = [
      DM,
      "15550002222:0@s.whatsapp.net",
      "15550002222:17@s.whatsapp.net",
      "15550002222@c.us",
      "777000111@lid",
    ];
    for (const listed of spellings) {
      routes({ [listed]: "kitchen" });
      const t = new RouteTable(file, normalize);
      for (const asked of spellings) {
        expect([listed, asked, t.allows("kitchen", asked)]).toEqual([
          listed,
          asked,
          true,
        ]);
        expect(t.allows("", asked)).toBe(false);
        expect(t.refusal("", asked)).toContain(
          'belongs to the session "kitchen"',
        );
      }
      // Another contact, and a group, are untouched by it.
      expect(t.allows("kitchen", "15550003333@s.whatsapp.net")).toBe(false);
      expect(t.allows("", GROUP)).toBe(true);
    }
    // Without a normaliser the spellings are different chats, as before.
    routes({ [DM]: "kitchen" });
    expect(table.allows("kitchen", "15550002222:0@s.whatsapp.net")).toBe(false);
  });

  test("ids the normaliser makes nothing of are not one chat", () => {
    // As Baileys does for an id without "@": the empty string.
    const normalize = (chatId: string) => (chatId.includes("@") ? chatId : "");
    routes({ "15550001111": "kitchen" });
    const t = new RouteTable(file, normalize);
    expect(t.allows("kitchen", "15550001111")).toBe(true);
    for (const other of ["15550002222", "", "unrelated", "system"]) {
      expect([other, t.allows("kitchen", other)]).toEqual([other, false]);
      expect([other, t.allows("", other)]).toEqual([other, true]);
    }
    routes({ "15550001111": "kitchen", "*": "home" });
    expect(t.allows("home", "")).toBe(true);
  });

  test("a normaliser that throws on a chat id compares it as written", () => {
    routes({ [GROUP]: "kitchen" });
    const t = new RouteTable(file, (chatId) => {
      if (chatId === "bad") throw new Error("no");
      return chatId;
    });
    expect(t.allows("", "bad")).toBe(true);
    expect(t.allows("kitchen", GROUP)).toBe(true);
  });
});

describe("notificationChat", () => {
  const CHANNEL = "notifications/claude/channel";
  test("the chat of a channel notification, and nothing for the rest", () => {
    expect(notificationChat(CHANNEL, { meta: { chat_id: GROUP } })).toBe(GROUP);
    // The server's own notices are for every session.
    expect(notificationChat(CHANNEL, { meta: { chat_id: "system" } })).toBe(
      undefined,
    );
    expect(notificationChat(CHANNEL, { content: "x" })).toBeUndefined();
    expect(notificationChat(CHANNEL, undefined)).toBeUndefined();
    expect(notificationChat(CHANNEL, null)).toBeUndefined();
    expect(notificationChat(CHANNEL, { meta: { chat_id: 7 } })).toBeUndefined();
    expect(
      notificationChat("notifications/claude/channel/permission", {
        meta: { chat_id: GROUP },
      }),
    ).toBeUndefined();
  });
});

describe("routeChannelNotifications", () => {
  const CHANNEL = "notifications/claude/channel";

  test("drops a channel notification for a chat this session may not hear", async () => {
    const sent: unknown[][] = [];
    const server = {
      async notification(...args: unknown[]) {
        sent.push(args);
      },
    };
    routeChannelNotifications(server, (chatId) => chatId === GROUP);
    const mine = {
      method: CHANNEL,
      params: { content: "a", meta: { chat_id: GROUP } },
    };
    const theirs = {
      method: CHANNEL,
      params: { content: "b", meta: { chat_id: OTHER } },
    };
    const noChat = { method: CHANNEL, params: { content: "connected" } };
    const system = {
      method: CHANNEL,
      params: { content: "connected", meta: { chat_id: "system" } },
    };
    const permission = {
      method: "notifications/claude/channel/permission",
      params: { request_id: "abcde", behavior: "allow", chat_id: OTHER },
    };
    await server.notification(mine, "extra");
    await expect(server.notification(theirs)).resolves.toBeUndefined();
    await server.notification(noChat);
    await server.notification(system);
    await server.notification(permission);
    await server.notification({ method: CHANNEL });

    expect(sent).toEqual([
      [mine, "extra"],
      [noChat],
      [system],
      [permission],
      [{ method: CHANNEL }],
    ]);
    expect(sent[0]![0]).toBe(mine);
  });

  test("the question is asked again for every notification", async () => {
    let open = false;
    const sent: unknown[] = [];
    const server = {
      async notification(n: unknown) {
        sent.push(n);
      },
    };
    routeChannelNotifications(server, () => open);
    const n = { method: CHANNEL, params: { meta: { chat_id: GROUP } } };
    await server.notification(n);
    open = true;
    await server.notification(n);
    expect(sent).toHaveLength(1);
  });
});

describe("callerSession", () => {
  test("carries a name through awaits and timers, and each call keeps its own", async () => {
    const seen: (string | undefined)[] = [];
    const call = (name: string, ms: number) =>
      callerSession.run(name, async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        await Promise.resolve();
        seen.push(callerSession.getStore());
      });
    await Promise.all([call("kitchen", 20), call("", 5), call("garden", 10)]);
    expect(seen).toEqual(["", "garden", "kitchen"]);
    expect(callerSession.getStore()).toBeUndefined();
  });
});

describe("routingStatusLines", () => {
  const good = (r: Record<string, string>) => {
    const parsed = parseRoutes(JSON.stringify({ routes: r }));
    if (!parsed.ok) throw new Error(parsed.error);
    return { routes: parsed.routes, present: true };
  };

  test("nothing when routing is not in use", () => {
    expect(
      routingStatusLines("", { routes: NO_ROUTES, present: false }, ["", ""]),
    ).toEqual([]);
  });

  test("a named session with no routes file", () => {
    expect(
      routingStatusLines("kitchen", { routes: NO_ROUTES, present: false }, [
        "",
        "kitchen",
      ]),
    ).toEqual([
      "Session: kitchen",
      "Attached sessions: (unnamed), kitchen",
      "Routes: no routes.json, so every chat belongs to the sessions without a name.",
    ]);
  });

  test("routes, and who is missing or doubled", () => {
    expect(
      routingStatusLines("", good({ [GROUP]: "kitchen", [OTHER]: "garden" }), [
        "kitchen",
        "kitchen",
      ]),
    ).toEqual([
      "Session: (unnamed)",
      "Attached sessions: kitchen, kitchen",
      "Routes: 2 chat(s) in routes.json",
      `  ${GROUP} -> kitchen`,
      `  ${OTHER} -> garden`,
      "  every other chat -> the sessions without a name",
      '2 attached sessions are named "kitchen": each of them hears its chats and may answer.',
      'No attached session is named "garden": messages in its chats wait in the log.',
      "No attached session is without a name: messages in unrouted chats wait in the log.",
    ]);
  });

  test('a "*" entry and everyone present: no warnings', () => {
    expect(
      routingStatusLines("home", good({ [GROUP]: "kitchen", "*": "home" }), [
        "home",
        "kitchen",
      ]),
    ).toEqual([
      "Session: home",
      "Attached sessions: home, kitchen",
      "Routes: 1 chat(s) in routes.json",
      `  ${GROUP} -> kitchen`,
      "  every other chat -> home",
    ]);
  });

  test("a file that cannot be used, with and without an earlier version", () => {
    expect(
      routingStatusLines(
        "",
        { routes: null, present: true, error: "not valid JSON (x)" },
        [""],
      ),
    ).toEqual([
      "Session: (unnamed)",
      "Attached sessions: (unnamed)",
      "routes.json cannot be used (not valid JSON (x)). No session hears or may act in any chat until it is fixed.",
    ]);
    const stale = routingStatusLines(
      "kitchen",
      { ...good({ [GROUP]: "kitchen" }), error: "not valid JSON (x)" },
      ["kitchen", ""],
    );
    expect(stale[2]).toBe(
      "routes.json cannot be used (not valid JSON (x)). The last version that could be read is still in force.",
    );
    expect(stale).toContain(`  ${GROUP} -> kitchen`);
  });

  test("a session whose name cannot be used is told so", () => {
    const lines = routingStatusLines(
      UNUSABLE_SESSION,
      { routes: NO_ROUTES, present: false },
      ["", UNUSABLE_SESSION],
    );
    expect(lines[0]).toBe("Session: (unusable name)");
    expect(lines[1]).toContain("not a usable name");
    expect(lines[2]).toBe("Attached sessions: (unnamed), (unusable name)");
  });
});
