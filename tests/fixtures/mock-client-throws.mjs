export function createAutomemClient() {
  return {
    recall: async () => { throw new Error(process.env.MOCK_THROW_MSG || "network down"); },
    health: async () => ({ ok: false, status: 0 }),
  };
}
