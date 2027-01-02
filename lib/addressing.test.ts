// New in the evhg/whatsapp-channel fork. Unit tests for lib/addressing.ts.

import { describe, expect, test } from "bun:test";
import {
  extractQuotedId,
  isAddressed,
  isLoggedPluginSend,
  ownerAlwaysEnabled,
  ownerAlwaysNote,
  replyAddressesEnabled,
  replyAddressesNote,
  tagAddressesEnabled,
  tagAddressesNote,
} from "./addressing";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363000000000002@g.us";
const OWN = "15550000001@s.whatsapp.net";
const identity = (jid: string) => jid;

describe("S2 WHATSAPP_REPLY_ADDRESSES parsing and note", () => {
  test("only exact 1 enables it", () => {
    expect(replyAddressesEnabled("1")).toBe(true);
    expect(replyAddressesEnabled(" 1 ")).toBe(true);
    for (const raw of [undefined, "", " ", "0", "true", "yes", "11"]) {
      expect(replyAddressesEnabled(raw)).toBe(false);
    }
  });

  test("note is undefined when unset/blank, names var when set", () => {
    expect(replyAddressesNote(undefined)).toBeUndefined();
    expect(replyAddressesNote("  ")).toBeUndefined();
    expect(replyAddressesNote("1")).toContain("WHATSAPP_REPLY_ADDRESSES=1");
    expect(replyAddressesNote("0")).toContain("WHATSAPP_REPLY_ADDRESSES");
    expect(replyAddressesNote("true")).toContain("not 1");
  });
});

describe("S3 WHATSAPP_TAG_ADDRESSES parsing and note", () => {
  test("only exact 0 disables it", () => {
    expect(tagAddressesEnabled("0")).toBe(false);
    expect(tagAddressesEnabled(" 0 ")).toBe(false);
    for (const raw of [undefined, "", " ", "1", "false", "no", "off", "00"]) {
      expect(tagAddressesEnabled(raw)).toBe(true);
    }
  });

  test("note is undefined when unset/blank, names var for any set value", () => {
    expect(tagAddressesNote(undefined)).toBeUndefined();
    expect(tagAddressesNote("  ")).toBeUndefined();
    expect(tagAddressesNote("0")).toContain("WHATSAPP_TAG_ADDRESSES=0");
    expect(tagAddressesNote("1")).toContain("WHATSAPP_TAG_ADDRESSES");
    expect(tagAddressesNote("false")).toContain("not 0");
  });
});

describe("S4 WHATSAPP_OWNER_ALWAYS parsing and note", () => {
  test("requires exact 1 AND WHATSAPP_OWNER_MESSAGES=1", () => {
    expect(ownerAlwaysEnabled("1", true)).toBe(true);
    expect(ownerAlwaysEnabled(" 1 ", true)).toBe(true);
    expect(ownerAlwaysEnabled("1", false)).toBe(false);
    for (const raw of [undefined, "", " ", "0", "true", "yes"]) {
      expect(ownerAlwaysEnabled(raw, true)).toBe(false);
      expect(ownerAlwaysEnabled(raw, false)).toBe(false);
    }
  });

  test("note says it has no effect when WHATSAPP_OWNER_MESSAGES is off", () => {
    expect(ownerAlwaysNote(undefined, false)).toBeUndefined();
    expect(ownerAlwaysNote("  ", true)).toBeUndefined();
    const noEffect = ownerAlwaysNote("1", false);
    expect(noEffect).toContain("WHATSAPP_OWNER_ALWAYS");
    expect(noEffect).toContain("no effect");
    expect(noEffect).toContain("WHATSAPP_OWNER_MESSAGES=1");
    expect(ownerAlwaysNote("1", true)).toContain("WHATSAPP_OWNER_ALWAYS=1");
    expect(ownerAlwaysNote("true", true)).toContain("not 1");
  });
});

describe("extractQuotedId", () => {
  test("reads stanzaId from text and media carriers", () => {
    expect(extractQuotedId(undefined)).toBeUndefined();
    expect(extractQuotedId({})).toBeUndefined();
    expect(
      extractQuotedId({
        extendedTextMessage: { contextInfo: { stanzaId: "MSG-1" } },
      }),
    ).toBe("MSG-1");
    expect(
      extractQuotedId({
        imageMessage: { contextInfo: { stanzaId: "IMG-1" } },
      }),
    ).toBe("IMG-1");
    expect(
      extractQuotedId({
        videoMessage: { contextInfo: { stanzaId: "VID-1" } },
      }),
    ).toBe("VID-1");
    expect(
      extractQuotedId({
        documentMessage: { contextInfo: { stanzaId: "DOC-1" } },
      }),
    ).toBe("DOC-1");
    expect(
      extractQuotedId({
        audioMessage: { contextInfo: { stanzaId: "AUD-1" } },
      }),
    ).toBe("AUD-1");
    expect(
      extractQuotedId({
        stickerMessage: { contextInfo: { stanzaId: "STK-1" } },
      }),
    ).toBe("STK-1");
  });

  test("ignores empty or blank stanzaId", () => {
    expect(
      extractQuotedId({
        extendedTextMessage: { contextInfo: { stanzaId: "" } },
      }),
    ).toBeUndefined();
    expect(
      extractQuotedId({
        extendedTextMessage: { contextInfo: { stanzaId: "   " } },
      }),
    ).toBeUndefined();
  });
});

describe("isLoggedPluginSend", () => {
  const log = [
    JSON.stringify({
      id: "BOT-1",
      chat_id: GROUP,
      direction: "out",
      text: "hello",
    }),
    JSON.stringify({
      id: "BOT-MULTI-1",
      chat_id: GROUP,
      direction: "out",
      text: "part1 part2",
      parts: {
        "BOT-MULTI-1": { text: "part1" },
        "BOT-MULTI-2": { text: "part2" },
      },
    }),
    JSON.stringify({
      id: "OWNER-HAND-1",
      chat_id: GROUP,
      direction: "out",
      by: "owner",
      text: "hand typed",
    }),
    JSON.stringify({
      id: "MEMBER-1",
      chat_id: GROUP,
      direction: "in",
      text: "mentions BOT-1 in text",
    }),
    JSON.stringify({
      id: "OTHER-CHAT-BOT",
      chat_id: OTHER_GROUP,
      direction: "out",
      text: "other group reply",
    }),
  ].join("\n");

  test("matches top-level outgoing non-owner id and multi-part ids in the same chat", () => {
    expect(isLoggedPluginSend(log, "BOT-1", GROUP, identity)).toBe(true);
    expect(isLoggedPluginSend(log, "BOT-MULTI-1", GROUP, identity)).toBe(true);
    expect(isLoggedPluginSend(log, "BOT-MULTI-2", GROUP, identity)).toBe(true);
  });

  test("rejects owner hand-typed, inbound, other-chat, unknown, and prototype ids", () => {
    expect(isLoggedPluginSend(log, "OWNER-HAND-1", GROUP, identity)).toBe(
      false,
    );
    expect(isLoggedPluginSend(log, "MEMBER-1", GROUP, identity)).toBe(false);
    expect(isLoggedPluginSend(log, "OTHER-CHAT-BOT", GROUP, identity)).toBe(
      false,
    );
    expect(isLoggedPluginSend(log, "UNKNOWN", GROUP, identity)).toBe(false);
    expect(isLoggedPluginSend(log, "toString", GROUP, identity)).toBe(false);
    expect(isLoggedPluginSend(log, "", GROUP, identity)).toBe(false);
  });
});

describe("isAddressed", () => {
  const ownMentioned = (jids: string[]) => jids.includes(OWN);
  const pluginIds = new Set(["BOT-1"]);
  const isPlugin = (id: string) => pluginIds.has(id);

  test("defaults: tag and pattern address, reply does not", () => {
    expect(
      isAddressed({
        text: "hi",
        mentionedJids: [OWN],
        tagAddresses: true,
        replyAddresses: false,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(true);
    expect(
      isAddressed({
        text: "hey bot",
        mentionedJids: [],
        patterns: ["\\bbot\\b"],
        tagAddresses: true,
        replyAddresses: false,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(true);
    expect(
      isAddressed({
        text: "thanks",
        mentionedJids: [],
        quotedId: "BOT-1",
        tagAddresses: true,
        replyAddresses: false,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(false);
  });

  test("S2 on: reply to plugin message counts; reply to other does not", () => {
    expect(
      isAddressed({
        text: "follow up",
        mentionedJids: [],
        quotedId: "BOT-1",
        tagAddresses: true,
        replyAddresses: true,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(true);
    expect(
      isAddressed({
        text: "follow up",
        mentionedJids: [],
        quotedId: "MEMBER-1",
        tagAddresses: true,
        replyAddresses: true,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(false);
  });

  test("S3 off (WHATSAPP_TAG_ADDRESSES=0): tag does not count, pattern and S2 still do", () => {
    expect(
      isAddressed({
        text: "@owner look",
        mentionedJids: [OWN],
        patterns: ["\\bbot\\b"],
        tagAddresses: false,
        replyAddresses: true,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(false);
    expect(
      isAddressed({
        text: "hey bot",
        mentionedJids: [OWN],
        patterns: ["\\bbot\\b"],
        tagAddresses: false,
        replyAddresses: false,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(true);
    expect(
      isAddressed({
        text: "replying to you",
        mentionedJids: [],
        quotedId: "BOT-1",
        tagAddresses: false,
        replyAddresses: true,
        isOwnMentioned: ownMentioned,
        isPluginMessage: isPlugin,
      }),
    ).toBe(true);
  });
});
