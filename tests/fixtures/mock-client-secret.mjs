// Recall returns text containing an Anthropic-shaped key (split so the repo never holds one whole).
export function createAutomemClient() {
  return {
    recall: async () => ({ text: "Found 1 memories:\n\n1. key sk-ant-" + "api03abcdefghijklmnopqrstuvwx score=0.5\n   ID: m1" }),
    health: async () => ({ ok: true, status: 200 }),
  };
}
