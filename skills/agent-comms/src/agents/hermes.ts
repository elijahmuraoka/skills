import { _registerAdapter } from "./registry.ts";
import type { AgentPasteAdapter } from "./types.ts";

const HERMES_WELCOME = /Welcome to Hermes Agent!/;
const HERMES_RESPONSE_HEADER = /╭─\s*⚕ Hermes/;
const HERMES_STATUS = /⚕ gpt-[\w.]+/;

function isPythonCommand(cmd: string): boolean {
  return /^python(?:3(?:\.\d+)?)?$/.test(cmd);
}

function isHermes(cmd: string | null, captureSample: string): boolean {
  if (!cmd) return false;
  if (cmd === "hermes") return true;
  if (
    isPythonCommand(cmd) &&
    (HERMES_WELCOME.test(captureSample) ||
      HERMES_RESPONSE_HEADER.test(captureSample) ||
      HERMES_STATUS.test(captureSample))
  ) {
    return true;
  }
  return false;
}

function isTuiChrome(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[─╭╰│╮╯]+$/.test(trimmed)) return true;
  if (/^Initializing agent\.\.\.$/.test(trimmed)) return true;
  if (/^❯$/.test(trimmed)) return true;
  if (/^⚕ gpt-[\w.]+/.test(trimmed)) return true;
  return false;
}

function trimOuterEmpty(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start++;
  while (end > start && lines[end - 1].trim() === "") end--;
  return lines.slice(start, end);
}

function stripCommonIndent(lines: string[]): string[] {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return lines;
  const minIndent = Math.min(...nonEmpty.map((line) => line.match(/^ */)?.[0].length ?? 0));
  if (minIndent === 0) return lines;
  return lines.map((line) => line.startsWith(" ".repeat(minIndent)) ? line.slice(minIndent) : line);
}

function normalizeHermesBody(lines: string[]): string[] {
  return trimOuterEmpty(stripCommonIndent(trimOuterEmpty(lines)));
}

function stripPromptEcho(lines: string[], message: string): string[] {
  const messageLines = message
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (messageLines.length === 0) return lines;

  const firstIdx = lines.findIndex((line) => line.includes(messageLines[0]) || line.trim() === messageLines[0]);
  if (firstIdx === -1) return lines;

  let lastIdx = firstIdx;
  for (let messageIdx = 1; messageIdx < messageLines.length; messageIdx++) {
    const nextIdx = lines.findIndex((line, lineIdx) => (
      lineIdx > lastIdx &&
      (line.includes(messageLines[messageIdx]) || line.trim() === messageLines[messageIdx])
    ));
    if (nextIdx === -1) return lines;
    lastIdx = nextIdx;
  }
  return lines.slice(lastIdx + 1);
}

function stripHermesEcho(newLines: string[], message: string): string[] {
  const afterEcho = stripPromptEcho(newLines, message);

  const boxStart = afterEcho.findIndex((line) => HERMES_RESPONSE_HEADER.test(line));
  if (boxStart !== -1) {
    const boxEnd = afterEcho.findIndex((line, idx) => idx > boxStart && line.trim().startsWith("╰"));
    if (boxEnd !== -1) {
      return normalizeHermesBody(afterEcho.slice(boxStart + 1, boxEnd));
    }
  }

  return normalizeHermesBody(afterEcho.filter((line) => !isTuiChrome(line)));
}

export const hermesAdapter: AgentPasteAdapter = {
  name: "hermes",
  detect: isHermes,
  readyMarker: /(?:^❯$|⚕ gpt-[\w.]+.*⏲)/m,
  doneStableMs: 5000,
  stripEcho: stripHermesEcho,
};

_registerAdapter(hermesAdapter);
