// Test fixture, never loaded by the plugin itself. Preloaded into a server.ts
// that scripts/fake-wa-test-helpers.ts spawns (`bun --preload`), it swaps the
// Baileys package for scripts/fake-wa-socket.ts, so the real server runs its
// whole linked-device path against a socket the test drives: no network, no
// WhatsApp account, no login.

import { plugin } from "bun";
import { join } from "node:path";

const fake = join(import.meta.dir, "fake-wa-socket.ts");

plugin({
  name: "fake-wa-socket",
  setup(build) {
    // The fake reaches the real package by a relative path, so this bare
    // specifier is only ever seen from server.ts and lib/.
    build.onResolve({ filter: /^@whiskeysockets\/baileys$/ }, () => ({
      path: fake,
    }));
  },
});
