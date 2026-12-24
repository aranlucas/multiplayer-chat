import { z } from "zod";

/** JSON-compatible extension data retained for forward-compatible OpenCode events.
 * Undefined is allowed only for in-memory optional properties; JSON.stringify omits them.
 */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonRecord;

export interface JsonRecord {
  [key: string]: JsonValue | undefined;
}

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    jsonRecordSchema,
  ]),
);

export const jsonRecordSchema: z.ZodType<JsonRecord> = z.record(
  z.string(),
  jsonValueSchema.optional(),
);

/** Decode unknown extension values once, before event consumers access their fields. */
// This is the runtime decoder for external JSON extension data, not an application input contract.
export const parseJsonRecord = jsonRecordSchema.parse.bind(jsonRecordSchema);

/** Narrow an already validated value. Event consumers call this for every row on every streamed
 * token, so it must stay shallow; decode unknown data with `parseJsonRecord` instead.
 */
export function jsonRecord(value: JsonValue | undefined): JsonRecord {
  return value instanceof Object && !Array.isArray(value) ? value : {};
}
