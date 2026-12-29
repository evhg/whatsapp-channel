// Test fixture, never loaded by the plugin itself: what server.ts gets in place
// of the Baileys package when it is spawned with scripts/fake-wa-preload.ts.
//
// Everything Baileys exports stays real (proto, jid helpers, message
// normalizing) except the four things that would touch the network or a
// login: the socket, the stored credentials and the two version lookups.
//
// The test and this process share FAKE_WA_DIR:
//   fake-wa-events/<n>.json  an event the test wants emitted on the socket,
//                            {event, payload}; emitted in file-name order and
//                            deleted
//   fake-wa-calls.jsonl      one line per call server.ts made on the socket
//
// FAKE_WA_ECHO says how the socket reports the server's own sends back, as
// Baileys does (emitOwnEvents):
//   append  (default) on the next tick, as an `append` upsert, like Baileys
//   early   before sendMessage returns, as a `notify` upsert: the worst case,
//           an echo that reaches the server before it has recorded the id
//   off     never

import { EventEmitter } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

export * from "../node_modules/@whiskeysockets/baileys/lib/index.js";

const dir = process.env.FAKE_WA_DIR;
if (!dir) throw new Error("fake-wa-socket needs FAKE_WA_DIR");
const eventsDir = join(dir, "fake-wa-events");
const callsLog = join(dir, "fake-wa-calls.jsonl");
const echo = process.env.FAKE_WA_ECHO ?? "append";

/** The linked account. Device suffixes (":7") are what a real socket has. */
export const FAKE_OWN_ID = "15550000001:7@s.whatsapp.net";
export const FAKE_OWN_LID = "277770000001:7@lid";

function record(call: Record<string, unknown>): void {
  appendFileSync(callsLog, JSON.stringify({ t: Date.now(), ...call }) + "\n");
}

export async function useMultiFileAuthState() {
  return {
    state: {
      creds: { registered: true },
      keys: { get: async () => ({}), set: async () => {} },
    },
    saveCreds: async () => {},
  };
}

const version = async () => ({ version: [2, 3000, 1], isLatest: true });
export const fetchLatestWaWebVersion = version;
export const fetchLatestBaileysVersion = version;

function sentMessage(content: Record<string, any>): Record<string, unknown> {
  if (typeof content.text === "string")
    return { extendedTextMessage: { text: content.text } };
  if (content.react)
    return {
      reactionMessage: { key: content.react.key, text: content.react.text },
    };
  return {};
}

export default function makeWASocket() {
  const ev = new EventEmitter();
  let sent = 0;
  const known: Record<string, unknown> = {
    ev,
    user: { id: FAKE_OWN_ID, lid: FAKE_OWN_LID, name: "Fixture Owner" },
    authState: { keys: { get: async () => ({}), set: async () => {} } },
    async groupFetchAllParticipating() {
      return {};
    },
    async sendPresenceUpdate(state: string, jid: string) {
      record({ call: "sendPresenceUpdate", state, jid });
    },
    async sendMessage(jid: string, content: Record<string, any>) {
      const id = `FAKE-SENT-${++sent}`;
      const message = {
        key: { remoteJid: jid, id, fromMe: true },
        message: sentMessage(content),
        messageTimestamp: Math.floor(Date.now() / 1000),
      };
      record({ call: "sendMessage", jid, id, content });
      if (echo === "early")
        ev.emit("messages.upsert", { messages: [message], type: "notify" });
      else if (echo === "append")
        process.nextTick(() =>
          ev.emit("messages.upsert", { messages: [message], type: "append" }),
        );
      return message;
    },
    async groupMetadata(jid: string) {
      record({ call: "groupMetadata", jid });
      return { id: jid, subject: "Fixture Group", participants: [] };
    },
    end() {
      record({ call: "end" });
    },
  };
  // Anything else server.ts calls resolves to nothing and is recorded, so a
  // socket method this fixture never heard of shows up in the call log
  // rather than as a crash.
  const sock = new Proxy(known, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop !== "string" || prop === "then") return undefined;
      return async () => {
        record({ call: prop });
      };
    },
  });

  mkdirSync(eventsDir, { recursive: true });
  setInterval(() => {
    for (const name of readdirSync(eventsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      const path = join(eventsDir, name);
      const { event, payload } = JSON.parse(readFileSync(path, "utf8"));
      unlinkSync(path);
      ev.emit(event, payload);
    }
  }, 15);
  setTimeout(() => ev.emit("connection.update", { connection: "open" }), 0);
  return sock;
}
