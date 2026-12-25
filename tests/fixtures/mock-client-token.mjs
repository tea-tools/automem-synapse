// Records the token it was constructed with; returns one memory from recall.
import { writeFileSync } from "node:fs";

export function createAutomemClient(opts) {
  if (process.env.MOCK_TOKEN_OUT) writeFileSync(process.env.MOCK_TOKEN_OUT, String(opts.token));
  return {
    recall: async () => {
      if (process.env.MOCK_THROW_WITH_TOKEN) throw new Error("boom " + opts.token);
      return { text: "Found 1 memories:\n\n1. mock memory [t] score=0.5\n   ID: m1" };
    },
    health: async () => ({ ok: true, status: 200 }),
  };
}
