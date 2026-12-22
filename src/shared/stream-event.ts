import type { JsonRecord } from "./json-value";

// Timeline decisions reference the same part before and after completion or reconnect.
export function streamEventID(type: string, data: JsonRecord): string {
  const deltaType = type.replace(".ended", ".delta");

  return ["stream", deltaType, data.sessionID, data.assistantMessageID, data.ordinal ?? 0]
    .map(String)
    .join(":");
}
