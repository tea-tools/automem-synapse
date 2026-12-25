// Records the dedupe query to MOCK_QUERY_OUT. MOCK_SCORE sets the hit score (default 0: no duplicate).
import { writeFileSync } from "node:fs";
export function createAutomemClient() {
  return {
    recall: async (query) => {
      if (process.env.MOCK_QUERY_OUT) writeFileSync(process.env.MOCK_QUERY_OUT, String(query));
      return { text: `Found 1 memories:\n\n1. mock memory [t] score=${process.env.MOCK_SCORE || 0}\n   ID: m1` };
    },
    health: async () => ({ ok: true, status: 200 }),
  };
}
