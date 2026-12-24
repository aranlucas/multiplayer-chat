import { z } from "zod";
import { actorSchema } from "./protocol";

export const mobileTabSchema = z.enum(["transcript", "brief", "people", "queue"]);

export type MobileTab = z.infer<typeof mobileTabSchema>;

export const handoffParticipantSchema = actorSchema.omit({ color: true });

export type HandoffParticipant = z.infer<typeof handoffParticipantSchema>;

/** How far into the room's history someone has looked: an event number and the room's time. */
export const seenMarkSchema = z.object({ seq: z.number().int().nonnegative(), at: z.number() });

export type SeenMark = z.infer<typeof seenMarkSchema>;

export const handoffClientStateSchema = z.object({
  draft: z
    .string()
    .optional()
    .catch((): undefined => {}),
  selectedID: z
    .string()
    .optional()
    .catch((): undefined => {}),
  mobileTab: mobileTabSchema.optional().catch((): undefined => {}),
  // Optional: the preview and the room service can run different builds.
  seen: seenMarkSchema.optional().catch((): undefined => {}),
});

export type HandoffClientState = z.infer<typeof handoffClientStateSchema>;

export function validateHandoffClientState(
  value: HandoffClientState | undefined,
): HandoffClientState | undefined {
  if (!value) {
    return undefined;
  }

  const state = handoffClientStateSchema.parse(value);

  return {
    draft: state.draft?.slice(0, 8_000),
    selectedID: state.selectedID?.slice(0, 200),
    mobileTab: state.mobileTab ?? "transcript",
    seen: state.seen,
  };
}
