// WHATSAPP_AUTO_TYPING=0: no "typing…" unless the agent asks for it. Added by
// the evhg/whatsapp-channel fork.
//
// By default the server shows "typing…" in a chat as soon as it picks up a
// message from it (lib/presence.ts). WHATSAPP_TYPING_MAX_MINUTES=0 stops the
// kept-up indicator but still sends one update per message. On an account
// that is also a person's own number, every message in a busy group then
// shows that person as typing. This switch turns off everything the server
// sends by itself for an incoming message or poll vote; the set_presence
// tool, and "recording audio…" while a reply uploads a voice note, are
// untouched.

// On unless WHATSAPP_AUTO_TYPING=0: an update must not take away an indicator
// people already rely on, so only the exact value turns it off.
export function autoTypingEnabled(raw: string | undefined): boolean {
  return raw?.trim() !== "0";
}

/** The line for diag.log when the variable is set, so an unattended host
 *  shows which way it was read. Undefined when it is unset. */
export function autoTypingNote(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (!autoTypingEnabled(raw))
    return 'WHATSAPP_AUTO_TYPING=0: no automatic "typing…" for incoming messages; set_presence still works';
  if (raw.trim() === "1") return undefined;
  return `WHATSAPP_AUTO_TYPING=${JSON.stringify(raw)} is not 0; automatic "typing…" stays on`;
}
