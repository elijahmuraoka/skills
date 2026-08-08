// Public entrypoint for the agent paste adapter registry.
//
// Import side-effects: pulling this module triggers each adapter file to
// call `_registerAdapter` once at load. The order below is canonical and
// matters because `pickAdapter` is first-match-wins. Claude before
// Codex/Cursor because all three may report a node-version command after
// re-exec; Claude's detector is the most specific.
import "./claude.ts";
import "./hermes.ts";
import "./codex.ts";
import "./openclaw.ts";
import "./cursor.ts";

export { listAdapterNames, pickAdapter } from "./registry.ts";
export type { AgentPasteAdapter } from "./types.ts";
