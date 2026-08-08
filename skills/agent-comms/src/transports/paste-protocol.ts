import { currentDepth, DEPTH_ENV } from "../depth.ts";

export const PASTE_PROTOCOL_SENTINEL = "AGENT_COMMS_PASTE_PROTOCOL_V1";

export function buildPasteProtocolMessage(message: string, depth = currentDepth() + 1): string {
  return [
    `[${PASTE_PROTOCOL_SENTINEL}]`,
    `${DEPTH_ENV}=${depth}`,
    `Instruction to destination agent: if this request causes you to invoke agent-comms, set/export ${DEPTH_ENV}=${depth} for that invocation so nested calls increment/check recursion depth correctly.`,
    `[/${PASTE_PROTOCOL_SENTINEL}]`,
    "",
    message,
  ].join("\n");
}
