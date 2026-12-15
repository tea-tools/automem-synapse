import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyError } from "../scripts/lib/error-class.mjs";

test("fixed classes", () => {
  for (const [raw, want] of [
    ["request timed out", "timeout"], ["ETIMEDOUT", "timeout"], ["The operation was aborted", "timeout"], ["Timeout after 7000ms", "timeout"],
    ["MCP error -32603: upstream returned 503", "http-503"], ["HTTP 401 Unauthorized", "http-401"], ["status 200 ok", "other"],
    ['{"status":503}', "http-503"], ["upstream returned 503.", "http-503"], ["failed after 512ms", "other"],
    ["MCP error -32603", "other"], ["v503.2 build", "other"], ["host:443 refused", "other"],
    ["connect ECONNREFUSED 127.0.0.1:443", "network"], ["getaddrinfo ENOTFOUND host", "network"], ["TypeError: fetch failed", "network"],
    ["Chose X over Y because the schema is simpler", "other"], ["", "other"],
  ]) assert.equal(classifyError(raw), want, raw);
});

test("already-classified values pass through; nullish stays undefined; fallback applies", () => {
  for (const c of ["timeout", "network", "other", "gate-error", "http-503", "backoff"]) assert.equal(classifyError(c), c === "backoff" ? "other" : c);
  assert.equal(classifyError(undefined), undefined);
  assert.equal(classifyError(null), undefined);
  assert.equal(classifyError("Unexpected token o in JSON", "gate-error"), "gate-error");
});
