// query.mjs — outbound knowledge: find, show, list, related, overview, trace, impact, conflicts, changes, outputs.
// Every answer starts from stored, structured knowledge; nothing is rediscovered.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PsiError } from './config.mjs';
import { findSecrets, itemDir, listInbox, readMeta } from './intake.mjs';
import { listPendingFiles, loadDraft } from './changeset.mjs';
import {
  INACTIVE, KINDS, allocate, appendLog, atomicWrite, inverseLinks, now, readIndex, readLog, readStore, slug, storeFile,
  today, transact, withLock,
} from './store.mjs';

const STOP = new Set('a an the and or but of to in on at for from by with without as is are was were be been being it its this that these those we our you your they their he she i me my not no yes do does did have has had will would should could can may might must shall into about over under than then there here what which who whom when where why how all any each some such only also just more most very per via vs etc'.split(' '));
/** Light, symmetric suffix stemming (applied to queries and records alike). */
export function stem(w) {
  if (/^\d/.test(w) || w.length <= 4) return w;
  if (w.endsWith('ies') && w.length > 5) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length > 6) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}
export function terms(s) {
  return (String(s).toLowerCase().match(/[a-z0-9][a-z0-9._-]*[a-z0-9]|[a-z0-9]/g) ?? [])
    .flatMap((w) => (/[._-]/.test(w) ? [w, ...w.split(/[._-]/)] : [w]))
    .filter((w) => w.length >= 2 && !STOP.has(w))
    .map(stem);
}

export function aliases(p) {
  const f = join(p.dir, 'PROJECT.md');
  if (!existsSync(f)) return [];
  const text = readFileSync(f, 'utf8');
  const start = text.search(/^## Aliases\s*$/m);
  if (start < 0) return [];
  const rest = text.slice(start).split('\n').slice(1).join('\n');
  const sec = rest.slice(0, rest.search(/^## /m) < 0 ? undefined : rest.search(/^## /m));
  return sec.split('\n').map((l) => l.match(/^-\s+([^:()]+):\s*(.+)$/)).filter(Boolean)
    .map((m) => [m[1], ...m[2].split(',')].map((x) => x.trim().toLowerCase()).filter((x) => x && !x.startsWith('(')))
    .filter((g) => g.length > 1);
}

function expand(p, query) {
  const q = String(query).toLowerCase();
  const extra = [];
  for (const g of aliases(p)) if (g.some((a) => q.includes(a))) extra.push(...g.flatMap(terms));
  return [...new Set([...terms(query), ...extra])];
}

const active = (e) => !INACTIVE.has(e.status);
const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
export const line = (id, e) => `${id}  [${e.kind}·${e.status}${e.basis ? `·${e.basis}` : ''}${e.confirmed ? '·confirmed' : ''}${e.severity ? `·${e.severity}` : ''}]  ${e.title}${e.key ? `  (${e.key})` : ''}`;

function filterEntries(index, f = {}) {
  return Object.entries(index.records).filter(([id, e]) => {
    if (e.kind === 'source' && !f.sources) return false;
    if (f.kind && e.kind !== f.kind && !id.startsWith(`${String(f.kind).toUpperCase()}-`)) return false;
    if (f.status && !String(f.status).split(',').includes(e.status)) return false;
    if (f.basis && e.basis !== f.basis) return false;
    if (f.open && !active(e)) return false;
    if (f.confirmed === 'yes' && !e.confirmed) return false;
    if (f.confirmed === 'no' && e.confirmed) return false;
    if (f.tag && !(e.tags ?? []).includes(f.tag)) return false;
    return true;
  });
}

const KIND_ALIAS = { FCT: 'fact', REQ: 'requirement', DEC: 'decision', PRB: 'problem', TSK: 'task', QST: 'question', IDE: 'idea', SRC: 'source' };
export const normKind = (k) => (k ? (KIND_ALIAS[String(k).toUpperCase()] ?? String(k).toLowerCase().replace(/s$/, '')) : undefined);

export function find(p, query, f = {}) {
  const index = readIndex(p);
  const qt = expand(p, query ?? '');
  const scored = filterEntries(index, { ...f, kind: normKind(f.kind) }).map(([id, e]) => {
    if (!qt.length) return [id, e, 1];
    const T = new Set(terms(e.title)); const K = new Set(terms(e.key ?? '')); const G = new Set((e.tags ?? []).flatMap(terms)); const S = new Set(terms(e.summary));
    let s = 0;
    for (const t of qt) s += (T.has(t) ? 3 : 0) + (K.has(t) ? 3 : 0) + (G.has(t) ? 2 : 0) + (S.has(t) ? 1 : 0);
    if (id.toLowerCase() === String(query).toLowerCase()) s += 100;
    return [id, e, s];
  }).filter(([, , s]) => s > 0)
    .sort((a, b) => b[2] - a[2] || String(b[1].updated).localeCompare(String(a[1].updated)));
  const out = scored.slice(0, f.limit ?? 20);
  appendLog(p, { type: 'query', cmd: 'find', terms: qt.length, returned: out.length, total: Object.keys(index.records).length });
  return out.map(([id, e]) => ({ id, ...e }));
}

export function show(p, ids) {
  const index = readIndex(p);
  const out = ids.map((id) => {
    const e = index.records[id];
    if (!e) throw new PsiError(`unknown record ${id}`, 1, 'psi find <words>');
    return readFileSync(join(p.dir, e.file), 'utf8');
  });
  appendLog(p, { type: 'query', cmd: 'show', returned: ids.length, total: Object.keys(index.records).length });
  return out.join('\n');
}

export function list(p, f = {}) {
  const index = readIndex(p);
  let rows = filterEntries(index, { ...f, kind: normKind(f.kind) });
  if (f.sort === 'severity') rows.sort((a, b) => (SEV[a[1].severity] ?? 9) - (SEV[b[1].severity] ?? 9));
  else rows.sort((a, b) => a[0].localeCompare(b[0]));
  if (f.limit) rows = rows.slice(0, f.limit);
  appendLog(p, { type: 'query', cmd: 'list', returned: rows.length, total: Object.keys(index.records).length });
  return rows.map(([id, e]) => ({ id, ...e }));
}

/** Candidate existing records for an inbox item: from its draft changeset if any, else from the input's key terms. */
export function related(p, item, { limit = 25 } = {}) {
  const index = readIndex(p);
  const entries = Object.entries(index.records).filter(([, e]) => e.kind !== 'source');
  const draft = loadDraft(p, item);
  const out = { item, by_op: [], by_text: [] };
  const meta = readMeta(p, item);
  if (meta.near_duplicate_of) out.near_duplicate_of = meta.near_duplicate_of;
  if (draft?.ops?.length) {
    for (const o of draft.ops.filter((x) => x.op === 'create')) {
      const ot = new Set(terms(`${o.title} ${o.key ?? ''}`));
      const cands = entries.map(([id, e]) => {
        const et = new Set(terms(`${e.title} ${e.key ?? ''}`));
        const inter = [...ot].filter((x) => et.has(x)).length;
        const j = inter / Math.max(1, new Set([...ot, ...et]).size);
        return { id, title: e.title, status: e.status, key: e.key, same_key: Boolean(o.key && e.key === o.key), score: Math.round(j * 100) / 100 };
      }).filter((c) => c.same_key || c.score >= 0.25).sort((a, b) => Number(b.same_key) - Number(a.same_key) || b.score - a.score).slice(0, 3);
      if (cands.length) out.by_op.push({ ref: o.ref, title: o.title, candidates: cands });
    }
  }
  const text = readFileSync(join(itemDir(p, item), 'text.md'), 'utf8');
  const tf = {};
  for (const t of terms(text)) tf[t] = (tf[t] ?? 0) + 1;
  const df = {};
  for (const [, e] of entries) for (const t of new Set(terms(`${e.title} ${e.key ?? ''} ${(e.tags ?? []).join(' ')} ${e.summary}`))) df[t] = (df[t] ?? 0) + 1;
  const N = entries.length || 1;
  const top = Object.entries(tf).filter(([t]) => df[t]).map(([t, n]) => [t, n * Math.log(1 + N / df[t])]).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([t]) => t);
  const al = aliases(p).filter((g) => g.some((a) => text.toLowerCase().includes(a))).flatMap((g) => g.flatMap(terms));
  const qt = [...new Set([...top, ...al])];
  out.terms = qt;
  out.by_text = entries.map(([id, e]) => {
    const all = new Set(terms(`${e.title} ${e.key ?? ''} ${(e.tags ?? []).join(' ')} ${e.summary}`));
    const hit = qt.filter((t) => all.has(t));
    return { id, line: line(id, e), hits: hit.length, matched: hit.slice(0, 6) };
  }).filter((r) => r.hits >= 2).sort((a, b) => b.hits - a.hits).slice(0, limit);
  appendLog(p, { type: 'query', cmd: 'related', item, returned: out.by_text.length + out.by_op.length, total: N });
  return out;
}

export function overview(p) {
  const index = readIndex(p); const store = readStore(p);
  const rec = Object.entries(index.records);
  const counts = {};
  for (const [, e] of rec) { counts[e.kind] ??= {}; counts[e.kind][e.status] = (counts[e.kind][e.status] ?? 0) + 1; }
  const pick = (pred, sort) => { const r = rec.filter(([, e]) => e.kind !== 'source' && pred(e)); if (sort) r.sort(sort); return r.map(([id, e]) => line(id, e)); };
  const pending = listPendingFiles(p).filter((x) => x.status === 'open');
  const inbox = listInbox(p);
  const since = store.last_review;
  const changes = since ? readLog(p).filter((e) => e.type === 'commit' && e.ts > since).reduce((n, e) => n + (e.created?.length ?? 0) + (e.updated?.length ?? 0), 0) : null;
  appendLog(p, { type: 'query', cmd: 'overview' });
  return {
    project: p.name, records: rec.filter(([, e]) => e.kind !== 'source').length, sources: rec.filter(([, e]) => e.kind === 'source').length, counts,
    open_problems: pick((e) => e.kind === 'problem' && active(e), (a, b) => (SEV[a[1].severity] ?? 9) - (SEV[b[1].severity] ?? 9)),
    unconfirmed_decisions: pick((e) => ['decision', 'requirement'].includes(e.kind) && e.status === 'proposed'),
    confirmed_decisions: pick((e) => ['decision', 'requirement'].includes(e.kind) && e.status === 'accepted'),
    unverified_assumptions: pick((e) => e.basis === 'assumption' && active(e)),
    conflicts: conflicts(p, {}, index).map((c) => `${c.a} ⟷ ${c.b}${c.reason ? `: ${c.reason}` : ''}`),
    open_questions: pick((e) => e.kind === 'question' && active(e)),
    open_tasks: pick((e) => e.kind === 'task' && ['open', 'doing'].includes(e.status)),
    pending: pending.map((x) => `${x.id} [${x.type}] ${x.summary}`),
    inbox: inbox.reduce((o, m) => ({ ...o, [m.status]: (o[m.status] ?? 0) + 1 }), {}),
    last_review: since, changed_since_review: changes,
  };
}

export function trace(p, id) {
  const index = readIndex(p);
  const e = index.records[id];
  if (!e) throw new PsiError(`unknown record ${id}`, 1);
  const inv = inverseLinks(index);
  const chainBack = []; for (let x = e.supersedes?.[0], seen = new Set(); x && !seen.has(x); x = index.records[x]?.supersedes?.[0]) { seen.add(x); chainBack.push(x); }
  const chainFwd = []; for (let x = e.superseded_by, seen = new Set(); x && !seen.has(x); x = index.records[x]?.superseded_by) { seen.add(x); chainFwd.push(x); }
  const t = (x) => (index.records[x] ? line(x, index.records[x]) : `${x} (missing)`);
  appendLog(p, { type: 'query', cmd: 'trace', id });
  return {
    record: readFileSync(join(p.dir, e.file), 'utf8'),
    sources: e.sources.map((s) => { const se = index.records[s]; return se ? `${s}  ${se.title} · ${se.format ?? ''} · ${se.origin ?? ''} · ${se.created}\n      ${se.summary}` : `${s} (missing)`; }),
    supersedes_chain: chainBack.map(t), superseded_by_chain: chainFwd.map(t),
    links_out: ['depends_on', 'relates', 'conflicts_with'].flatMap((r) => (e[r] ?? []).map((x) => `${r} → ${t(x)}`)),
    links_in: (inv[id] ?? []).filter((x) => x.rel !== 'supersedes').map((x) => `${x.rel} ← ${t(x.from)}`),
  };
}

export function impact(p, id, { depth = 5 } = {}) {
  const index = readIndex(p);
  if (!index.records[id]) throw new PsiError(`unknown record ${id}`, 1);
  const inv = inverseLinks(index);
  const seen = new Set([id]); const levels = [];
  let frontier = [id];
  for (let d = 1; d <= depth && frontier.length; d += 1) {
    const next = [];
    for (const x of frontier) for (const l of inv[x] ?? []) if (l.rel === 'depends_on' && !seen.has(l.from)) { seen.add(l.from); next.push(l.from); }
    if (next.length) levels.push({ depth: d, records: next.map((x) => line(x, index.records[x])) });
    frontier = next;
  }
  const e = index.records[id];
  const relatedIds = [...new Set([...(e.relates ?? []), ...(inv[id] ?? []).filter((l) => l.rel === 'relates').map((l) => l.from)])];
  const deps = (e.depends_on ?? []).map((x) => line(x, index.records[x] ?? { title: '(missing)' }));
  appendLog(p, { type: 'query', cmd: 'impact', id });
  return {
    record: line(id, e), depends_on: deps, dependents: levels,
    related: relatedIds.map((x) => line(x, index.records[x])),
    conflicts: [...new Set([...(e.conflicts_with ?? []), ...(inv[id] ?? []).filter((l) => l.rel === 'conflicts_with').map((l) => l.from)])].map((x) => line(x, index.records[x])),
  };
}

export function conflicts(p, f = {}, index = readIndex(p)) {
  const out = []; const seen = new Set();
  const add = (a, b, reason) => { const k = [a, b].sort().join('|'); if (seen.has(k)) return; seen.add(k); out.push({ a, b, reason, a_title: index.records[a]?.title, b_title: index.records[b]?.title }); };
  const want = normKind(f.kind);
  for (const [id, e] of Object.entries(index.records)) {
    if (!active(e) && e.status !== 'disputed') continue;
    for (const o of e.conflicts_with ?? []) {
      const oe = index.records[o];
      if (!oe || (!active(oe) && oe.status !== 'disputed')) continue;
      if (want && e.kind !== want && oe.kind !== want) continue;
      add(id, o, 'recorded contradiction');
    }
  }
  const byKey = {};
  for (const [id, e] of Object.entries(index.records)) if (e.key && e.kind !== 'source' && (active(e) || e.status === 'disputed')) (byKey[e.key] ??= []).push(id);
  for (const [k, ids] of Object.entries(byKey)) {
    if (ids.length < 2) continue;
    for (let i = 0; i < ids.length; i += 1) for (let j = i + 1; j < ids.length; j += 1) {
      if (want && index.records[ids[i]].kind !== want && index.records[ids[j]].kind !== want) continue;
      add(ids[i], ids[j], `same key "${k}"`);
    }
  }
  return out;
}

export function changes(p, { since } = {}) {
  const store = readStore(p);
  const from = since === 'review' || !since ? store.last_review : since;
  const index = readIndex(p);
  const ev = readLog(p).filter((e) => (!from || e.ts > from) && ['commit', 'confirm', 'retire', 'approve', 'reject', 'answer', 'rule-add'].includes(e.type));
  const created = new Set(); const updated = new Set(); const confirmed = new Set(); const retired = [];
  for (const e of ev) {
    for (const x of e.created ?? []) created.add(x);
    for (const x of e.updated ?? []) if (!created.has(x)) updated.add(x);
    if (e.type === 'confirm') for (const x of e.ids) confirmed.add(x);
    if (e.type === 'retire') retired.push(`${e.id}: ${e.from} → ${e.to}`);
  }
  const t = (x) => (index.records[x] ? line(x, index.records[x]) : x);
  appendLog(p, { type: 'query', cmd: 'changes' });
  return {
    since: from ?? '(beginning)', inputs: ev.filter((e) => e.type === 'commit' && e.item).length,
    created: [...created].map(t), updated: [...updated].map(t), confirmed: [...confirmed].map(t), retired,
    decisions: ev.filter((e) => ['approve', 'reject', 'answer', 'rule-add'].includes(e.type)).map((e) => `${e.type} ${e.pending ?? e.rule ?? ''}`),
  };
}

export function markReview(p) {
  return withLock(p, () => {
    const s = readStore(p); s.last_review = now();
    atomicWrite(storeFile(p), `${JSON.stringify(s, null, 2)}\n`);
    appendLog(p, { type: 'review-mark' });
    return s.last_review;
  });
}

// ── outputs (derived documents with staleness) ─────────────────────────────────────────────
function parseOutput(text) {
  const fm = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const get = (k) => fm.match(new RegExp(`^${k}: (.*)$`, 'm'))?.[1];
  const unq = (v) => (v?.startsWith('"') ? JSON.parse(v) : v);
  const based = (get('based_on') ?? '[]').replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean);
  return { id: get('id'), kind: get('kind'), title: unq(get('title')), created: get('created'), question: unq(get('question')), based_on: based };
}

export function outputs(p, { stale = false, question } = {}) {
  const index = readIndex(p);
  const dir = join(p.dir, 'outputs');
  const all = (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')).sort() : []).map((f) => {
    const o = parseOutput(readFileSync(join(dir, f), 'utf8'));
    const changedSince = o.based_on.filter((b) => { const [id, h] = b.split('@'); return !index.records[id] || !String(index.records[id].hash).startsWith(h ?? ''); }).map((b) => b.split('@')[0]);
    return { ...o, file: `outputs/${f}`, stale: changedSince.length > 0, changed: changedSince };
  });
  let out = stale ? all.filter((o) => o.stale) : all;
  if (question) {
    const q = new Set(terms(question));
    out = out.filter((o) => o.question || o.title).map((o) => {
      const t = new Set(terms(o.question ?? o.title));
      return { ...o, match: [...q].filter((x) => t.has(x)).length / Math.max(1, new Set([...q, ...t]).size) };
    }).filter((o) => o.match >= 0.4).sort((a, b) => b.match - a.match);
  }
  appendLog(p, { type: 'query', cmd: 'outputs', returned: out.length });
  return out;
}

export function saveOutput(p, { kind, title, based_on = [], question, body, item }) {
  if (!/^[a-z][a-z0-9-]*$/.test(kind ?? '')) throw new PsiError('--kind is required (kebab-case, e.g. answer, bug-analysis, plan)', 2);
  if (!title || !body || body.trim().length < 20) throw new PsiError('--title and a body (stdin) are required', 2);
  if (findSecrets(`${title}\n${body}`).length) throw new PsiError('the output contains a credential; refer to it instead of reproducing it', 1);
  return withLock(p, () => {
    const index = readIndex(p); const store = readStore(p);
    for (const b of based_on) if (!index.records[b]) throw new PsiError(`based_on: unknown ${b}`, 1);
    const id = allocate(store, 'OUT');
    const based = based_on.map((b) => `${b}@${String(index.records[b].hash).slice(0, 12)}`);
    const doc = ['---', `id: ${id}`, `kind: ${kind}`, `title: ${JSON.stringify(title)}`, `created: ${today()}`, 'source: ', `item: ${item ?? ''}`, 'tx: ',
      `based_on: [${based.join(', ')}]`, ...(question ? [`question: ${JSON.stringify(question)}`] : []), '---', '', `# ${title}`, '', body.trim(), ''].join('\n');
    const file = `outputs/${id}-${slug(title)}.md`;
    transact(p, `OUT-${id}-${Date.now()}`, [{ type: 'write', path: file, content: doc }, { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` }],
      [{ type: 'output', id, kind, based_on, question: question ?? null }]);
    return { id, file };
  });
}

export const VIEWS = {
  decisions: { kind: 'decision' }, requirements: { kind: 'requirement' }, facts: { kind: 'fact', open: true },
  assumptions: { basis: 'assumption', open: true }, opinions: { basis: 'opinion', open: true }, proposals: { basis: 'proposal', open: true },
  problems: { kind: 'problem', open: true, sort: 'severity' }, risks: { kind: 'problem', open: true, sort: 'severity', tag: undefined },
  tasks: { kind: 'task', status: 'open,doing' }, questions: { kind: 'question', open: true }, ideas: { kind: 'idea', open: true },
  unconfirmed: { status: 'proposed' }, confirmed: { confirmed: 'yes' }, sources: { kind: 'source', sources: true },
};
export { KINDS };
