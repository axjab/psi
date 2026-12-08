// changeset.mjs — the only way knowledge changes.
// The agent (or a processor tool) submits a changeset for an inbox item; check() validates and classifies every
// operation (auto | pending | rejected); commit() applies the auto part atomically, queues the rest, verifies,
// and only then moves the raw input to trash.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PsiError, isHeadless } from './config.mjs';
import { findSecrets, itemDir, readMeta, setItemStatus, trashOps, writeMeta } from './intake.mjs';
import {
  BASIS, CONFIDENCE, INACTIVE, KINDS, LINK_RELS, OWNER_ONLY, SEVERITY, allocate, atomicWrite, buildIndex, indexEntry,
  isId, kindOfId, now, parseRecord, readIndex, readRecord, readStore, recordFile, serializeRecord, sha256, slug, today,
  transact, withLock,
} from './store.mjs';

export const OP_TYPES = ['create', 'update', 'supersede', 'link', 'conflict', 'ask_owner', 'propose_rule', 'profile_update', 'external_action', 'change_proposal'];
const UPDATABLE = ['status', 'title', 'body', 'confidence', 'severity', 'category', 'tags', 'key', 'basis', 'answered_by', 'reported'];
const REF = /^[a-z][a-z0-9_-]{0,30}$/;
const KEY = /^[a-z0-9][a-z0-9._-]*$/;

export const SCHEMA_TEXT = `Changeset (JSON), submitted with: psi submit <ITEM> <<'EOF' ... EOF   (then psi check / psi commit)
{
  "relevance": "relevant" | "partial" | "irrelevant",
  "summary": "2-4 sentences: what this input is and what it changes for the project",
  "rules_applied": ["RULE-003"],
  "ops": [ ...operations... ],
  "outputs": [ { "kind": "bug-analysis", "title": "...", "body": "<markdown>", "based_on": ["PRB-0004", "p1"], "question": "optional" } ],
  "manual_steps": [ { "signature": "kebab-case-name-of-a-deterministic-step-you-did-by-hand", "note": "..." } ]
}
Evidence (required on create/update/supersede/conflict): [{ "quote": "verbatim text from the input", "loc": "00:14:32 Ana | L120 | msg 4" }]
  Quotes are checked against the input; use "..." between non-adjacent fragments.
Operations:
  { "op":"create", "ref":"f1", "kind":"fact|requirement|decision|problem|task|question|idea", "title":"...", "body":"...",
    "basis":"fact|assumption|opinion|proposal", "confidence":"high|medium|low", "key":"area.subject.aspect",
    "status":"(optional; default initial; never 'accepted')", "reported":true, "severity":"critical|high|medium|low",
    "category":"bug|risk|issue|...", "tags":["..."], "links":{"depends_on":["REQ-0012"],"relates":["p1"],"conflicts_with":[]},
    "evidence":[...], "needs_approval":false }
  { "op":"update", "id":"TSK-0012", "set":{"status":"done"}, "evidence":[...] }           fields: ${UPDATABLE.join(', ')}
  { "op":"supersede", "id":"FCT-0003", "by":"f1", "evidence":[...] }                       old → superseded, new.supersedes old
  { "op":"link", "from":"PRB-0019", "rel":"depends_on|relates|conflicts_with", "to":"PRB-0004" }
  { "op":"conflict", "a":"f2", "b":"REQ-0004", "note":"why they contradict", "evidence":[...], "needs_approval":true }
  { "op":"ask_owner", "text":"question", "options":["..."], "needs_rule":false, "proposed_rule":{...rule...} }
  { "op":"propose_rule", "title":"...", "applies":"...", "rule":"...", "rationale":"..." }
  { "op":"profile_update", "section":"Aliases", "lines":["- canonical term: alias, alias"], "rationale":"..." }
  { "op":"external_action", "action":"post a comment on issue 812", "target":"...", "draft":"..." }
  { "op":"change_proposal", "target":"path in a project repository", "description":"...", "diff":"unified diff (optional)" }
Refs ("f1") name records created in this changeset; IDs are allocated by the engine. Add "needs_approval": true to
escalate any operation. Decisions and requirements are always created "proposed"; only the owner accepts them.`;

// ── quote verification ──────────────────────────────────────────────────────────────────────
const MARKERS = /\[(?:L\d+|\d{1,2}:\d{2}(?::\d{2})?[^\]]*|msg \d+[^\]]*)\]\s?/g;
export const normQuote = (s) => String(s).replace(MARKERS, ' ').toLowerCase().replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"')
  .replace(/[–—]/g, '-').replace(/[*_>#|]/g, ' ').replace(/\s+/g, ' ').trim();
export function quoteInText(quote, normText) {
  const parts = String(quote).split(/\.\.\.|…/).map(normQuote).filter((x) => x.length >= 3);
  return parts.length > 0 && parts.every((x) => normText.includes(x));
}

// ── validation and classification ───────────────────────────────────────────────────────────
export function loadDraft(p, item) {
  const f = join(itemDir(p, item), 'changeset.json');
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

export function submit(p, item, raw, { append = false } = {}) {
  let cs;
  try { cs = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { throw new PsiError(`changeset is not valid JSON: ${e.message}`, 1, 'psi schema'); }
  if (!cs || typeof cs !== 'object' || Array.isArray(cs)) throw new PsiError('changeset must be a JSON object', 1, 'psi schema');
  const meta = readMeta(p, item);
  if (['trashed'].includes(meta.status)) throw new PsiError(`${item} is already processed`, 1);
  const prev = append ? loadDraft(p, item) : null;
  const merged = prev ? {
    ...prev, ...cs,
    ops: [...(prev.ops ?? []), ...(cs.ops ?? [])], outputs: [...(prev.outputs ?? []), ...(cs.outputs ?? [])],
    manual_steps: [...(prev.manual_steps ?? []), ...(cs.manual_steps ?? [])],
    rules_applied: [...new Set([...(prev.rules_applied ?? []), ...(cs.rules_applied ?? [])])],
  } : cs;
  atomicWrite(join(itemDir(p, item), 'changeset.json'), `${JSON.stringify(merged, null, 2)}\n`);
  return check(p, item);
}

const isStr = (x, min = 1) => typeof x === 'string' && x.trim().length >= min;
const active = (e) => e && !INACTIVE.has(e.status);

/**
 * Validate and classify a changeset. ctx: { index, normText (null = cannot verify quotes), ownerApproved }.
 * Returns { ok, errors, warnings, ops:[{...op, i, cls, reasons, effects}], outputs, needs_rule, irrelevant }.
 */
export function validate(cs, { index, normText = null, ownerApproved = false }) {
  const errors = []; const warnings = [];
  const recs = index.records;
  if (!['relevant', 'partial', 'irrelevant'].includes(cs.relevance)) errors.push('relevance must be relevant | partial | irrelevant');
  if (!isStr(cs.summary, 10)) errors.push('summary is required (what the input is and what it changes)');
  const ops = (Array.isArray(cs.ops) ? cs.ops : []).map((op, i) => ({ ...op, i, cls: 'auto', reasons: [], effects: [] }));
  if (cs.ops !== undefined && !Array.isArray(cs.ops)) errors.push('ops must be an array');
  const refs = {};
  for (const o of ops) {
    if (o.op !== 'create') continue;
    if (!REF.test(o.ref ?? '')) { o.cls = 'rejected'; o.reasons.push('create needs a ref like "f1" (lowercase, digits, - _)'); continue; }
    if (refs[o.ref]) { o.cls = 'rejected'; o.reasons.push(`ref "${o.ref}" used twice`); continue; }
    refs[o.ref] = o;
  }
  const kindOf = (x) => (refs[x] ? refs[x].kind : recs[x]?.kind);
  const exists = (x) => Boolean(refs[x] || recs[x]);
  const reject = (o, why) => { o.cls = 'rejected'; o.reasons.push(why); };
  const pend = (o, why) => { if (o.cls === 'auto') o.cls = 'pending'; o.reasons.push(why); };
  const confirmed = (id) => Boolean(recs[id]?.confirmed);
  const needEvidence = (o) => {
    if (!Array.isArray(o.evidence) || !o.evidence.length) return reject(o, 'evidence is required: [{ "quote": "...", "loc": "..." }]');
    for (const e of o.evidence) {
      if (!isStr(e?.quote, 3)) return reject(o, 'every evidence item needs a quote');
      if (normText !== null && !quoteInText(e.quote, normText)) return reject(o, `quote not found in the input: "${String(e.quote).slice(0, 80)}"`);
    }
    if (normText === null) o.effects.push('quotes-unverified');
    return true;
  };
  const supersededTargets = new Set(ops.filter((o) => o.op === 'supersede').map((o) => o.id));

  for (const o of ops) {
    if (o.cls === 'rejected') continue;
    if (!OP_TYPES.includes(o.op)) { reject(o, `unknown op "${o.op}" (one of ${OP_TYPES.join(', ')})`); continue; }
    const secrets = findSecrets(JSON.stringify(o));
    if (secrets.length) { reject(o, `contains a credential (${[...new Set(secrets.map((s) => s.type))].join(', ')}); refer to it, never reproduce it`); continue; }
    if ('confirmed' in o || (o.set && 'confirmed' in o.set)) { reject(o, 'only the owner confirms records (psi confirm)'); continue; }
    switch (o.op) {
      case 'create': {
        const K = KINDS[o.kind];
        if (!K || o.kind === 'source') { reject(o, `kind must be one of ${Object.keys(KINDS).filter((k) => k !== 'source').join(', ')}`); break; }
        if (!isStr(o.title) || o.title.length > 160) reject(o, 'title is required (max 160 characters)');
        if (o.body !== undefined && typeof o.body !== 'string') reject(o, 'body must be a string');
        if (!BASIS.includes(o.basis)) reject(o, `basis must be one of ${BASIS.join(', ')}`);
        if (o.confidence !== undefined && !CONFIDENCE.includes(o.confidence)) reject(o, `confidence must be one of ${CONFIDENCE.join(', ')}`);
        if (o.severity !== undefined && !SEVERITY.includes(o.severity)) reject(o, `severity must be one of ${SEVERITY.join(', ')}`);
        if (o.key !== undefined && !KEY.test(o.key)) reject(o, 'key must be lowercase: area.subject.aspect');
        if (o.status !== undefined) {
          if (!K.states.includes(o.status)) reject(o, `status for ${o.kind} must be one of ${K.states.join(', ')}`);
          else if ((OWNER_ONLY[o.kind] ?? []).includes(o.status)) reject(o, `a ${o.kind} cannot be created "${o.status}": it is proposed until the owner confirms it`);
          else if (o.status === 'superseded') reject(o, 'create records as current; use a supersede operation');
        }
        for (const [rel, list] of Object.entries(o.links ?? {})) {
          if (!LINK_RELS.includes(rel) || rel === 'supersedes') { reject(o, `links.${rel} is not a link type (${LINK_RELS.filter((r) => r !== 'supersedes').join(', ')}); use a supersede operation for replacements`); continue; }
          for (const t of [].concat(list)) if (!exists(t)) reject(o, `links.${rel}: unknown target ${t}`);
        }
        if (needEvidence(o) !== true) break;
        if (o.key) {
          const hit = Object.entries(recs).find(([id, e]) => e.key === o.key && active(e) && e.kind !== 'source' && !supersededTargets.has(id)
            && !ops.some((x) => x.op === 'supersede' && x.id === id && x.by === o.ref));
          if (hit) {
            const declared = ops.some((x) => x.op === 'conflict' && [x.a, x.b].includes(o.ref) && [x.a, x.b].includes(hit[0]));
            o.effects.push(`key-conflict:${hit[0]}`);
            if (!declared) warnings.push(`op ${o.i}: key "${o.key}" is already held by ${hit[0]} ("${hit[1].title}"). If it is the same claim, update ${hit[0]} instead; if it contradicts it, the engine records a conflict${confirmed(hit[0]) ? ' for the owner (confirmed record)' : ''}.`);
          }
        }
        if (o.needs_approval) pend(o, 'escalated by the agent');
        break;
      }
      case 'update': {
        const e = recs[o.id];
        if (!e || e.kind === 'source') { reject(o, `unknown record ${o.id}`); break; }
        if (!o.set || typeof o.set !== 'object' || !Object.keys(o.set).length) { reject(o, `set is required (fields: ${UPDATABLE.join(', ')})`); break; }
        const bad = Object.keys(o.set).filter((k) => !UPDATABLE.includes(k));
        if (bad.length) { reject(o, `cannot update ${bad.join(', ')} (fields: ${UPDATABLE.join(', ')})`); break; }
        const s = o.set;
        if (s.status !== undefined) {
          if (!KINDS[e.kind].states.includes(s.status)) reject(o, `status for ${e.kind} must be one of ${KINDS[e.kind].states.join(', ')}`);
          else if ((OWNER_ONLY[e.kind] ?? []).includes(s.status)) reject(o, `only the owner can set a ${e.kind} to "${s.status}" (psi confirm)`);
          else if (s.status === 'superseded') reject(o, 'use a supersede operation');
        }
        if (s.basis !== undefined && !BASIS.includes(s.basis)) reject(o, `basis must be one of ${BASIS.join(', ')}`);
        if (s.key !== undefined && !KEY.test(s.key)) reject(o, 'key must be lowercase: area.subject.aspect');
        if (s.answered_by !== undefined && !exists(s.answered_by)) reject(o, `answered_by: unknown ${s.answered_by}`);
        if (needEvidence(o) !== true) break;
        if (!ownerApproved && s.basis !== undefined && s.basis !== e.basis) pend(o, `basis change ${e.basis} → ${s.basis} needs the owner's approval`);
        if (!ownerApproved && confirmed(o.id)) pend(o, `${o.id} is confirmed by the owner`);
        if (o.needs_approval && !ownerApproved) pend(o, 'escalated by the agent');
        break;
      }
      case 'supersede': {
        const e = recs[o.id];
        if (!e || e.kind === 'source') { reject(o, `unknown record ${o.id}`); break; }
        if (!KINDS[e.kind].states.includes('superseded')) { reject(o, `a ${e.kind} is not superseded; update its status instead`); break; }
        if (!exists(o.by)) { reject(o, `by: unknown ${o.by}`); break; }
        if (kindOf(o.by) !== e.kind) { reject(o, `${o.by} is a ${kindOf(o.by)}; it can only supersede a record of the same kind`); break; }
        if (!active(e)) warnings.push(`op ${o.i}: ${o.id} is already ${e.status}`);
        if (needEvidence(o) !== true) break;
        if (!ownerApproved && confirmed(o.id)) pend(o, `${o.id} is confirmed by the owner; replacing it needs approval`);
        if (o.needs_approval && !ownerApproved) pend(o, 'escalated by the agent');
        break;
      }
      case 'link': {
        if (!LINK_RELS.includes(o.rel) || o.rel === 'supersedes') { reject(o, `rel must be ${LINK_RELS.filter((r) => r !== 'supersedes').join(' | ')}`); break; }
        if (!exists(o.from) || !exists(o.to)) { reject(o, `unknown ${exists(o.from) ? o.to : o.from}`); break; }
        if (o.from === o.to) { reject(o, 'a record cannot link to itself'); break; }
        if (!ownerApproved && confirmed(o.from)) pend(o, `${o.from} is confirmed; link from the other side or ask for approval`);
        if (o.needs_approval && !ownerApproved) pend(o, 'escalated by the agent');
        break;
      }
      case 'conflict': {
        if (!exists(o.a) || !exists(o.b)) { reject(o, `unknown ${exists(o.a) ? o.b : o.a}`); break; }
        if (!isStr(o.note, 5)) reject(o, 'note is required: why the two contradict');
        if (o.evidence !== undefined && needEvidence(o) !== true) break;
        const material = o.needs_approval || confirmed(o.a) || confirmed(o.b) || ['requirement', 'decision'].includes(kindOf(o.a)) || ['requirement', 'decision'].includes(kindOf(o.b));
        if (material && !ownerApproved) o.effects.push('owner-review');
        break;
      }
      case 'ask_owner':
        if (!isStr(o.text, 5)) reject(o, 'text is required');
        o.cls = 'pending'; o.reasons.push(o.needs_rule ? 'no rule covers this: the owner decides' : 'question for the owner');
        break;
      case 'propose_rule':
        if (!isStr(o.title) || !isStr(o.rule, 10) || !isStr(o.rationale, 5)) reject(o, 'title, rule and rationale are required');
        else { o.cls = 'pending'; o.reasons.push('new rules need the owner\'s approval'); }
        break;
      case 'profile_update':
        if (!isStr(o.section) || !Array.isArray(o.lines) || !o.lines.length) reject(o, 'section and lines are required');
        else { o.cls = 'pending'; o.reasons.push('PROJECT.md changes need the owner\'s approval'); }
        break;
      case 'external_action':
        if (!isStr(o.action)) reject(o, 'action is required');
        else { o.cls = 'pending'; o.reasons.push('external actions are prepared, never performed'); }
        break;
      case 'change_proposal':
        if (!isStr(o.target) || !isStr(o.description)) reject(o, 'target and description are required');
        else { o.cls = 'pending'; o.reasons.push('changes outside the knowledge store need the owner\'s approval'); }
        break;
      default: break;
    }
    if (ownerApproved && o.cls === 'pending' && ['create', 'update', 'supersede', 'link'].includes(o.op)) { o.cls = 'auto'; o.reasons.push('approved by the owner'); }
  }
  // operations that depend on a pending create are pending too
  for (let changed = true; changed;) {
    changed = false;
    const pendingRefs = new Set(ops.filter((o) => o.op === 'create' && o.cls === 'pending').map((o) => o.ref));
    for (const o of ops) {
      if (o.cls !== 'auto') continue;
      const targets = [o.by, o.from, o.to, o.a, o.b, o.set?.answered_by, ...Object.values(o.links ?? {}).flat()].filter(Boolean);
      const dep = targets.find((t) => pendingRefs.has(t));
      if (dep) { o.cls = 'pending'; o.reasons.push(`depends on ${dep}, which awaits approval`); changed = true; }
    }
  }
  const outputs = (Array.isArray(cs.outputs) ? cs.outputs : []).map((out, i) => {
    const r = { ...out, i, ok: true, reasons: [] };
    if (!/^[a-z][a-z0-9-]*$/.test(out.kind ?? '')) { r.ok = false; r.reasons.push('kind must be kebab-case, e.g. bug-analysis'); }
    if (!isStr(out.title) || !isStr(out.body, 20)) { r.ok = false; r.reasons.push('title and body are required'); }
    if (findSecrets(JSON.stringify(out)).length) { r.ok = false; r.reasons.push('contains a credential'); }
    for (const b of out.based_on ?? []) if (!exists(b)) { r.ok = false; r.reasons.push(`based_on: unknown ${b}`); }
    return r;
  });
  for (const ms of Array.isArray(cs.manual_steps) ? cs.manual_steps : []) if (!/^[a-z0-9][a-z0-9-]*$/.test(ms?.signature ?? '')) errors.push('manual_steps[].signature must be kebab-case');
  const needs_rule = ops.some((o) => o.op === 'ask_owner' && o.needs_rule && o.cls !== 'rejected');
  if (cs.relevance === 'irrelevant' && ops.some((o) => o.op !== 'ask_owner')) errors.push('an irrelevant input must not create knowledge (only ask_owner is allowed)');
  if (cs.relevance !== 'irrelevant' && !ops.length && !needs_rule) warnings.push('no operations: nothing will be recorded except the source note');
  for (const o of ops) if (o.cls === 'rejected') errors.push(`op ${o.i} (${o.op}): ${o.reasons.join('; ')}`);
  for (const r of outputs) if (!r.ok) errors.push(`output ${r.i}: ${r.reasons.join('; ')}`);
  return { ok: errors.length === 0, errors, warnings, ops, outputs, needs_rule, irrelevant: cs.relevance === 'irrelevant', refs: Object.keys(refs) };
}

export function check(p, item) {
  const cs = loadDraft(p, item);
  if (!cs) throw new PsiError(`no changeset submitted for ${item}`, 1, `psi submit ${item} <<'EOF' { ... } EOF   (format: psi schema)`);
  const meta = readMeta(p, item);
  const text = readFileSync(join(itemDir(p, item), 'text.md'), 'utf8');
  return validate(cs, { index: readIndex(p), normText: meta.agent_read ? null : normQuote(text) });
}

export function formatCheck(res) {
  const lines = [];
  const by = (c) => res.ops.filter((o) => o.cls === c);
  const label = (o) => `${o.i}. ${o.op} ${o.ref ?? o.id ?? o.from ?? o.a ?? ''}${o.kind ? ` (${o.kind})` : ''}${o.title ? ` "${String(o.title).slice(0, 70)}"` : ''}`;
  lines.push(`check: ${res.ok ? 'OK' : 'NOT OK'} · auto ${by('auto').length} · pending ${by('pending').length} · rejected ${by('rejected').length} · outputs ${res.outputs.length}${res.needs_rule ? ' · NEEDS RULE (nothing will be applied)' : ''}`);
  for (const o of by('auto')) lines.push(`  auto     ${label(o)}${o.effects.length ? `  [${o.effects.join(', ')}]` : ''}`);
  for (const o of by('pending')) lines.push(`  pending  ${label(o)} — ${o.reasons.join('; ')}`);
  for (const o of by('rejected')) lines.push(`  REJECTED ${label(o)} — ${o.reasons.join('; ')}`);
  for (const w of res.warnings) lines.push(`  warning: ${w}`);
  for (const e of res.errors.filter((x) => !/^op \d+ /.test(x))) lines.push(`  error: ${e}`);
  if (res.ok) lines.push('next: psi commit <ITEM>'); else lines.push('fix the changeset and resubmit (psi submit replaces the draft; --append adds to it)');
  return lines.join('\n');
}

// ── building a commit ───────────────────────────────────────────────────────────────────────
const uniq = (a) => [...new Set(a.filter(Boolean))];
const clone = (x) => JSON.parse(JSON.stringify(x));

function pendingSummary(type, ops, extra = {}) {
  const d = (o) => `${o.op} ${o.ref ?? o.id ?? o.a ?? ''}${o.kind ? ` ${o.kind}` : ''}${o.title ? ` "${String(o.title).slice(0, 60)}"` : ''}`;
  if (type === 'approval') return `${ops.length} change(s) need approval: ${ops.map((o) => `${d(o)} (${o.reasons.filter((r) => r !== 'approved by the owner').join('; ')})`).join(' · ')}`;
  if (type === 'conflict') return `contradiction: ${ops[0].a} vs ${ops[0].b}: ${ops[0].note}`;
  if (type === 'question' || type === 'needs_rule') return ops[0].text;
  if (type === 'rule') return `new rule: ${ops[0].title}`;
  if (type === 'profile') return `PROJECT.md ${ops[0].section}: ${ops[0].lines.join(' | ').slice(0, 120)}`;
  if (type === 'external_action') return `external action: ${ops[0].action}`;
  if (type === 'change') return `change outside the store: ${ops[0].target}: ${ops[0].description}`;
  if (type === 'key-conflict') return `key collision on "${extra.key}": ${extra.a} vs ${extra.b}`;
  return type;
}

/**
 * Turn validated auto operations into file writes. Returns everything the transaction needs.
 * ctx: { p, index, store, srcId, tx, date, ownerNote }
 */
export function applyOps(ctx, ops, idMap) {
  const { p, index, srcId, tx, date } = ctx;
  const changed = new Map();
  const load = (id) => {
    if (changed.has(id)) return changed.get(id);
    const r = clone(readRecord(p, id, index).record);
    changed.set(id, r); return r;
  };
  const R = (x) => idMap[x] ?? x;
  const hist = (r, what) => { r.history = [...(r.history ?? []), `${date} ${what} (${srcId}, ${tx})`]; r.updated = date; if (srcId && !r.sources.includes(srcId)) r.sources = [...r.sources, srcId]; };
  const ev = (o) => (o.evidence ?? []).map((e) => ({ quote: e.quote, ...(e.loc ? { loc: String(e.loc) } : {}), source: srcId }));
  const created = []; const updated = new Set(); const keyConflicts = [];
  for (const o of ops.filter((x) => x.op === 'create')) {
    const id = idMap[o.ref];
    const links = Object.fromEntries(LINK_RELS.filter((r) => r !== 'supersedes').map((r) => [r, uniq([].concat(o.links?.[r] ?? []).map(R))]));
    const rec = {
      id, kind: o.kind, title: o.title.trim(), status: o.status ?? KINDS[o.kind].initial, key: o.key, basis: o.basis,
      confidence: o.confidence ?? 'medium', reported: o.reported ? true : undefined, category: o.category, severity: o.severity,
      sources: [srcId], ...links, supersedes: [], tags: uniq(o.tags ?? []), created: date, updated: date,
      text: String(o.body ?? '').trim(), evidence: ev(o), history: [`${date} created from ${srcId} (${tx})${ctx.via ? ` via ${ctx.via}` : ''}`],
    };
    for (const eff of o.effects) {
      if (!eff.startsWith('key-conflict:')) continue;
      const other = eff.split(':')[1];
      rec.conflicts_with = uniq([...rec.conflicts_with, other]);
      if (rec.kind === 'fact') rec.status = 'disputed';
      keyConflicts.push({ a: id, b: other, key: o.key });
    }
    changed.set(id, rec); created.push(id);
  }
  for (const o of ops.filter((x) => x.op !== 'create')) {
    if (o.op === 'update') {
      const r = load(o.id); const s = o.set;
      const notes = [];
      for (const [k, v] of Object.entries(s)) {
        if (k === 'body') { r.text = String(v).trim(); notes.push('body'); }
        else if (k === 'tags') { r.tags = uniq(v); notes.push('tags'); }
        else if (k === 'answered_by') { r.answered_by = R(v); notes.push(`answered by ${R(v)}`); }
        else { notes.push(`${k} ${r[k] ?? '∅'} → ${v}`); r[k] = v; }
      }
      r.evidence = [...(r.evidence ?? []), ...ev(o)];
      hist(r, `updated: ${notes.join(', ')}`); updated.add(o.id);
    } else if (o.op === 'supersede') {
      const old = load(o.id); const by = R(o.by);
      old.status = 'superseded'; old.superseded_by = by; old.evidence = [...(old.evidence ?? []), ...ev(o)];
      hist(old, `superseded by ${by}`); updated.add(o.id);
      const nw = load(by); nw.supersedes = uniq([...(nw.supersedes ?? []), o.id]); if (!created.includes(by)) { hist(nw, `supersedes ${o.id}`); updated.add(by); }
    } else if (o.op === 'link') {
      const r = load(R(o.from)); r[o.rel] = uniq([...(r[o.rel] ?? []), R(o.to)]);
      if (!created.includes(R(o.from))) { hist(r, `linked ${o.rel} ${R(o.to)}`); updated.add(R(o.from)); }
    } else if (o.op === 'conflict') {
      for (const [x, y] of [[R(o.a), R(o.b)], [R(o.b), R(o.a)]]) {
        if (index.records[x]?.confirmed) continue; // confirmed side untouched; the inverse link is derived
        const r = load(x); r.conflicts_with = uniq([...(r.conflicts_with ?? []), y]);
        if (r.kind === 'fact' && r.status === 'current') r.status = 'disputed';
        if (o.evidence) r.evidence = [...(r.evidence ?? []), ...ev(o)];
        if (!created.includes(x)) { hist(r, `conflicts with ${y}: ${o.note}`); updated.add(x); }
      }
    }
  }
  return { changed, created, updated: [...updated].filter((x) => !created.includes(x)), keyConflicts };
}

export function recordWrites(p, changed, index) {
  const writes = []; const entries = {};
  for (const [id, r] of changed) {
    for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k];
    const text = serializeRecord(r);
    const file = index.records[id]?.file ?? recordFile(r);
    writes.push({ type: 'write', path: file, content: text });
    entries[id] = indexEntry(r, file, sha256(text));
  }
  return { writes, entries };
}

function pendingFile(pnd) { return { type: 'write', path: `pending/${pnd.id}.json`, content: `${JSON.stringify(pnd, null, 2)}\n` }; }

function outputDoc(out, { id, srcId, item, tx, hashes, date }) {
  const based = (out.based_on ?? []).map((b) => `${b}@${(hashes[b] ?? '').slice(0, 12)}`);
  const fm = ['---', `id: ${id}`, `kind: ${out.kind}`, `title: ${JSON.stringify(out.title)}`, `created: ${date}`, `source: ${srcId ?? ''}`,
    `item: ${item ?? ''}`, `tx: ${tx}`, `based_on: [${based.join(', ')}]`, ...(out.question ? [`question: ${JSON.stringify(out.question)}`] : []), '---'];
  return `${fm.join('\n')}\n\n# ${out.title}\n\n${String(out.body).trim()}\n`;
}

/** Build output files. Returns { writes, ids }. */
export function buildOutputs(p, outputs, { store, index, entries = {}, srcId, item, tx, idMap = {} }) {
  const writes = []; const ids = [];
  const date = today();
  for (const out of outputs) {
    const id = allocate(store, 'OUT');
    const based = (out.based_on ?? []).map((b) => idMap[b] ?? b);
    const hashes = Object.fromEntries(based.map((b) => [b, entries[b]?.hash ?? index.records[b]?.hash ?? '']));
    writes.push({ type: 'write', path: `outputs/${id}-${slug(out.title)}.md`, content: outputDoc({ ...out, based_on: based }, { id, srcId, item, tx, hashes, date }) });
    ids.push(id);
  }
  return { writes, ids };
}

// ── commit ──────────────────────────────────────────────────────────────────────────────────
export function commit(p, item, { via = 'agent', run = null } = {}) {
  const result = withLock(p, () => commitLocked(p, item, { via, run }));
  if (result.finalize) {
    const fin = finalizeItem(p, item);
    result.receipt.raw = fin;
  }
  return result.receipt;
}

function commitLocked(p, item, { via, run }) {
  const meta = readMeta(p, item);
  if (!['new', 'processing', 'failed'].includes(meta.status)) throw new PsiError(`${item} is ${meta.status}; nothing to commit`, 1, meta.status === 'needs_rule' ? 'the owner must settle the rule first; then psi reprocess' : undefined);
  const cs = loadDraft(p, item);
  if (!cs) throw new PsiError(`no changeset submitted for ${item}`, 1, `psi submit ${item}`);
  const index = readIndex(p); const store = readStore(p);
  const text = readFileSync(join(itemDir(p, item), 'text.md'), 'utf8');
  const res = validate(cs, { index, normText: meta.agent_read ? null : normQuote(text) });
  if (!res.ok) throw new PsiError(`changeset for ${item} is not valid:\n  ${res.errors.join('\n  ')}`, 1, `psi check ${item}`);
  const tx = allocate(store, 'RUN'); const date = today();
  const ops = []; const events = []; const pendings = [];
  const mkPending = (type, list, extra = {}) => {
    const id = allocate(store, 'PND');
    const pnd = { id, type, status: 'open', item, source: null, tx, created: now(), summary: pendingSummary(type, list, extra), ops: list.map((o) => { const c = { ...o }; delete c.cls; delete c.effects; return c; }), ...extra };
    pendings.push(pnd); return pnd;
  };

  if (res.needs_rule) {
    for (const o of res.ops.filter((x) => x.op === 'ask_owner' && x.needs_rule)) mkPending('needs_rule', [o], { options: o.options ?? [], proposed_rule: o.proposed_rule ?? null });
    meta.status = 'needs_rule'; meta.history = [...(meta.history ?? []), `${now()} needs_rule: ${pendings.map((x) => x.id).join(', ')}`];
    ops.push(...pendings.map(pendingFile), { type: 'write', path: `inbox/${item}/meta.json`, content: `${JSON.stringify(meta, null, 2)}\n` },
      { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` });
    events.push({ type: 'needs-rule', item, tx, pending: pendings.map((x) => x.id), summary: cs.summary, manual_steps: cs.manual_steps ?? [], via, ...(run ? { run } : {}) });
    transact(p, tx, ops, events);
    return { receipt: { item, tx, status: 'needs_rule', pending: pendings.map((x) => ({ id: x.id, type: x.type, summary: x.summary })) } };
  }

  const srcId = allocate(store, 'SRC');
  const auto = res.ops.filter((o) => o.cls === 'auto');
  const idMap = {};
  for (const o of auto.filter((x) => x.op === 'create')) idMap[o.ref] = allocate(store, KINDS[o.kind].prefix);
  const ctx = { p, index, store, srcId, tx, date, via };
  const applied = applyOps(ctx, auto, idMap);

  // pending items
  const pendOps = res.ops.filter((o) => o.cls === 'pending');
  const approvalOps = pendOps.filter((o) => ['create', 'update', 'supersede', 'link'].includes(o.op));
  if (approvalOps.length) mkPending('approval', approvalOps, { refs: idMap });
  for (const o of pendOps.filter((x) => x.op === 'ask_owner')) mkPending('question', [o], { options: o.options ?? [] });
  for (const o of pendOps.filter((x) => x.op === 'propose_rule')) mkPending('rule', [o]);
  for (const o of pendOps.filter((x) => x.op === 'profile_update')) mkPending('profile', [o]);
  for (const o of pendOps.filter((x) => x.op === 'external_action')) mkPending('external_action', [o]);
  for (const o of pendOps.filter((x) => x.op === 'change_proposal')) mkPending('change', [o]);
  for (const o of auto.filter((x) => x.op === 'conflict' && x.effects.includes('owner-review'))) mkPending('conflict', [{ ...o, a: idMap[o.a] ?? o.a, b: idMap[o.b] ?? o.b }]);
  for (const k of applied.keyConflicts) {
    if (auto.some((o) => o.op === 'conflict' && [idMap[o.a] ?? o.a, idMap[o.b] ?? o.b].includes(k.a))) continue;
    mkPending('conflict', [{ op: 'conflict', a: k.a, b: k.b, note: `both state "${k.key}"; the engine detected the collision` }], { key: k.key, detected_by: 'engine' });
  }
  for (const pnd of pendings) pnd.source = srcId;

  // records, outputs, source record, index
  const { writes, entries } = recordWrites(p, applied.changed, index);
  const outs = buildOutputs(p, res.outputs, { store, index, entries, srcId, item, tx, idMap });
  const quotes = [...applied.changed.values()].flatMap((r) => (r.evidence ?? []).filter((e) => e.source === srcId).map((e) => ({ quote: e.quote, loc: e.loc, source: r.id })));
  const src = {
    id: srcId, kind: 'source', title: meta.title || meta.filename, status: 'recorded', format: meta.format, origin: meta.origin,
    filename: meta.filename, received: meta.received, sha256: meta.sha256, simhash: meta.simhash ?? undefined, size: meta.size,
    adapter: `${meta.adapter}@${meta.adapter_version}`, item, tx, via, relevance: cs.relevance,
    produced: [...applied.created, ...applied.updated], pending: pendings.map((x) => x.id),
    secrets: (meta.secrets ?? []).map((s) => `${s.type}:${s.count}`), near_duplicate_of: meta.near_duplicate_of ?? undefined,
    raw: 'awaiting verification', created: date, updated: date, text: cs.summary, evidence: quotes,
    history: [`${date} recorded (${tx}) via ${via}`],
  };
  const srcText = serializeRecord(src);
  const newIndex = { ...index, built: now(), records: { ...index.records, ...entries, [srcId]: indexEntry(src, `sources/${srcId}.md`, sha256(srcText)) } };
  meta.status = 'committed'; meta.src = srcId; meta.tx = tx; delete meta.lease;
  meta.history = [...(meta.history ?? []), `${now()} committed as ${srcId} (${tx})`];
  ops.push(...writes, { type: 'write', path: `sources/${srcId}.md`, content: srcText }, ...pendings.map(pendingFile), ...outs.writes,
    { type: 'write', path: 'index.json', content: JSON.stringify(newIndex) },
    { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` },
    { type: 'write', path: `inbox/${item}/meta.json`, content: `${JSON.stringify(meta, null, 2)}\n` });
  const ev = {
    type: 'commit', item, tx, src: srcId, via, adapter: meta.adapter, project_adapter: meta.project_adapter, format: meta.format,
    relevance: cs.relevance, created: applied.created, updated: applied.updated, pending: pendings.map((x) => x.id), outputs: outs.ids,
    key_conflicts: applied.keyConflicts.length, manual_steps: cs.manual_steps ?? [], rules_applied: cs.rules_applied ?? [],
    ops_auto: auto.length, ops_pending: pendOps.length, ...(run ? { run } : {}),
  };
  events.push(ev);
  transact(p, tx, ops, events);

  const v = verifyCommit(p, { srcId, ids: [...applied.created, ...applied.updated], pendings: pendings.map((x) => x.id), outputs: outs.ids });
  const receipt = {
    item, tx, source: srcId, via, relevance: cs.relevance, summary: cs.summary, created: applied.created, updated: applied.updated,
    pending: pendings.map((x) => ({ id: x.id, type: x.type, summary: x.summary })), outputs: outs.ids, key_conflicts: applied.keyConflicts,
    verified: v.ok, verify_errors: v.errors,
  };
  if (!v.ok) {
    setItemStatus(p, item, 'failed', `verification failed: ${v.errors.join('; ')}`);
    return { receipt: { ...receipt, status: 'failed', raw: 'kept (verification failed)' } };
  }
  if (pendings.length) {
    setItemStatus(p, item, 'pending', `${pendings.length} decision(s) awaiting the owner`);
    updateSourceRaw(p, srcId, `kept in inbox: awaiting ${pendings.map((x) => x.id).join(', ')}`);
    return { receipt: { ...receipt, status: 'pending', raw: 'kept until the pending items are resolved' } };
  }
  return { receipt: { ...receipt, status: 'processed' }, finalize: true };
}

export function updateSourceRaw(p, srcId, disposition, extraOps = []) {
  const index = readIndex(p);
  const { record } = readRecord(p, srcId, index);
  record.raw = disposition; record.history = [...record.history, `${today()} raw: ${disposition}`];
  const text = serializeRecord(record);
  const newIndex = { ...index, records: { ...index.records, [srcId]: indexEntry(record, `sources/${srcId}.md`, sha256(text)) } };
  transact(p, `RAW-${srcId}-${Date.now()}`, [{ type: 'write', path: `sources/${srcId}.md`, content: text }, { type: 'write', path: 'index.json', content: JSON.stringify(newIndex) }, ...extraOps],
    [{ type: 'raw', src: srcId, disposition }]);
}

/** Move an item's raw input to trash after verification. Called after commit and after the last pending item is resolved. */
export function finalizeItem(p, item) {
  return withLock(p, () => {
    if (!existsSync(join(itemDir(p, item), 'meta.json'))) return 'already gone';
    const meta = readMeta(p, item);
    const open = listPendingFiles(p).filter((x) => x.item === item && x.status === 'open');
    if (open.length) return `kept: ${open.length} pending`;
    if (meta.src) {
      const v = verifyCommit(p, { srcId: meta.src, ids: [], pendings: [], outputs: [] });
      if (!v.ok) { setItemStatus(p, item, 'failed', `verification failed before trash: ${v.errors.join('; ')}`); return 'kept (verification failed)'; }
      updateSourceRaw(p, meta.src, `trashed ${today()} after verified processing`, trashOps(p, item, `processed as ${meta.src}`));
    } else {
      transact(p, `TRASH-${item}-${Date.now()}`, trashOps(p, item, 'discarded by the owner'), [{ type: 'trashed', item }]);
    }
    return `moved to trash (${join(p.trash, today(), item)})`;
  });
}

export function listPendingFiles(p, { resolved = false } = {}) {
  const dirs = resolved ? ['pending', 'pending/resolved'] : ['pending'];
  return dirs.flatMap((d) => {
    const dir = join(p.dir, d);
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))) : [];
  });
}

// ── verification ────────────────────────────────────────────────────────────────────────────
export function verifyCommit(p, { srcId, ids, pendings, outputs }) {
  const errors = [];
  const { index, problems } = buildIndex(p);
  const stored = readIndex(p);
  errors.push(...problems);
  if (!index.records[srcId]) errors.push(`source ${srcId} missing`);
  for (const id of ids) {
    const e = index.records[id];
    if (!e) { errors.push(`${id} missing`); continue; }
    if (!e.sources.includes(srcId)) errors.push(`${id} does not cite ${srcId}`);
    const r = parseRecord(readFileSync(join(p.dir, e.file), 'utf8'), e.file);
    if (!r.evidence.length) errors.push(`${id} has no evidence`);
    if (findSecrets(readFileSync(join(p.dir, e.file), 'utf8')).length) errors.push(`${id} contains a credential`);
    if (stored.records[id]?.hash !== e.hash) errors.push(`index out of date for ${id}`);
  }
  for (const id of pendings) if (!existsSync(join(p.dir, 'pending', `${id}.json`))) errors.push(`pending ${id} missing`);
  for (const id of outputs) if (!readdirSync(join(p.dir, 'outputs')).some((f) => f.startsWith(`${id}-`))) errors.push(`output ${id} missing`);
  return { ok: errors.length === 0, errors };
}

/** Whole-store integrity check. rebuild: rewrite index.json from the files. */
export function verifyStore(p, { rebuild = false } = {}) {
  const errors = []; const warnings = [];
  const { index, problems } = buildIndex(p);
  errors.push(...problems);
  const stored = readIndex(p);
  const ids = new Set(Object.keys(index.records));
  for (const [id, e] of Object.entries(index.records)) {
    if (stored.records[id]?.hash !== e.hash) (rebuild ? warnings : errors).push(`index differs from file for ${id}${rebuild ? ' (rebuilt)' : ' (psi verify --rebuild)'}`);
    if (e.kind === 'source') continue;
    if (!KINDS[e.kind]?.states.includes(e.status)) errors.push(`${id}: invalid status "${e.status}"`);
    if (!e.sources.length) errors.push(`${id}: no source`);
    for (const s of e.sources) if (!ids.has(s)) errors.push(`${id}: source ${s} missing`);
    for (const rel of LINK_RELS) for (const t of e[rel] ?? []) if (!ids.has(t)) errors.push(`${id}: ${rel} → ${t} missing`);
    if (e.superseded_by && !ids.has(e.superseded_by)) errors.push(`${id}: superseded_by ${e.superseded_by} missing`);
    if (e.status === 'superseded' && !e.superseded_by) warnings.push(`${id}: superseded without superseded_by`);
    if ((OWNER_ONLY[e.kind] ?? []).includes(e.status) && !e.confirmed) errors.push(`${id}: ${e.status} without owner confirmation`);
  }
  for (const id of Object.keys(stored.records)) if (!ids.has(id)) (rebuild ? warnings : errors).push(`index lists ${id} but no file exists`);
  for (const d of ['knowledge', 'sources', 'outputs']) {
    const dir = join(p.dir, d);
    for (const f of existsSync(dir) ? readdirSync(dir) : []) if (findSecrets(readFileSync(join(dir, f), 'utf8')).length) errors.push(`${d}/${f}: contains a credential`);
  }
  for (const f of existsSync(join(p.dir, 'pending')) ? readdirSync(join(p.dir, 'pending')).filter((x) => x.endsWith('.json')) : []) {
    try { JSON.parse(readFileSync(join(p.dir, 'pending', f), 'utf8')); } catch { errors.push(`pending/${f}: invalid JSON`); }
  }
  const store = readStore(p);
  for (const f of ['PROJECT.md', 'rules.md']) {
    const h = existsSync(join(p.dir, f)) ? sha256(readFileSync(join(p.dir, f))) : null;
    if (store.hashes?.[f] && h !== store.hashes[f]) warnings.push(`${f} changed outside psi (fine if you edited it; psi verify --rebuild records the new version)`);
  }
  if (existsSync(join(p.dir, '.journal')) && readdirSync(join(p.dir, '.journal')).length) warnings.push('unfinished transaction journal present (psi recover)');
  if (rebuild) {
    withLock(p, () => {
      atomicWrite(join(p.dir, 'index.json'), JSON.stringify(index));
      const s = readStore(p);
      s.hashes = Object.fromEntries(['PROJECT.md', 'rules.md'].map((f) => [f, sha256(readFileSync(join(p.dir, f)))]));
      atomicWrite(join(p.dir, 'store.json'), `${JSON.stringify(s, null, 2)}\n`);
    });
  }
  return { ok: errors.length === 0, errors, warnings, records: ids.size };
}

export { isHeadless, writeMeta, kindOfId, isId };
