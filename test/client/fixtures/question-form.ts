import type { TimelineEvent } from "@/shared/protocol";

/** An OpenCode question form with one multi-select field that accepts a custom answer. */
export const questionFormEvent: TimelineEvent = {
  seq: 2,
  id: "question",
  kind: "opencode",
  createdAt: 2,
  payload: {
    type: "raw",
    event: {
      type: "form.created",
      data: {
        form: {
          id: "frm_1",
          sessionID: "ses_1",
          title: "Questions",
          metadata: { kind: "question" },
          fields: [
            {
              key: "q0",
              title: "README updates",
              description: "What specific changes would you like made to the README?",
              type: "multiselect",
              options: [
                {
                  value: "Document API/protocol",
                  label: "Document API/protocol",
                  description: "Add WebSocket protocol details",
                },
              ],
              custom: true,
            },
          ],
        },
      },
    },
  },
};
