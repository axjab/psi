// store.mjs — the project store: record format, IDs, lock, journaled atomic commits, recovery, index, log.
// Knowledge changes only through transact(); every other module builds on these guarantees.
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync, cpSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readSync, renameSync,
  rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { PsiError, SCHEMA } from './config.mjs';

// ── vocabulary ──────────────────────────────────────────────────────────────────────────────
export const KINDS = {
  fact: { prefix: 'FCT', states: ['current', 'disputed', 'superseded', 'retracted'], initial: 'current' },
  requirement: { prefix: 'REQ', states: ['proposed', 'accepted', 'superseded', 'dropped'], initial: 'proposed' },
  decision: { prefix: 'DEC', states: ['proposed', 'accepted', 'rejected', 'superseded'], initial: 'proposed' },
  problem: { prefix: 'PRB', states: ['open', 'mitigated', 'resolved', 'wontfix'], initial: 'open' },
  task: { prefix: 'TSK', states: ['open', 'doing', 'done', 'dropped'], initial: 'open' },
  question: { prefix: 'QST', states: ['open', 'answered'], initial: 'open' },
  idea: { prefix: 'IDE', states: ['open', 'adopted', 'discarded'], initial: 'open' },
  source: { prefix: 'SRC', states: ['recorded'], initial: 'recorded' },
};
export const PREFIX_KIND = Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [v.prefix, k]));
export const BASIS = ['fact', 'assumption', 'opinion', 'proposal'];
export const CONFIDENCE = ['high', 'medium', 'low'];
export const SEVERITY = ['critical', 'high', 'medium', 'low'];
export const LINK_RELS = ['depends_on', 'relates', 'conflicts_with', 'supersedes'];
/** Statuses only the owner can set (`psi confirm`). */
export const OWNER_ONLY = { requirement: ['accepted'], decision: ['accepted'] };
/** Statuses that take a record out of the "current" set (key collisions ignore these). */
export const INACTIVE = new Set(['superseded', 'retracted', 'dropped', 'rejected', 'discarded', 'resolved', 'wontfix', 'done', 'answered', 'adopted']);
export const COUNTERS = [...Object.values(KINDS).map((k) => k.prefix), 'ITEM', 'PND', 'OUT', 'RUN', 'RULE'];

export const kindOfId = (id) => PREFIX_KIND[String(id).split('-')[0]];
export const formatId = (prefix, n) => `${prefix}-${String(n).padStart(4, '0')}`;
export const isId = (s) => /^[A-Z]{3,4}-\d{4,}$/.test(String(s));
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const today = () => new Date().toISOString().slice(0, 10);
export const now = () => new Date().toISOString();
export const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^\x20-\x7e]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'record';

// ── record format: Markdown with a strict, simple frontmatter subset ────────────────────────
const FIELD_ORDER = ['id', 'kind', 'title', 'status', 'key', 'basis', 'confidence', 'reported', 'category', 'severity',
  'confirmed', 'sources', 'depends_on', 'relates', 'conflicts_with', 'supersedes', 'superseded_by', 'answered_by', 'tags',
  'created', 'updated'];
export const LIST_FIELDS = new Set(['sources', 'depends_on', 'relates', 'conflicts_with', 'supersedes', 'tags', 'produced', 'pending', 'secrets']);
const needsQuote = (s) => s === '' || /^\s|\s$|^["'{}>|*&!%@`#]|[,[\]]|: | #|^(true|false|null|~)$|^-?\d+(\.\d+)?$/.test(s) || /[\n\r]/.test(s);
const scalar = (v) => (typeof v === 'boolean' ? String(v) : needsQuote(String(v)) ? JSON.stringify(String(v)) : String(v));

function fmLine(k, v) {
  if (Array.isArray(v)) return `${k}: [${v.map(scalar).join(', ')}]`;
  return `${k}: ${v === null || v === undefined ? '' : scalar(v)}`;
}

function parseScalar(raw) {
  const v = raw.trim();
  if (v === '') return null;
  if (v.startsWith('"')) return JSON.parse(v);
  if (v === 'true' || v === 'false') return v === 'true';
  return v;
}

function parseList(raw) {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '"' && inner[i - 1] !== '\\') q = !q;
    if (ch === ',' && !q) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => parseScalar(x)).filter((x) => x !== null);
}

export function serializeRecord(r) {
  const keys = [...FIELD_ORDER.filter((k) => k in r), ...Object.keys(r).filter((k) => !FIELD_ORDER.includes(k) && !['text', 'evidence', 'history'].includes(k)).sort()];
  const lines = ['---'];
  for (const k of keys) {
    const v = r[k];
    if (v === undefined) continue;
    if (LIST_FIELDS.has(k)) lines.push(fmLine(k, v ?? []));
    else if (v !== null && v !== '') lines.push(fmLine(k, v));
  }
  lines.push('---', '', String(r.text ?? '').trim(), '');
  lines.push(r.kind === 'source' ? '## Quotes cited' : '## Evidence', '');
  for (const e of r.evidence ?? []) lines.push(`- ${JSON.stringify(e.quote)} — ${e.source}${e.loc ? ` [${String(e.loc).replace(/[\]\n]/g, ')')}]` : ''}`);
  lines.push('', '## History', '');
  for (const h of r.history ?? []) lines.push(`- ${h}`);
  return `${lines.join('\n')}\n`;
}

export function parseRecord(text, file = '(record)') {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new PsiError(`${file}: no frontmatter (expected --- ... --- at the top)`);
  const r = {};
  m[1].split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    const mm = line.match(/^([a-z_][a-z0-9_]*):\s?(.*)$/);
    if (!mm) throw new PsiError(`${file}: frontmatter line ${i + 2} is not "key: value": ${line}`);
    const [, k, v] = mm;
    try { r[k] = LIST_FIELDS.has(k) ? parseList(v) : parseScalar(v); } catch { throw new PsiError(`${file}: cannot parse value of "${k}"`); }
  });
  for (const k of LIST_FIELDS) if (k in r && !Array.isArray(r[k])) r[k] = r[k] == null ? [] : [r[k]];
  const body = m[2];
  const ev = body.search(/^## (Evidence|Quotes cited)\s*$/m);
  const hi = body.search(/^## History\s*$/m);
  r.text = (ev >= 0 ? body.slice(0, ev) : hi >= 0 ? body.slice(0, hi) : body).trim();
  r.evidence = [];
  if (ev >= 0) {
    const sec = body.slice(ev, hi > ev ? hi : undefined).split('\n').slice(1);
    for (const l of sec) {
      const em = l.match(/^- ("(?:[^"\\]|\\.)*") — (\S+)(?: \[(.*)\])?\s*$/);
      if (em) r.evidence.push({ quote: JSON.parse(em[1]), source: em[2], ...(em[3] ? { loc: em[3] } : {}) });
    }
  }
  r.history = hi >= 0 ? body.slice(hi).split('\n').slice(1).filter((l) => l.startsWith('- ')).map((l) => l.slice(2)) : [];
  return r;
}

// ── paths, store.json ───────────────────────────────────────────────────────────────────────
export const STORE_DIRS = ['knowledge', 'sources', 'outputs', 'pending', 'pending/resolved', 'inbox', 'drop', 'tools'];
export const recordFile = (r) => (r.kind === 'source' ? `sources/${r.id}.md` : `knowledge/${r.id}-${slug(r.title)}.md`);
export const storeFile = (p) => join(p.dir, 'store.json');

export function readStore(p) {
  if (!existsSync(storeFile(p))) throw new PsiError(`project "${p.name}" not initialised`, 2, `psi init ${p.name}`);
  const s = JSON.parse(readFileSync(storeFile(p), 'utf8'));
  if (s.schema > SCHEMA) throw new PsiError(`store schema ${s.schema} is newer than this engine understands (${SCHEMA})`, 2, 'upgrade the engine');
  if (s.schema < SCHEMA) throw new PsiError(`store schema ${s.schema} is older than this engine (${SCHEMA})`, 2, 'psi migrate');
  return s;
}

export function newStoreJson(name) {
  return { schema: SCHEMA, name, created: now(), counters: Object.fromEntries(COUNTERS.map((c) => [c, 0])), last_review: null, hashes: {} };
}

/** Allocate IDs inside an in-memory store object (persisted by the caller's transaction). */
export function allocate(store, prefix) {
  store.counters[prefix] = (store.counters[prefix] ?? 0) + 1;
  return formatId(prefix, store.counters[prefix]);
}

// ── atomic file operations and lock ─────────────────────────────────────────────────────────
export function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function acquireLock(p, { timeoutMs = 60000 } = {}) {
  const f = join(p.dir, '.lock');
  const token = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const start = Date.now();
  for (;;) {
    try {
      const fd = openSync(f, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, token, since: now() }));
      closeSync(fd);
      return () => { try { if (JSON.parse(readFileSync(f, 'utf8')).token === token) rmSync(f, { force: true }); } catch { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let held = null;
      try { held = JSON.parse(readFileSync(f, 'utf8')); } catch { /* being written */ }
      const age = held ? Date.now() - Date.parse(held.since) : 0;
      if (held && (!alive(held.pid) || age > 10 * 60 * 1000)) { rmSync(f, { force: true }); continue; }
      if (Date.now() - start > timeoutMs) throw new PsiError(`project "${p.name}" is locked by process ${held?.pid}`, 3, 'another psi command is running; retry shortly');
      sleep(25 + Math.floor(Math.random() * 50));
    }
  }
}

export function withLock(p, fn) {
  const release = acquireLock(p);
  try { return fn(); } finally { release(); }
}

// ── journaled transactions ──────────────────────────────────────────────────────────────────
const crashPoint = (name) => { if (process.env.PSI_CRASH_AT === name) process.exit(99); };

function insideHome(p, abs) {
  const r = relative(p.home, resolve(abs));
  if (r.startsWith('..') || r.startsWith(sep) || resolve(abs) === p.home) throw new PsiError(`refusing to touch a path outside PSI_HOME: ${abs}`);
  return resolve(abs);
}

/**
 * Apply file operations atomically and durably. ops: {type:'write', path(rel), content} | {type:'delete', path(rel)}
 * | {type:'move', from(abs), to(abs)}. events are appended to log.jsonl exactly once. Caller must hold the lock.
 */
export function transact(p, tx, ops, events = []) {
  const jdir = join(p.dir, '.journal', tx);
  mkdirSync(jdir, { recursive: true });
  const manifest = { tx, ops: [], events };
  ops.forEach((op, i) => {
    if (op.type === 'write') { writeFileSync(join(jdir, `f${i}`), op.content); manifest.ops.push({ i, type: 'write', path: op.path }); }
    else if (op.type === 'delete') manifest.ops.push({ i, type: 'delete', path: op.path });
    else if (op.type === 'move') manifest.ops.push({ i, type: 'move', from: insideHome(p, op.from), to: insideHome(p, op.to) });
    else throw new Error(`unknown op ${op.type}`);
  });
  writeFileSync(join(jdir, 'manifest.json'), JSON.stringify(manifest));
  crashPoint('staged');
  atomicWrite(join(jdir, 'COMMIT'), now());
  crashPoint('marked');
  applyJournal(p, jdir);
}

function applyJournal(p, jdir) {
  const m = JSON.parse(readFileSync(join(jdir, 'manifest.json'), 'utf8'));
  for (const op of m.ops) {
    if (op.type === 'write') {
      const staged = join(jdir, `f${op.i}`);
      if (existsSync(staged)) { const t = join(p.dir, op.path); mkdirSync(dirname(t), { recursive: true }); renameSync(staged, t); }
    } else if (op.type === 'delete') {
      rmSync(join(p.dir, op.path), { force: true, recursive: true });
    } else if (op.type === 'move' && existsSync(op.from)) {
      mkdirSync(dirname(op.to), { recursive: true });
      try { renameSync(op.from, op.to); } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        cpSync(op.from, op.to, { recursive: true }); rmSync(op.from, { recursive: true, force: true });
      }
    }
    crashPoint(`applied:${op.i}`);
  }
  if (m.events.length && !logHasTx(p, m.tx)) {
    appendFileSync(logFile(p), `${[...m.events, { ts: now(), type: 'tx', tx: m.tx }].map((e) => JSON.stringify({ ts: now(), ...e })).join('\n')}\n`);
  }
  crashPoint('logged');
  rmSync(jdir, { recursive: true, force: true });
}

/** Roll forward committed journals, roll back uncommitted ones. Safe to call at any time while holding the lock. */
export function recoverJournals(p) {
  const d = join(p.dir, '.journal');
  const report = { rolled_forward: [], rolled_back: [] };
  if (!existsSync(d)) return report;
  for (const tx of readdirSync(d)) {
    const j = join(d, tx);
    if (existsSync(join(j, 'COMMIT')) && existsSync(join(j, 'manifest.json'))) { applyJournal(p, j); report.rolled_forward.push(tx); }
    else { rmSync(j, { recursive: true, force: true }); report.rolled_back.push(tx); }
  }
  return report;
}

// ── log ─────────────────────────────────────────────────────────────────────────────────────
export const logFile = (p) => join(p.dir, 'log.jsonl');
export function appendLog(p, ...events) {
  appendFileSync(logFile(p), `${events.map((e) => JSON.stringify({ ts: now(), ...e })).join('\n')}\n`);
}
export function readLog(p) {
  if (!existsSync(logFile(p))) return [];
  return readFileSync(logFile(p), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
function logHasTx(p, tx) {
  if (!existsSync(logFile(p))) return false;
  const size = statSync(logFile(p)).size;
  const len = Math.min(size, 1 << 20);
  const buf = Buffer.alloc(len);
  const fd = openSync(logFile(p), 'r');
  try { readSync(fd, buf, 0, len, size - len); } finally { closeSync(fd); }
  return buf.toString('utf8').includes(`"tx":"${tx}"`);
}

// ── index (derived; rebuildable) ────────────────────────────────────────────────────────────
export const indexFile = (p) => join(p.dir, 'index.json');
export function indexEntry(r, file, hash) {
  const pick = (k) => (r[k] === undefined || r[k] === null ? undefined : r[k]);
  return {
    kind: r.kind, status: r.status, title: r.title, key: pick('key'), basis: pick('basis'), confidence: pick('confidence'),
    confirmed: Boolean(r.confirmed), reported: Boolean(r.reported), severity: pick('severity'), category: pick('category'),
    tags: r.tags ?? [], sources: r.sources ?? [], depends_on: r.depends_on ?? [], relates: r.relates ?? [],
    conflicts_with: r.conflicts_with ?? [], supersedes: r.supersedes ?? [], superseded_by: pick('superseded_by'),
    answered_by: pick('answered_by'), created: r.created, updated: r.updated, file, hash,
    summary: String(r.text ?? '').replace(/\s+/g, ' ').slice(0, 200),
    ...(r.kind === 'source' ? { sha256: r.sha256, simhash: r.simhash, origin: r.origin, format: r.format } : {}),
  };
}

export function buildIndex(p) {
  const records = {}; const problems = [];
  for (const d of ['knowledge', 'sources']) {
    const dir = join(p.dir, d);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
      const rel = `${d}/${f}`; const text = readFileSync(join(dir, f), 'utf8');
      try {
        const r = parseRecord(text, rel);
        if (!r.id || !kindOfId(r.id)) { problems.push(`${rel}: missing or unknown id`); continue; }
        if (records[r.id]) { problems.push(`${rel}: duplicate id ${r.id} (also ${records[r.id].file})`); continue; }
        records[r.id] = indexEntry(r, rel, sha256(text));
      } catch (e) { problems.push(e.message); }
    }
  }
  return { index: { built: now(), records }, problems };
}

export function readIndex(p) {
  if (existsSync(indexFile(p))) { try { return JSON.parse(readFileSync(indexFile(p), 'utf8')); } catch { /* rebuild */ } }
  return buildIndex(p).index;
}

export function readRecord(p, id, index = readIndex(p)) {
  const e = index.records[id];
  if (!e) throw new PsiError(`unknown record ${id}`, 1, `psi find <words> to locate records`);
  const text = readFileSync(join(p.dir, e.file), 'utf8');
  return { record: parseRecord(text, e.file), file: e.file, text };
}

/** Records referenced from other records (inverse links), derived from the index. */
export function inverseLinks(index) {
  const inv = {};
  for (const [id, e] of Object.entries(index.records)) {
    for (const rel of LINK_RELS) for (const t of e[rel] ?? []) (inv[t] ??= []).push({ from: id, rel });
  }
  return inv;
}

// ── project initialisation ──────────────────────────────────────────────────────────────────
export function initProject(p, { templatesDir }) {
  if (existsSync(storeFile(p))) throw new PsiError(`project "${p.name}" already exists at ${p.dir}`, 1);
  for (const d of STORE_DIRS) mkdirSync(join(p.dir, d), { recursive: true });
  const store = newStoreJson(p.name);
  const rules = readFileSync(join(templatesDir, 'rules.md'), 'utf8');
  store.counters.RULE = (rules.match(/^## RULE-\d+/gm) ?? []).length;
  const profile = readFileSync(join(templatesDir, 'PROJECT.md'), 'utf8').replace(/\{\{name\}\}/g, p.name);
  atomicWrite(join(p.dir, 'PROJECT.md'), profile);
  atomicWrite(join(p.dir, 'rules.md'), rules);
  store.hashes = { 'PROJECT.md': sha256(profile), 'rules.md': sha256(rules) };
  atomicWrite(join(p.dir, 'tools', 'registry.json'), `${JSON.stringify({ tools: {} }, null, 2)}\n`);
  atomicWrite(join(p.dir, '.gitignore'), 'inbox/\ndrop/\n.lock\n.journal/\nindex.json\n');
  atomicWrite(join(p.dir, 'index.json'), JSON.stringify({ built: now(), records: {} }));
  atomicWrite(storeFile(p), `${JSON.stringify(store, null, 2)}\n`);
  appendLog(p, { type: 'init', project: p.name, schema: store.schema });
  return store;
}
