import { Command } from "commander";
import { emitJson } from './formatters/json.js';
import { emitText } from './formatters/text.js';
import { handleSend } from './primitives/send.js';
import { handleStart, handleContinue, handleList } from './primitives/session.js';
import { handleParallel } from './primitives/parallel.js';
import { handleHealth } from './primitives/health.js';
import { handleDiscover } from './primitives/discover.js';
import { handleSetup } from './primitives/setup.js';
import { handleSetupMcp } from './primitives/setup_mcp.js';
import { handleTest } from './primitives/test.js';
import { handleDiagnose } from './primitives/diagnose.js';
import { handleStatus } from './primitives/status.js';
import { handleLogs } from './primitives/logs.js';
import { handleInfo } from './primitives/info.js';
import { handleUninstall } from './primitives/uninstall.js';
import { handleUpdate } from './primitives/update.js';
import { handleAdoptSessions } from './primitives/adopt.js';
import { handleReadTranscript } from './primitives/read_transcript.js';
import { sweepStaleTempFiles, isShuttingDown } from './subprocess.js';

function formatChoice(opts: { format?: string }): "json" | "text" {
  if (opts.format === "json") return "json";
  if (opts.format === "text") return "text";
  return process.stdout.isTTY ? "text" : "json";
}

function emit(payload: Parameters<typeof emitJson>[0], format: "json" | "text"): void {
  if (format === "json") emitJson(payload);
  else emitText(payload);
}

// Wrapper around process.exit that yields to the signal handler if a
// SIGINT/SIGTERM has already arrived. Without this guard, any in-flight
// `await handleX(opts)` whose subprocess just got killed would resolve and
// race the signal handler's deferred exit, causing the parent to exit with
// the natural completion code instead of 130/143.
function exitWith(code: number): void {
  if (isShuttingDown()) {
    // The signal handler will call process.exit() with the right code
    // after its cleanup sequence completes. Stay quiet.
    return;
  }
  process.exit(code);
}

async function main(): Promise<void> {
  // Best-effort cleanup of stale agent-comms-* tmp files from prior crashed runs.
  // Catches SIGKILL / parent-crash leaks the in-process signal handler can't.
  // Probabilistic gate (~10%) so we don't readdir(tmpdir) on every CLI call —
  // amortized cost stays low; stale files still GC within a handful of runs.
  if (Math.random() < 0.1) sweepStaleTempFiles();

  const program = new Command();
  program.name("agent-comms").description("Cross-agent communication").version("0.1.0");
  program.option("--format <fmt>", "Output format: json or text", undefined);

  program.command("send")
    .option("--agent <name>", "Target agent (required unless --name resolves to a live tmux session)")
    .option("--name <name>", "Route to a named session (live tmux REPL or agent-comms session row)")
    .requiredOption("--message <text>")
    .option("--timeout <seconds>", "Override timeout", (v) => parseInt(v, 10))
    .action(async (opts) => { const r = await handleSend(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("start-session")
    .requiredOption("--agent <name>")
    .requiredOption("--name <name>")
    .requiredOption("--message <text>")
    .option("--timeout <seconds>", "Override timeout", (v) => parseInt(v, 10))
    .option("--cwd <path>", "Override working directory for this session (persists for continue-session)")
    .action(async (opts) => { const r = await handleStart(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("continue-session")
    .requiredOption("--name <name>")
    .requiredOption("--message <text>")
    .option("--timeout <seconds>", "Override timeout", (v) => parseInt(v, 10))
    .action(async (opts) => { const r = await handleContinue(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("list-sessions")
    .option("--agent <name>")
    .option("--all")
    .option("--match <substring>", "Filter by case-insensitive substring of name or metadata (label, routing_key)")
    .action((opts) => { const r = handleList(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("adopt-sessions")
    .description("Backfill agent-comms state.db with sessions that already exist in each agent's native session store")
    .option("--agent <name>", "Only adopt from a specific agent (default: all supported)")
    .option("--openclaw-agent <name>", "OpenClaw agent slug to read from (default: main)")
    .action(async (opts) => { const r = await handleAdoptSessions(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("send-parallel")
    .requiredOption("--agents <csv>")
    .requiredOption("--message <text>")
    .option("--timeout <seconds>", "Override timeout", (v) => parseInt(v, 10))
    .action(async (opts) => { const r = await handleParallel(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("health")
    .option("--deep")
    .option("--dry-run")
    .option("--agent <name>")
    .action(async (opts) => { const r = await handleHealth(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("discover")
    .action(async () => { const r = await handleDiscover(); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("setup")
    .option("--with-mcp", "Note that MCP setup should follow (does not auto-configure)")
    .action(async (opts) => { const r = await handleSetup(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("setup-mcp")
    .option("--dry-run")
    .option("--target <name>")
    .option("--yes", "Confirm even if running inside a target harness")
    .action(async (opts) => { const r = await handleSetupMcp(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("test")
    .action(async () => { const r = await handleTest({}); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("diagnose")
    .option("--agent <name>")
    .action(async (opts) => { const r = await handleDiagnose(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("status")
    .action(() => { const r = handleStatus(); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("logs")
    .option("--agent <name>")
    .option("--errors")
    .option("--limit <n>", "", (v) => parseInt(v, 10))
    .option("--tail")
    .action(async (opts) => { const r = await handleLogs(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("info")
    .action(() => { const r = handleInfo(); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("uninstall")
    .option("--force")
    .action((opts) => { const r = handleUninstall(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("read-transcript")
    .description("Read recent turns from an adopted session's canonical transcript file")
    .requiredOption("--name <name>", "agent-comms session name (from list-sessions)")
    .option("--tail <n>", "Return only the last N turns (default 10)", (v) => parseInt(v, 10))
    .action(async (opts) => { const r = await handleReadTranscript(opts); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  program.command("update")
    .action(() => { const r = handleUpdate({}); emit(r.payload, formatChoice(program.opts())); exitWith(r.code); });

  await program.parseAsync(process.argv);
}

main().catch((e) => {
  const msg = String(e);
  process.stderr.write(`agent-comms fatal: ${msg}\n`);
  // Common first-run failures get a remediation hint.
  if (msg.includes("EACCES") || msg.includes("EPERM")) {
    process.stderr.write(`  Hint: permission denied. Check ownership of ~/.agent-comms/ — run \`ls -la ~/.agent-comms/\`.\n`);
    process.stderr.write(`  Or set AGENT_COMMS_STATE_DIR to a writable directory.\n`);
  } else if (msg.includes("ENOENT") && msg.includes("registry.yaml")) {
    process.stderr.write(`  Hint: registry template missing. The skill's installation may be incomplete — re-run \`tomoji update\`.\n`);
  } else if (msg.includes("Cannot find module") || msg.includes("Cannot resolve module")) {
    process.stderr.write(`  Hint: dependencies not installed. Run \`cd skills/agent-comms && bun install\`.\n`);
  }
  process.exit(1);
});
