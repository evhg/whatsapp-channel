// New in the evhg/whatsapp-channel fork. Unit tests for lib/reply-prefix.ts.

import { describe, expect, test } from "bun:test";
import {
  applyReplyPrefix,
  chunkWithPrefix,
  formatWithPrefix,
  hasReplyPrefix,
  prefixMediaContent,
  prefixPollQuestion,
  replyPrefix,
  replyPrefixNote,
} from "./reply-prefix";

// Minimal mirror of server.ts's chunk() for unit tests.
function splitText(
  text: string,
  limit: number,
  mode: "length" | "newline",
): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = limit;
    if (mode === "newline") {
      const para = rest.lastIndexOf("\n\n", limit);
      const line = rest.lastIndexOf("\n", limit);
      const space = rest.lastIndexOf(" ", limit);
      cut =
        para > limit / 2
          ? para
          : line > limit / 2
            ? line
            : space > 0
              ? space
              : limit;
    }
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

describe("replyPrefix and replyPrefixNote", () => {
  test("trims the value; empty or unset is off", () => {
    expect(replyPrefix(undefined)).toBe("");
    expect(replyPrefix("")).toBe("");
    expect(replyPrefix("   ")).toBe("");
    expect(replyPrefix("AI:")).toBe("AI:");
    expect(replyPrefix("  [Bot]  ")).toBe("[Bot]");
  });

  test("a prefix longer than 40 characters is refused, and the note says so", () => {
    expect(replyPrefix("A".repeat(40))).toBe("A".repeat(40));
    expect(replyPrefix("A".repeat(41))).toBe("");
    const note = replyPrefixNote("A".repeat(41));
    expect(note).toContain("WHATSAPP_REPLY_PREFIX");
    expect(note).toContain("ignored");
    expect(note).not.toContain("AAAA");
  });

  test("startup note is undefined when unset/blank, names the var when set", () => {
    expect(replyPrefixNote(undefined)).toBeUndefined();
    expect(replyPrefixNote("")).toBeUndefined();
    expect(replyPrefixNote("   ")).toBeUndefined();
    const note = replyPrefixNote(" AI: ");
    expect(note).toContain("WHATSAPP_REPLY_PREFIX");
    expect(note).toContain("AI:");
  });
});

describe("hasReplyPrefix and applyReplyPrefix", () => {
  test("off leaves text untouched", () => {
    expect(hasReplyPrefix("AI: hello", "")).toBe(false);
    expect(applyReplyPrefix("hello", "")).toBe("hello");
    expect(applyReplyPrefix("", "")).toBe("");
  });

  test("prepends prefix + single space", () => {
    expect(applyReplyPrefix("hello", "AI:")).toBe("AI: hello");
    expect(applyReplyPrefix("hello", "[Bot]")).toBe("[Bot] hello");
    expect(applyReplyPrefix("hello", "🤖")).toBe("🤖 hello");
  });

  test("never doubles when text already starts with prefix (ignoring leading whitespace)", () => {
    expect(applyReplyPrefix("AI: hello", "AI:")).toBe("AI: hello");
    expect(applyReplyPrefix("  \tAI: hello", "AI:")).toBe("  \tAI: hello");
    expect(applyReplyPrefix("AI:", "AI:")).toBe("AI:");
    expect(applyReplyPrefix("AI:\nhello", "AI:")).toBe("AI:\nhello");
  });

  test("a word that merely begins with the prefix is not the prefix", () => {
    expect(hasReplyPrefix("AIRPORT closed", "AI")).toBe(false);
    expect(applyReplyPrefix("AIRPORT closed", "AI")).toBe("AI AIRPORT closed");
    expect(applyReplyPrefix("AI:hello", "AI:")).toBe("AI: AI:hello");
    expect(hasReplyPrefix("AI hello", "AI")).toBe(true);
    expect(hasReplyPrefix("AI", "AI")).toBe(true);
    expect(hasReplyPrefix("  AI\thello", "AI")).toBe(true);
  });

  test("case-sensitive prefix match", () => {
    expect(applyReplyPrefix("ai: hello", "AI:")).toBe("AI: ai: hello");
  });

  test("empty or whitespace-only text gets prefix alone", () => {
    expect(applyReplyPrefix("", "AI:")).toBe("AI:");
    expect(applyReplyPrefix("   ", "AI:")).toBe("AI:");
  });
});

describe("formatWithPrefix", () => {
  const bold = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "*$1*");

  test("passes straight through format when off", () => {
    expect(formatWithPrefix("**hi**", "", bold)).toBe("*hi*");
  });

  test("formats body and prepends prefix literally", () => {
    expect(formatWithPrefix("**hi**", "**AI:**", bold)).toBe("**AI:** *hi*");
  });

  test("does not corrupt or double an already-prefixed text containing markdown", () => {
    expect(formatWithPrefix("**AI:** **hi**", "**AI:**", bold)).toBe(
      "**AI:** *hi*",
    );
    expect(formatWithPrefix("  AI: **hi**", "AI:", bold)).toBe("  AI: *hi*");
  });
});

describe("chunkWithPrefix with a limit the prefix nearly fills", () => {
  test("no room at all: the text gets half of the limit, not one letter a message", () => {
    const prefix = "Assistant of Fixture:"; // 21 characters, limit 20
    const parts = chunkWithPrefix(
      "abcdefghijklmnopqrstuvwxyz",
      20,
      "length",
      prefix,
      splitText,
    );
    expect(parts).toEqual(["abcdefghij", "klmnopqrst", "uvwxyz"]);
  });

  test("an ordinary limit is unchanged: every part fits with its prefix", () => {
    const parts = chunkWithPrefix(
      "x".repeat(100),
      30,
      "length",
      "AI:",
      splitText,
    );
    for (const part of parts) expect(part.length + 4).toBeLessThanOrEqual(30);
    expect(parts.join("")).toBe("x".repeat(100));
  });
});

describe("chunkWithPrefix", () => {
  test("off delegates straight to split", () => {
    expect(chunkWithPrefix("1234567890", 6, "length", "", splitText)).toEqual([
      "123456",
      "7890",
    ]);
  });

  test("every prefixed part fits within the length limit", () => {
    const limit = 14;
    const prefix = "AI:";
    const chunks = chunkWithPrefix(
      "one two three four five six",
      limit,
      "length",
      prefix,
      splitText,
    );
    const sent = chunks.map((c) => applyReplyPrefix(c, prefix));
    expect(sent.length).toBeGreaterThan(1);
    for (const part of sent) {
      expect(part.startsWith("AI: ")).toBe(true);
      expect(part.length).toBeLessThanOrEqual(limit);
    }
  });

  test("newline mode respects limit including prefix", () => {
    const limit = 16;
    const prefix = "AI:";
    const chunks = chunkWithPrefix(
      "first line\nsecond line\nthird line",
      limit,
      "newline",
      prefix,
      splitText,
    );
    const sent = chunks.map((c) => applyReplyPrefix(c, prefix));
    expect(sent).toEqual([
      "AI: first line",
      "AI: second line",
      "AI: third line",
    ]);
    for (const part of sent) expect(part.length).toBeLessThanOrEqual(limit);
  });

  test("already-prefixed text within limit stays one chunk untouched", () => {
    expect(
      chunkWithPrefix("AI: 1234567890", 14, "length", "AI:", splitText),
    ).toEqual(["AI: 1234567890"]);
  });

  test("already-prefixed text longer than limit splits without cutting or doubling prefix", () => {
    const limit = 15;
    const prefix = "BOT-LONG:";
    const text = "BOT-LONG: hello world";
    const chunks = chunkWithPrefix(text, limit, "length", prefix, splitText);
    const sent = chunks.map((c) => applyReplyPrefix(c, prefix));
    expect(sent.length).toBeGreaterThan(1);
    for (const part of sent) {
      expect(part.startsWith("BOT-LONG: ")).toBe(true);
      expect(part.includes("BOT-LONG: BOT-LONG:")).toBe(false);
      expect(part.length).toBeLessThanOrEqual(limit);
    }
    // Every chunk is an exact substring in order, as server.ts's indexOf tracking expects.
    let end = 0;
    for (const c of chunks) {
      const idx = text.indexOf(c, end);
      expect(idx).toBeGreaterThanOrEqual(end);
      end = idx + c.length;
    }
  });
});

describe("prefixMediaContent", () => {
  const buf = Buffer.from("fixture");

  test("off returns content unchanged", () => {
    const img = { image: buf };
    expect(prefixMediaContent(img, "")).toBe(img);
  });

  test("adds prefix alone as caption to captionless image, video, and document", () => {
    expect(
      prefixMediaContent({ image: buf } as Record<string, unknown>, "AI:"),
    ).toEqual({
      image: buf,
      caption: "AI:",
    });
    expect(
      prefixMediaContent({ video: buf } as Record<string, unknown>, "AI:"),
    ).toEqual({
      video: buf,
      caption: "AI:",
    });
    expect(
      prefixMediaContent(
        { document: buf, fileName: "a.pdf" } as Record<string, unknown>,
        "AI:",
      ),
    ).toEqual({
      document: buf,
      fileName: "a.pdf",
      caption: "AI:",
    });
  });

  test("prefixes existing caption without doubling", () => {
    expect(prefixMediaContent({ image: buf, caption: "chart" }, "AI:")).toEqual(
      { image: buf, caption: "AI: chart" },
    );
    expect(
      prefixMediaContent({ image: buf, caption: "AI: chart" }, "AI:"),
    ).toEqual({ image: buf, caption: "AI: chart" });
  });

  test("leaves audio, voice notes, and stickers untouched", () => {
    const mp3 = { audio: buf, mimetype: "audio/mpeg" };
    const ptt = { audio: buf, mimetype: "audio/ogg; codecs=opus", ptt: true };
    const sticker = { sticker: buf };
    expect(prefixMediaContent(mp3, "AI:")).toEqual(mp3);
    expect("caption" in prefixMediaContent(mp3, "AI:")).toBe(false);
    expect(prefixMediaContent(ptt, "AI:")).toEqual(ptt);
    expect("caption" in prefixMediaContent(ptt, "AI:")).toBe(false);
    expect(prefixMediaContent(sticker, "AI:")).toEqual(sticker);
  });
});

describe("prefixPollQuestion", () => {
  test("prefixes non-empty string questions without doubling", () => {
    expect(prefixPollQuestion("Lunch?", "AI:")).toBe("AI: Lunch?");
    expect(prefixPollQuestion("AI: Lunch?", "AI:")).toBe("AI: Lunch?");
    expect(prefixPollQuestion("  Lunch?  ", "AI:")).toBe("AI: Lunch?");
  });

  test("passes empty or invalid values through unchanged for pollSpec validation", () => {
    expect(prefixPollQuestion("", "AI:")).toBe("");
    expect(prefixPollQuestion("   ", "AI:")).toBe("   ");
    expect(prefixPollQuestion(undefined, "AI:")).toBeUndefined();
    expect(prefixPollQuestion(123, "AI:")).toBe(123);
    expect(prefixPollQuestion("Lunch?", "")).toBe("Lunch?");
  });
});
