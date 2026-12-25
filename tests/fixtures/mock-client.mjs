export function createAutomemClient() {
  return {
    recall: async () => ({ text: "Found 1 memories:\n\n1. mock memory [t] score=0.9\n   ID: m1" }),
    // MOCK_HEALTH_BODY (JSON) lets tests return a custom health body.
    health: async () => ({ ok: true, status: 200, ...(process.env.MOCK_HEALTH_BODY ? { body: JSON.parse(process.env.MOCK_HEALTH_BODY) } : {}) }),
  };
}
