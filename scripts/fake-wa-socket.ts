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
//                            deleted. Buffers survive the trip.
//   fake-wa-calls.jsonl      one line per call server.ts made on the socket
//
// FAKE_WA_ECHO says how the socket reports the server's own sends back, as
// Baileys does (emitOwnEvents):
//   append  (default) on the next tick, as an `append` upsert, like Baileys
//   early   before sendMessage returns, as a `notify` upsert: an echo that
//           reaches the server before it has recorded the id
//   late    as early, and sendMessage then returns a full turn of the event
//           loop later: worse than Baileys ever does, to prove the server
//           does not depend on winning that race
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

// A file's bytes are of no use in the call log; its size is. A short Buffer
// (a poll's secret) is kept as it is.
function slim(content: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(content).map(([key, value]) => [
      key,
      Buffer.isBuffer(value) && value.length > 64
        ? { bytes: value.length }
        : value,
    ]),
  );
}

// A Buffer the test put in an event (a poll vote's sealed payload) crosses
// the file as {type: "Buffer", data: [...]}; server.ts needs the bytes back.
function reviveBuffer(_key: string, value: any): unknown {
  return value && value.type === "Buffer" && Array.isArray(value.data)
    ? Buffer.from(value.data)
    : value;
}

// The message Baileys would build for a send, closely enough that its echo
// has the content server.ts looks at: text, media kind, an edit, a reaction.
function sentMessage(content: Record<string, any>): Record<string, unknown> {
  if (content.edit)
    return {
      protocolMessage: {
        type: 14, // MESSAGE_EDIT
        key: content.edit,
        editedMessage: { conversation: content.text ?? "" },
      },
    };
  if (content.react)
    return {
      reactionMessage: { key: content.react.key, text: content.react.text },
    };
  if (content.poll) return { pollCreationMessage: { name: content.poll.name } };
  for (const kind of ["image", "video", "audio", "document", "sticker"])
    if (content[kind])
      return {
        [`${kind}Message`]: {
          mimetype: content.mimetype ?? "application/octet-stream",
          ...(content.caption ? { caption: content.caption } : {}),
          ...(content.fileName ? { fileName: content.fileName } : {}),
          ...(content.ptt ? { ptt: true } : {}),
        },
      };
  if (typeof content.text === "string")
    return content.mentions?.length
      ? { extendedTextMessage: { text: content.text } }
      : { conversation: content.text };
  return {};
}

export default function makeWASocket() {
  const ev = new EventEmitter();
  let sent = 0;
  const known: Record<string, unknown> = {
    ev,
    user: { id: FAKE_OWN_ID, lid: FAKE_OWN_LID, name: "Fixture Owner" },
    authState: { keys: { get: async () => ({}), set: async () => {} } },
    // FAKE_WA_GROUPS: the ids of the groups the account is in, separated by
    // commas. None by default.
    async groupFetchAllParticipating() {
      return Object.fromEntries(
        (process.env.FAKE_WA_GROUPS ?? "")
          .split(",")
          .filter(Boolean)
          .map((id) => [
            id,
            {
              id,
              subject: `Fixture Group ${id.slice(0, 18)}`,
              participants: [],
            },
          ]),
      );
    },
    async readMessages(keys: unknown) {
      record({ call: "readMessages", keys });
    },
    // An @lid sender this fixture has no number for stays unresolved.
    signalRepository: { lidMapping: { getPNForLID: async () => null } },
    async sendPresenceUpdate(state: string, jid: string) {
      record({ call: "sendPresenceUpdate", state, jid });
    },
    async sendMessage(
      jid: string,
      content: Record<string, any>,
      options?: { quoted?: { key?: { id?: string } } },
    ) {
      const id = `FAKE-SENT-${++sent}`;
      const message = {
        key: { remoteJid: jid, id, fromMe: true },
        message: sentMessage(content),
        // Where Baileys puts it for a group send: beside the key, not in it.
        ...(jid.endsWith("@g.us") ? { participant: FAKE_OWN_ID } : {}),
        messageTimestamp: Math.floor(Date.now() / 1000),
      };
      record({
        call: "sendMessage",
        jid,
        id,
        content: slim(content),
        // The id of the message this send quotes, when it quotes one.
        ...(options?.quoted?.key?.id ? { quoted: options.quoted.key.id } : {}),
      });
      if (echo === "early" || echo === "late")
        ev.emit("messages.upsert", { messages: [message], type: "notify" });
      if (echo === "late")
        await new Promise((resolve) => setImmediate(resolve));
      if (echo === "append")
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
      const { event, payload } = JSON.parse(
        readFileSync(path, "utf8"),
        reviveBuffer,
      );
      unlinkSync(path);
      ev.emit(event, payload);
    }
  }, 15);
  setTimeout(() => ev.emit("connection.update", { connection: "open" }), 0);
  return sock;
}
