import { redactSecrets, redactDeep, isSafeId, scanForSecrets, UNTERMINATED, AMBIGUOUS } from "./secret-scan.mjs";
// parseSearchResults ported from pi-automem-bridge/src/recall.ts
const KNOWN_TYPES = new Set(["Decision", "Pattern", "Preference", "Style", "Habit", "Insight", "Context"]);

// Recall text is injected into the model's context, so secrets that reached the store by
// another route are redacted on the way out, and every exact occurrence of the resolved
// token (`token`, when known) becomes [redacted:token]. A memory with an unterminated private
// key (`fatal`) cannot be cleaned reliably, so it is dropped whole. An ID is kept only if it
// is safe to print, log and cache (isSafeId); otherwise it becomes "".
function sanitizeMemory(mem, token) {
  const acc = { kinds: [], count: 0, fatal: null, token };
  const clean = (v) => redactDeep(String(v), acc);
  const id = typeof mem.id === "number" && Number.isFinite(mem.id) ? String(mem.id) : mem.id;
  const out = { ...mem, id: isSafeId(id, token) ? id : "", type: clean(mem.type), content: clean(mem.content), tags: mem.tags.map(clean) };
  return acc.fatal ? null : out;
}

export function parseSearchResults(raw, token) {
  return parseRecall(raw, token).memories;
}

// { memories, withheld, structured }: withheld counts records dropped as unsafe; structured
// says the response was JSON (decoded and sanitized per record, never regexed as wire text).
export function parseRecall(raw, token) {
  const { records, withheld, structured } = parseRaw(raw, token);
  const memories = [];
  let dropped = withheld;
  for (const r of records) { const m = sanitizeMemory(r, token); if (m) memories.push(m); else dropped++; }
  return { memories, withheld: dropped, structured };
}

function parseRaw(raw, token) {
  if (!raw || !raw.trim()) return { records: [], withheld: 0, structured: false };
  let parsed, structured = false;
  try { parsed = JSON.parse(raw); structured = true; } catch { /* not JSON */ }
  if (structured && Array.isArray(parsed)) {
    const records = parsed.filter((it) => it && typeof it === "object").map((it) => ({
      id: it.id || it.memory_id || "",
      type: String(it.type || it.memory_type || "Context"),
      content: String(it.content || it.text || ""),
      tags: Array.isArray(it.tags) ? it.tags.map(String) : [],
      score: it.score ?? it.similarity ?? undefined,
    }));
    return { records, withheld: 0, structured };
  }
  if (structured) {
    // Any other JSON shape: decode and scrub every string, then treat the clean
    // re-serialization as plain text. Regexing the wire form would miss \"-escaped values.
    // redactDeep keeps object keys, so an unsafe decoded key withholds the whole result.
    const acc = { kinds: [], count: 0, fatal: null, token };
    if (hasUnsafeKey(parsed, token)) return { records: [], withheld: 1, structured };
    const clean = redactDeep(parsed, acc);
    if (acc.fatal) return { records: [], withheld: 1, structured };
    raw = typeof clean === "string" ? clean : JSON.stringify(clean);
  }

  // Redact the whole text before any splitting: a multi-line secret must not be cut in two.
  // An unterminated key header carries its own label, so the record that held it is known.
  const r = redactSecrets(raw, token);
  const isFound = /^Found\s+\d+\s+memories:/i.test(r.text.trim());
  // Unstructured: its body lines cannot be told apart. Ambiguous overlap: the unclaimed value
  // may run across record lines, so no record of this result is trusted.
  if (r.fatal && (!isFound || r.text.includes(AMBIGUOUS))) return { records: [], withheld: 1, structured };
  const text = r.text;

  if (isFound) {
    const memories = [];
    let withheld = 0;
    const lines = text.split("\n");
    let current = [];
    const flush = () => {
      if (current.length === 0) return;
      const raw = current.join("\n").trim();
      if (!raw) return;
      // A key body is base64, which can never start a "N. " record line, so it stays in its
      // header's record: drop that record whole.
      if (r.fatal && raw.includes(UNTERMINATED)) { withheld++; return; }
      const idMatch = raw.match(/(?:^|\n)ID:\s*([^\s]+)/i);
      const scoreMatch = raw.match(/\bscore=([0-9.]+)/i);
      const firstLine = raw.split("\n")[0] || raw;
      const content = stripScore(firstLine.replace(/^\d+\.\s*/, "")).trim();
      const tagAt = trailingTagStart(content);
      const tags = tagAt >= 0 ? content.slice(tagAt + 1, -1).split(",").map((t) => t.trim()).filter(Boolean) : [];
      let clean = tagAt >= 0 ? content.slice(0, tagAt).trim() : content;
      const typePrefix = clean.match(/^\[([A-Za-z]+)\]\s*/);
      const detectedType = typePrefix && KNOWN_TYPES.has(typePrefix[1]) ? typePrefix[1] : "Context";
      if (typePrefix && KNOWN_TYPES.has(typePrefix[1])) clean = clean.slice(typePrefix[0].length);
      memories.push({ id: idMatch ? idMatch[1] : "", type: detectedType, content: clean, tags, score: scoreMatch ? Number(scoreMatch[1]) : undefined });
    };
    for (const line of lines) {
      if (/^\d+\.\s+/.test(line.trim())) { flush(); current = [line.trim()]; }
      else if (current.length > 0) current.push(line.trim());
    }
    flush();
    return { records: memories, withheld, structured };
  }
  return { records: text.split("\n").filter((l) => l.trim()).map((l) => ({ id: "", type: "Context", content: l.trim(), tags: [] })), withheld: 0, structured };
}

// Bounded scans in place of /\s+score=[0-9.]+\s*$/ and /\[(?!redacted:)([^\]]+)\]\s*$/,
// which restarted at every space / "[" and rescanned the rest of the line (quadratic).
function stripScore(line) {
  const s = line.trimEnd();
  const i = s.toLowerCase().lastIndexOf("score=");
  return i > 0 && /\s/.test(s[i - 1]) && /^[0-9.]+$/.test(s.slice(i + 6)) ? s.slice(0, i).trimEnd() : line;
}
// Index of the "[" opening a trailing "[tags]" (content already trimmed), or -1: the leftmost
// "[" after the last inner "]" that leaves a non-empty body and doesn't open "[redacted:".
function trailingTagStart(content) {
  if (!content.endsWith("]")) return -1;
  const floor = content.lastIndexOf("]", content.length - 2);
  for (let i = content.indexOf("[", floor + 1); i >= 0 && i < content.length - 2; i = content.indexOf("[", i + 1)) {
    if (!content.startsWith("redacted:", i + 1)) return i;
  }
  return -1;
}
function hasUnsafeKey(v, token) {
  if (Array.isArray(v)) return v.some((x) => hasUnsafeKey(x, token));
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => scanForSecrets(k).length > 0 || (token && k.includes(token)) || hasUnsafeKey(x, token));
  return false;
}

function truncateToBytes(value, maxBytes) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let lo = 0, hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) lo = mid; else hi = mid - 1;
  }
  return value.slice(0, lo);
}

export function formatMemoriesForContext(memories, maxBytes) {
  const lines = [];
  let bytes = 0, overflowed = false;
  for (const mem of memories) {
    const tagStr = mem.tags.length ? " (" + mem.tags.join(", ") + ")" : "";
    const entry = "[" + mem.type + "] " + mem.content + tagStr;
    const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
    if (bytes + entryBytes > maxBytes && lines.length > 0) break;
    if (lines.length === 0 && entryBytes > maxBytes) { lines.push(truncateToBytes(entry, maxBytes)); overflowed = true; break; }
    lines.push(entry); bytes += entryBytes;
  }
  return { text: lines.join("\n"), included: lines.length, overflowed };
}

function dedupe(memories, all, seen) {
  for (const mem of memories) {
    if (mem.id && !seen.has(mem.id)) { seen.add(mem.id); all.push(mem); }
    else if (!mem.id) {
      const key = "content:" + mem.content.slice(0, 80);
      if (!seen.has(key)) { seen.add(key); all.push(mem); }
    }
  }
}

// client: { recall(query, opts) => Promise<{ text }> }
// token: the resolved bearer token, stripped from results (see sanitizeMemory).
export async function startupRecall(client, config, section = config.startupRecall, token) {
  const sc = section;
  if (!sc?.enabled) return { text: "", count: 0, truncated: false, ids: [] };
  const all = [], seen = new Set();
  // Independent queries run concurrently; results are deduped in original query order
  // so the highest-priority query still wins on collisions.
  const settled = await Promise.allSettled(
    sc.queries.map((query) => client.recall(query, { limit: sc.limit, tags: sc.tags, tagMode: sc.tagMode })),
  );
  for (const r of settled) {
    if (r.status === "fulfilled") dedupe(parseSearchResults(r.value.text, token), all, seen);
  }
  const { text, included, overflowed } = formatMemoriesForContext(all, sc.maxBytes);
  return { text, count: all.length, truncated: included < all.length || overflowed, ids: all.slice(0, included).map((m) => m.id).filter(Boolean) };
}

export async function turnRecall(client, prompt, project, config, excludeIds = new Set(), token) {
  const tc = config.turnRecall;
  if (!tc?.enabled) return { text: "", count: 0, truncated: false, ids: [] };
  // The prompt leaves the machine here: a pasted secret is redacted first, or nothing is sent.
  const safe = redactSecrets(prompt, token);
  if (safe.fatal) return { text: "", count: 0, truncated: false, ids: [] };
  const query = project?.projectLabel ? safe.text + " " + project.projectLabel : safe.text;
  const tags = project?.projectTag ? [project.projectTag.trim().toLowerCase()] : undefined;
  const rc = (project?.projectTag && config.projectOverrides?.[project.projectTag])
    ? { ...tc, ...config.projectOverrides[project.projectTag] } : tc;
  if (!rc.enabled) return { text: "", count: 0, truncated: false, ids: [] };
  let memories = [];
  try {
    const { text } = await client.recall(query, {
      limit: rc.limit, tags, tagMode: "any", contextTypes: rc.contextTypes,
      expandRelations: rc.expandRelations, expandEntities: rc.expandEntities,
    });
    memories = parseSearchResults(text, token).filter((m) => !m.id || !excludeIds.has(m.id));
  } catch { return { text: "", count: 0, truncated: false, ids: [] }; }
  const { text, included, overflowed } = formatMemoriesForContext(memories, rc.maxBytes);
  return { text, count: memories.length, truncated: included < memories.length || overflowed, ids: memories.slice(0, included).map((m) => m.id).filter(Boolean) };
}
