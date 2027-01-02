// New in the evhg/whatsapp-channel fork. Unit tests for lib/roles.ts.

import { describe, expect, test } from "bun:test";
import {
  resolveRole,
  roleMeta,
  rolesEnabled,
  rolesInstructions,
  rolesNote,
  type RoleAccess,
} from "./roles";

const GROUP = "120363000000000001@g.us";
const OTHER_GROUP = "120363000000000002@g.us";
const OWNER = "15550000001@s.whatsapp.net";
const OWNER_LID = "277770000001@lid";
const MEMBER = "15550002222@s.whatsapp.net";
const GROUP_MEMBER = "15550003333@s.whatsapp.net";
const STRANGER = "15550004444@s.whatsapp.net";

const lidMap: Record<string, string> = { [OWNER_LID]: OWNER };
const key = (jid: string) => (jid ? (lidMap[jid] ?? jid) : "");
const isAllowed = (jid: string, list: string[]) => {
  const k = key(jid);
  return !!k && list.some((e) => key(e) === k);
};

describe("WHATSAPP_ROLES parsing, note, and instructions", () => {
  test("only exact 1 enables it", () => {
    expect(rolesEnabled("1")).toBe(true);
    expect(rolesEnabled(" 1 ")).toBe(true);
    for (const raw of [undefined, "", " ", "0", "true", "yes", "11"]) {
      expect(rolesEnabled(raw)).toBe(false);
    }
  });

  test("startup note is undefined when unset/blank, names var when set", () => {
    expect(rolesNote(undefined)).toBeUndefined();
    expect(rolesNote("  ")).toBeUndefined();
    expect(rolesNote("1")).toContain("WHATSAPP_ROLES=1");
    expect(rolesNote("0")).toContain("WHATSAPP_ROLES");
    expect(rolesNote("true")).toContain("not 1");
  });

  test("instructions add one paragraph only when enabled", () => {
    expect(rolesInstructions(false)).toEqual([]);
    const lines = rolesInstructions(true);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("");
    expect(lines[1]).toContain("role");
    expect(lines[1]).toContain("id");
  });
});

describe("resolveRole", () => {
  const access: RoleAccess = {
    owner: OWNER,
    ownerExplicit: true,
    allowFrom: [OWNER, MEMBER],
    groups: {
      [GROUP]: { allowFrom: [GROUP_MEMBER] },
      [OTHER_GROUP]: { allowFrom: [] },
    },
  };

  test("fromMe is always owner, even if access.owner is absent or different", () => {
    expect(
      resolveRole(
        { senderJid: STRANGER, chatId: GROUP, fromMe: true },
        { allowFrom: [], groups: {} },
        isAllowed,
      ),
    ).toBe("owner");
  });

  test("access.owner matches by phone id and by mapped @lid", () => {
    expect(
      resolveRole({ senderJid: OWNER, chatId: GROUP }, access, isAllowed),
    ).toBe("owner");
    expect(
      resolveRole({ senderJid: OWNER_LID, chatId: GROUP }, access, isAllowed),
    ).toBe("owner");
    expect(
      resolveRole({ senderJid: OWNER, chatId: OWNER }, access, isAllowed),
    ).toBe("owner");
  });

  test("allowFrom or that group's allowFrom yields member", () => {
    expect(
      resolveRole({ senderJid: MEMBER, chatId: GROUP }, access, isAllowed),
    ).toBe("member");
    expect(
      resolveRole(
        { senderJid: GROUP_MEMBER, chatId: GROUP },
        access,
        isAllowed,
      ),
    ).toBe("member");
  });

  test("another group's allowFrom does not make a sender member in this group", () => {
    expect(
      resolveRole(
        { senderJid: GROUP_MEMBER, chatId: OTHER_GROUP },
        access,
        isAllowed,
      ),
    ).toBe("unknown");
  });

  test("everyone else (including an open group's unlisted participant) is unknown", () => {
    expect(
      resolveRole(
        { senderJid: STRANGER, chatId: OTHER_GROUP },
        access,
        isAllowed,
      ),
    ).toBe("unknown");
  });

  test("an owner the server stamped by itself is a member, not the owner", () => {
    for (const ownerExplicit of [undefined, false]) {
      const stamped = { ...access, ownerExplicit };
      expect(
        resolveRole({ senderJid: OWNER, chatId: GROUP }, stamped, isAllowed),
      ).toBe("member");
      expect(
        resolveRole(
          { senderJid: OWNER_LID, chatId: OWNER },
          stamped,
          isAllowed,
        ),
      ).toBe("member");
    }
  });

  test("an explicit owner taken off the allowlist is no longer the owner", () => {
    const removed = { ...access, allowFrom: [MEMBER] };
    expect(
      resolveRole({ senderJid: OWNER, chatId: GROUP }, removed, isAllowed),
    ).toBe("unknown");
    // Listed for one group only: a member there, still not the owner.
    const groupOnly = {
      ...removed,
      groups: { [GROUP]: { allowFrom: [OWNER] } },
    };
    expect(
      resolveRole({ senderJid: OWNER, chatId: GROUP }, groupOnly, isAllowed),
    ).toBe("member");
  });

  test("the linked account's own messages are the owner's without an explicit owner", () => {
    expect(
      resolveRole(
        { senderJid: OWNER, chatId: GROUP, fromMe: true },
        { ...access, ownerExplicit: undefined, allowFrom: [] },
        isAllowed,
      ),
    ).toBe("owner");
  });

  test("empty access.owner matches nobody", () => {
    expect(
      resolveRole(
        { senderJid: "", chatId: GROUP },
        { owner: "", ownerExplicit: true, allowFrom: [""], groups: {} },
        isAllowed,
      ),
    ).toBe("unknown");
  });
});

describe("roleMeta", () => {
  test("returns empty object when disabled without calling resolver", () => {
    let called = false;
    const m = roleMeta(false, () => {
      called = true;
      return "owner";
    });
    expect(m).toEqual({});
    expect("role" in m).toBe(false);
    expect(called).toBe(false);
  });

  test("returns { role } when enabled", () => {
    expect(roleMeta(true, () => "member")).toEqual({ role: "member" });
  });
});
