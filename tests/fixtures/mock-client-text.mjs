// Recall returns MOCK_RECALL_TEXT verbatim (tests build echo / unsafe-ID / key payloads).
export function createAutomemClient() {
  return {
    recall: async () => ({ text: process.env.MOCK_RECALL_TEXT || "" }),
    health: async () => ({ ok: true, status: 200 }),
  };
}
