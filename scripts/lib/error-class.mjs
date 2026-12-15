// Fixed error classes for logs and status (#17). Error text can echo memory content or a
// token of any length, so no part of it is ever logged: only one of these fixed strings.
const KNOWN = /^(timeout|network|other|gate-error|http-[45]\d\d)$/;

export function classifyError(raw, fallback = "other") {
  if (raw === undefined || raw === null) return undefined; // e.g. an abort with no error text
  const t = String(raw);
  if (KNOWN.test(t)) return t; // already classified (status re-reads new log lines)
  if (/timed? ?out|ETIMEDOUT|abort/i.test(t)) return "timeout";
  // Network before HTTP so a port such as :443 in a connect error isn't read as a status.
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed/i.test(t)) return "network";
  // Standalone status: skips "-32603", "host:443", "503.2" and "512ms"; allows `"status":503`.
  const h = t.match(/(?<![\w.-]|\w:)[45]\d\d(?!\w|\.\d)/);
  if (h) return "http-" + h[0];
  return fallback;
}
