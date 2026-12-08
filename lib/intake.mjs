// intake.mjs — getting raw material in: add/fetch, hashing, near-duplicate fingerprints, secret masking,
// the inbox lifecycle (new → processing → pending | needs_rule | failed → trashed) and the trash.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PsiError, config, credential, isHeadless } from './config.mjs';
import { makeContext, normalize } from './adapters.mjs';
import {
  allocate, appendLog, atomicWrite, now, readIndex, readStore, sha256, storeFile, today, transact, withLock,
} from './store.mjs';

// ── secrets ─────────────────────────────────────────────────────────────────────────────────
const PLACEHOLDER = /^(<[^>]*>|\$\{?[A-Z_][A-Z0-9_]*\}?|x{3,}|\*{3,}|changeme|example|placeholder|redacted|dummy|test|password|secret|none|null|true|false|process\.env\..*|os\.environ.*|env\(.*)$/i;
const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
  ['stripe-key', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{32,}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ['bearer-token', /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/g, 1],
  ['url-credentials', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@/gi, 1],
  ['credential-assignment', /\b[\w-]*?(?:password|passwd|pwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',;]{8,})/gi, 1],
];
const MASK = (type) => `[SECRET masked: ${type}]`;

/** Find secrets: [{type, start, end}] over the exact spans to mask (the value only, for assignments). */
export function findSecrets(text) {
  const hits = [];
  for (const [type, re, group] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const value = group ? m[group] : m[0];
      if (group && (PLACEHOLDER.test(value) || value.startsWith('[SECRET'))) continue;
      const start = m.index + (group ? m[0].lastIndexOf(value) : 0);
      hits.push({ type, start, end: start + value.length });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const h of hits) if (!out.length || h.start >= out[out.length - 1].end) out.push(h);
  return out;
}

export function maskSecrets(text) {
  const hits = findSecrets(text);
  let s = text;
  for (const h of [...hits].reverse()) s = s.slice(0, h.start) + MASK(h.type) + s.slice(h.end);
  const counts = {};
  for (const h of hits) counts[h.type] = (counts[h.type] ?? 0) + 1;
  return { text: s, secrets: Object.entries(counts).map(([type, count]) => ({ type, count })) };
}

// ── near-duplicate fingerprint (64-bit simhash over word 3-shingles) ────────────────────────
const MASK64 = (1n << 64n) - 1n;
function fnv64(s) {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i += 1) { h ^= BigInt(s.charCodeAt(i)); h = (h * 0x100000001b3n) & MASK64; }
  return h;
}
export function simhash(text) {
  const words = String(text).toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  if (words.length < 3) return null;
  const v = new Array(64).fill(0);
  for (let i = 0; i + 2 < words.length; i += 1) {
    const h = fnv64(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    for (let b = 0; b < 64; b += 1) v[b] += (h >> BigInt(b)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let b = 0; b < 64; b += 1) if (v[b] > 0) out |= 1n << BigInt(b);
  return out.toString(16).padStart(16, '0');
}
/** Near-duplicate threshold in bits: one changed value in a short file moves 0-4 bits; unrelated inputs differ by 25+. */
export const NEAR = 6;
export function hamming(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`); let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

// ── inbox ───────────────────────────────────────────────────────────────────────────────────
export const itemDir = (p, item) => join(p.dir, 'inbox', item);
export function readMeta(p, item) {
  const f = join(itemDir(p, item), 'meta.json');
  if (!existsSync(f)) throw new PsiError(`unknown inbox item ${item}`, 1, 'psi inbox');
  return JSON.parse(readFileSync(f, 'utf8'));
}
export const writeMeta = (p, meta) => atomicWrite(join(itemDir(p, meta.item), 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);

export function listInbox(p) {
  const d = join(p.dir, 'inbox');
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((n) => existsSync(join(d, n, 'meta.json'))).sort().map((n) => readMeta(p, n));
}

/**
 * Add one input. src: { bytes, name, origin }. Returns { item, meta } or { duplicate_of } for an exact re-submission.
 * projectAdapters: active, hash-verified project adapters (from tools.mjs).
 */
export function addInput(p, src, { projectAdapters = [] } = {}) {
  const bytes = Buffer.isBuffer(src.bytes) ? src.bytes : Buffer.from(String(src.bytes ?? ''), 'utf8');
  if (!bytes.length) throw new PsiError('empty input: nothing to add', 1);
  const hash = sha256(bytes);
  const ctx = makeContext(bytes, src.name || 'input.txt');
  const norm = normalize(ctx, projectAdapters);
  const masked = maskSecrets(norm.text);
  const sim = simhash(masked.text.replace(/^# [^\n]*\n/, '').replace(/\[L\d+\] /g, ''));
  return withLock(p, () => {
    const index = readIndex(p);
    const dupSrc = Object.entries(index.records).find(([, e]) => e.kind === 'source' && e.sha256 === hash);
    if (dupSrc) { appendLog(p, { type: 'add-duplicate', duplicate_of: dupSrc[0], sha256: hash, origin: src.origin }); return { duplicate_of: dupSrc[0] }; }
    const inbox = listInbox(p);
    const dupItem = inbox.find((m) => m.sha256 === hash);
    if (dupItem) { appendLog(p, { type: 'add-duplicate', duplicate_of: dupItem.item, sha256: hash, origin: src.origin }); return { duplicate_of: dupItem.item }; }
    let near = null;
    if (sim) {
      for (const [id, e] of Object.entries(index.records)) if (e.kind === 'source' && e.simhash && hamming(e.simhash, sim) <= NEAR) { near = id; break; }
      if (!near) near = inbox.find((m) => m.simhash && hamming(m.simhash, sim) <= NEAR)?.item ?? null;
    }
    const store = readStore(p);
    const item = allocate(store, 'ITEM');
    atomicWrite(storeFile(p), `${JSON.stringify(store, null, 2)}\n`);
    const dir = itemDir(p, item);
    mkdirSync(dir, { recursive: true });
    const rawName = `raw${ctx.ext ? `.${ctx.ext}` : ''}`;
    atomicWrite(join(dir, rawName), bytes);
    atomicWrite(join(dir, 'text.md'), masked.text);
    const meta = {
      item, status: 'new', received: now(), origin: src.origin ?? 'added by owner', filename: ctx.filename, raw: rawName,
      size: bytes.length, sha256: hash, simhash: sim, adapter: norm.adapter, adapter_version: norm.adapter_version,
      project_adapter: Boolean(norm.project_adapter), format: norm.format, title: norm.title ?? null, agent_read: Boolean(norm.agent_read),
      chars: masked.text.length, secrets: masked.secrets, near_duplicate_of: near, history: [`${now()} added (${norm.adapter})`],
    };
    writeMeta(p, meta); // meta.json last: its presence makes the item exist
    appendLog(p, { type: 'add', item, sha256: hash, adapter: norm.adapter, format: norm.format, size: bytes.length, origin: meta.origin, secrets: masked.secrets.length, near_duplicate_of: near });
    return { item, meta };
  });
}

/** Read a file, directory (non-hidden files) or URL-free text into src objects. */
export function sourcesFromPath(path) {
  const st = statSync(path);
  if (st.isDirectory()) {
    return readdirSync(path).filter((n) => !n.startsWith('.')).sort().flatMap((n) => sourcesFromPath(join(path, n)));
  }
  return [{ bytes: readFileSync(path), name: basename(path), origin: `file:${basename(path)}` }];
}

/** Fetch a URL or an integration resource. Credentials come only from environment variables named in config. */
export async function fetchSource(target, { integration } = {}) {
  let url = target; const headers = { 'user-agent': 'psi/3' }; let origin = target;
  if (integration) {
    const cfg = config().integrations[integration];
    if (!cfg) throw new PsiError(`unknown integration "${integration}"`, 2, 'define it in $PSI_HOME/config.json under "integrations"');
    url = /^https?:/.test(target) ? target : `${String(cfg.base_url).replace(/\/$/, '')}/${String(target).replace(/^\//, '')}`;
    for (const [h, v] of Object.entries(cfg.headers ?? {})) headers[h] = typeof v === 'object' && v.env ? `${v.prefix ?? ''}${credential(v.env)}` : String(v);
    origin = `integration:${integration}:${target}`;
  }
  if (!/^https?:\/\//.test(url)) throw new PsiError(`not an http(s) URL: ${url}`, 2);
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) throw new PsiError(`fetch failed: HTTP ${res.status} for ${origin}`, 1);
  const bytes = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') ?? '';
  const ext = ct.includes('json') ? 'json' : ct.includes('html') ? 'html' : ct.includes('pdf') ? 'pdf' : ct.includes('text/') ? 'txt' : 'bin';
  const last = new URL(url).pathname.split('/').filter(Boolean).pop() ?? 'page';
  const name = /\.[a-z0-9]{2,5}$/i.test(last) ? last : `${last}.${ext}`;
  return { bytes, name, origin };
}

/** The normalised text the agent reads, with a header and chunking. */
export function inputText(p, item, chunk = 1) {
  const m = readMeta(p, item);
  const text = readFileSync(join(itemDir(p, item), 'text.md'), 'utf8');
  const size = config().processing.chunk_chars;
  const chunks = []; let cur = '';
  for (const line of text.split('\n')) {
    if (cur.length + line.length + 1 > size && cur) { chunks.push(cur); cur = ''; }
    cur += `${line}\n`;
  }
  if (cur || !chunks.length) chunks.push(cur);
  const n = Math.min(Math.max(1, Number(chunk) || 1), chunks.length);
  const head = [
    `# ${item} · ${m.format} · ${m.filename} · ${m.chars} chars · chunk ${n}/${chunks.length}`,
    `origin: ${m.origin} · received: ${m.received} · adapter: ${m.adapter}@${m.adapter_version}`,
    ...(m.near_duplicate_of ? [`NOTE: nearly identical to ${m.near_duplicate_of}; check it before extracting anything again.`] : []),
    ...(m.secrets.length ? [`NOTE: ${m.secrets.map((s) => `${s.count} ${s.type}`).join(', ')} masked. Never reproduce credentials.`] : []),
    ...(m.agent_read ? [`NOTE: binary input. Read the raw file directly: ${join(itemDir(p, item), m.raw)} and log a manual step "read-${m.format.replace(/[^a-z0-9]+/g, '-')}".`] : []),
    ...(chunks.length > n ? [`MORE: psi input ${item} --chunk ${n + 1}`] : []),
    '---',
  ];
  return `${head.join('\n')}\n${chunks[n - 1]}`;
}

export function setItemStatus(p, item, status, note) {
  const m = readMeta(p, item);
  m.status = status;
  if (status === 'processing') m.lease = { pid: process.pid, since: now() }; else delete m.lease;
  if (note) m.note = note;
  m.history = [...(m.history ?? []), `${now()} ${status}${note ? `: ${note}` : ''}`];
  writeMeta(p, m);
  return m;
}

/** Reset stale processing leases and remove half-created items (no meta.json). */
export function recoverInbox(p) {
  const d = join(p.dir, 'inbox');
  const out = { reset: [], removed: [] };
  if (!existsSync(d)) return out;
  const maxAge = config().processing.lease_minutes * 60000;
  for (const n of readdirSync(d)) {
    if (!existsSync(join(d, n, 'meta.json'))) { rmSync(join(d, n), { recursive: true, force: true }); out.removed.push(n); continue; }
    const m = readMeta(p, n);
    if (m.status !== 'processing') continue;
    const dead = (() => { try { process.kill(m.lease?.pid, 0); return false; } catch (e) { return e.code !== 'EPERM'; } })();
    if (!m.lease || dead || Date.now() - Date.parse(m.lease.since) > maxAge) { setItemStatus(p, n, 'new', 'lease expired; reset by recovery'); out.reset.push(n); }
  }
  return out;
}

// ── trash ───────────────────────────────────────────────────────────────────────────────────
/** Transaction ops that move an item's raw directory to $PSI_HOME/trash/<project>/<date>/. */
export function trashOps(p, item, reason) {
  const m = readMeta(p, item);
  m.status = 'trashed'; m.trashed = now(); m.trash_reason = reason;
  m.history = [...(m.history ?? []), `${now()} trashed: ${reason}`];
  return [
    { type: 'write', path: `inbox/${item}/meta.json`, content: `${JSON.stringify(m, null, 2)}\n` },
    { type: 'move', from: itemDir(p, item), to: join(p.trash, today(), item) },
  ];
}

export function listTrash(p) {
  if (!existsSync(p.trash)) return [];
  return readdirSync(p.trash).sort().flatMap((d) => readdirSync(join(p.trash, d)).map((item) => {
    let meta = {};
    try { meta = JSON.parse(readFileSync(join(p.trash, d, item, 'meta.json'), 'utf8')); } catch { /* partial */ }
    return { date: d, item, dir: join(p.trash, d, item), filename: meta.filename, size: meta.size, secrets: meta.secrets ?? [] };
  }));
}

export function emptyTrash(p, { olderThanDays = 0 } = {}) {
  if (isHeadless()) throw new PsiError('emptying trash is an owner action and is not available in unattended runs', 4);
  const cutoff = Date.now() - olderThanDays * 86400000;
  const removed = [];
  for (const t of listTrash(p)) {
    if (Date.parse(`${t.date}T23:59:59Z`) <= cutoff || olderThanDays === 0) { rmSync(t.dir, { recursive: true, force: true }); removed.push(`${t.date}/${t.item}`); }
  }
  for (const d of existsSync(p.trash) ? readdirSync(p.trash) : []) if (!readdirSync(join(p.trash, d)).length) rmSync(join(p.trash, d), { recursive: true });
  appendLog(p, { type: 'trash-empty', removed: removed.length, older_than_days: olderThanDays });
  return removed;
}

/** Bring an item back for processing: from the inbox (any state) or from the trash. */
export function reprocess(p, item) {
  return withLock(p, () => {
    if (existsSync(join(itemDir(p, item), 'meta.json'))) {
      rmSync(join(itemDir(p, item), 'changeset.json'), { force: true });
      setItemStatus(p, item, 'new', 'reprocess requested');
    } else {
      const t = listTrash(p).find((x) => x.item === item);
      if (!t) throw new PsiError(`${item} is neither in the inbox nor in the trash`, 1);
      transact(p, `REPROCESS-${item}-${Date.now()}`, [{ type: 'move', from: t.dir, to: itemDir(p, item) }], [{ type: 'reprocess', item }]);
      rmSync(join(itemDir(p, item), 'changeset.json'), { force: true });
      setItemStatus(p, item, 'new', 'restored from trash for reprocessing');
    }
    appendLog(p, { type: 'reprocess', item });
    return readMeta(p, item);
  });
}
