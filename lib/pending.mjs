// pending.mjs — the pending queue and the owner commands.
// Owner commands refuse to run unattended (PSI_HEADLESS=1) and require the owner's own words (--owner "...").
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PsiError, isHeadless } from './config.mjs';
import {
  applyOps, finalizeItem, listPendingFiles, normQuote, recordWrites, validate,
} from './changeset.mjs';
import { itemDir, readMeta, setItemStatus, trashOps } from './intake.mjs';
import {
  KINDS, OWNER_ONLY, allocate, atomicWrite, indexEntry, now, readIndex, readRecord, readStore, serializeRecord, sha256,
  today, transact, withLock,
} from './store.mjs';

export function ownerGuard(owner, action) {
  if (isHeadless()) throw new PsiError(`${action} is an owner action and is refused in unattended runs`, 4, 'it stays in the pending queue for the next interactive session');
  if (typeof owner !== 'string' || owner.trim().length < 2) throw new PsiError(`${action} needs the owner's explicit instruction: --owner "<the owner's words>"`, 2);
  return owner.trim();
}

export const listPending = (p) => listPendingFiles(p).filter((x) => x.status === 'open');

export function readPending(p, id) {
  const f = join(p.dir, 'pending', `${id}.json`);
  if (!existsSync(f)) {
    const r = join(p.dir, 'pending', 'resolved', `${id}.json`);
    if (existsSync(r)) throw new PsiError(`${id} is already resolved (${JSON.parse(readFileSync(r, 'utf8')).status})`, 1);
    throw new PsiError(`unknown pending item ${id}`, 1, 'psi pending');
  }
  return JSON.parse(readFileSync(f, 'utf8'));
}

const resolveOps = (pnd, status, resolution) => {
  const done = { ...pnd, status, resolved: now(), resolution };
  return [
    { type: 'write', path: `pending/resolved/${pnd.id}.json`, content: `${JSON.stringify(done, null, 2)}\n` },
    { type: 'delete', path: `pending/${pnd.id}.json` },
  ];
};

function appendRule(p, store, rule, owner, from) {
  const id = `RULE-${String(Number(allocate(store, 'RULE').split('-')[1])).padStart(3, '0')}`;
  const f = join(p.dir, 'rules.md');
  const text = `${readFileSync(f, 'utf8').trimEnd()}\n\n## ${id} — ${rule.title}\n- Applies: ${rule.applies ?? 'as stated'}\n- Rule: ${rule.rule}\n- Rationale: ${rule.rationale ?? ''}\n- Approved: ${today()} (owner: ${JSON.stringify(owner)})${from ? ` from ${from}` : ''}\n`;
  store.hashes = { ...store.hashes, 'rules.md': sha256(text) };
  return { op: { type: 'write', path: 'rules.md', content: text }, id };
}

function appendProfile(p, store, section, lines) {
  const f = join(p.dir, 'PROJECT.md');
  let text = readFileSync(f, 'utf8');
  const re = new RegExp(`^## ${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
  const m = text.match(re);
  if (!m) text = `${text.trimEnd()}\n\n## ${section}\n\n${lines.join('\n')}\n`;
  else {
    const start = m.index + m[0].length;
    const next = text.slice(start).search(/^## /m);
    const end = next < 0 ? text.length : start + next;
    text = `${text.slice(0, end).trimEnd()}\n${lines.join('\n')}\n\n${text.slice(end)}`.replace(/\n{3,}/g, '\n\n');
  }
  store.hashes = { ...store.hashes, 'PROJECT.md': sha256(text) };
  return { type: 'write', path: 'PROJECT.md', content: text.endsWith('\n') ? text : `${text}\n` };
}

/** After a pending item closes: trash the raw input if nothing else is open; resume needs_rule items. */
function afterResolution(p, item, { reprocess = false } = {}) {
  if (!item || !existsSync(join(itemDir(p, item), 'meta.json'))) return null;
  const meta = readMeta(p, item);
  const stillOpen = listPending(p).some((x) => x.item === item);
  if (meta.status === 'needs_rule' && reprocess && !stillOpen) { setItemStatus(p, item, 'new', 'rule settled by the owner; ready to reprocess'); return 'ready to reprocess'; }
  if (meta.status === 'pending' && !stillOpen) return finalizeItem(p, item);
  return null;
}

export function approve(p, id, { owner, only } = {}) {
  const words = ownerGuard(owner, 'approve');
  const out = withLock(p, () => {
    const pnd = readPending(p, id);
    const store = readStore(p); const index = readIndex(p);
    const ops = []; const events = [{ type: 'approve', pending: id, pending_type: pnd.type, owner: words }];
    let note = ''; let reprocess = false;
    if (pnd.type === 'approval' || (pnd.type === 'conflict' && pnd.ops[0]?.resolution)) {
      const list = pnd.type === 'conflict' ? pnd.ops[0].resolution : pnd.ops;
      const chosen = only ? list.filter((o, k) => only.includes(k)) : list;
      const refs = pnd.refs ?? {};
      const mapRef = (x) => (typeof x === 'string' && refs[x] ? refs[x] : x);
      const mapped = chosen.map((o) => ({
        ...o, id: mapRef(o.id), by: mapRef(o.by), from: mapRef(o.from), to: mapRef(o.to), a: mapRef(o.a), b: mapRef(o.b),
        ...(o.links ? { links: Object.fromEntries(Object.entries(o.links).map(([k, v]) => [k, [].concat(v).map(mapRef)])) } : {}),
        ...(o.set?.answered_by ? { set: { ...o.set, answered_by: mapRef(o.set.answered_by) } } : {}),
        needs_approval: false,
      }));
      let normText = null;
      if (pnd.item && existsSync(join(itemDir(p, pnd.item), 'text.md'))) {
        const meta = readMeta(p, pnd.item);
        if (!meta.agent_read) normText = normQuote(readFileSync(join(itemDir(p, pnd.item), 'text.md'), 'utf8'));
      }
      const res = validate({ relevance: 'relevant', summary: `owner approval of ${id}`, ops: mapped }, { index, normText, ownerApproved: true });
      if (!res.ok) throw new PsiError(`cannot apply ${id}:\n  ${res.errors.join('\n  ')}`, 1);
      const tx = allocate(store, 'RUN');
      const idMap = {};
      for (const o of res.ops.filter((x) => x.op === 'create')) idMap[o.ref] = allocate(store, KINDS[o.kind].prefix);
      const applied = applyOps({ p, index, store, srcId: pnd.source, tx, date: today(), via: `owner approval ${id}` }, res.ops.filter((x) => x.cls === 'auto'), idMap);
      const { writes, entries } = recordWrites(p, applied.changed, index);
      ops.push(...writes);
      const newRecords = { ...index.records, ...entries };
      if (pnd.source && index.records[pnd.source]) {
        const { record } = readRecord(p, pnd.source, index);
        record.produced = [...new Set([...(record.produced ?? []), ...applied.created, ...applied.updated])];
        record.history = [...record.history, `${today()} ${id} approved by the owner (${tx})`];
        const t = serializeRecord(record);
        ops.push({ type: 'write', path: `sources/${pnd.source}.md`, content: t });
        newRecords[pnd.source] = indexEntry(record, `sources/${pnd.source}.md`, sha256(t));
      }
      ops.push({ type: 'write', path: 'index.json', content: JSON.stringify({ ...index, built: now(), records: newRecords }) });
      events.push({ type: 'commit', tx, via: 'owner-approval', pending: [], created: applied.created, updated: applied.updated, src: pnd.source, manual_steps: [] });
      note = `applied: ${[...applied.created, ...applied.updated].join(', ') || 'nothing'}`;
      ops.push(...resolveOps(pnd, 'approved', { owner: words, applied: [...applied.created, ...applied.updated], only: only ?? null }));
      ops.push({ type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` });
      transact(p, tx, ops, events);
      return { note, item: pnd.item, reprocess };
    }
    if (pnd.type === 'question') throw new PsiError(`${id} is a question: answer it with psi answer ${id} "<answer>" --owner "..."`, 1);
    if (pnd.type === 'rule' || (pnd.type === 'needs_rule' && pnd.proposed_rule)) {
      const rule = pnd.type === 'rule' ? pnd.ops[0] : pnd.proposed_rule;
      if (!rule?.rule) throw new PsiError(`${id} has no complete rule to approve; answer it or add one with psi rule add`, 1);
      const r = appendRule(p, store, rule, words, id);
      ops.push(r.op); note = `added ${r.id}`; reprocess = pnd.type === 'needs_rule';
    } else if (pnd.type === 'needs_rule') {
      throw new PsiError(`${id} has no proposed rule: answer it (psi answer) or add a rule (psi rule add), then psi reprocess ${pnd.item}`, 1);
    } else if (pnd.type === 'profile') {
      ops.push(appendProfile(p, store, pnd.ops[0].section, pnd.ops[0].lines)); note = `PROJECT.md ${pnd.ops[0].section} updated`;
    } else if (pnd.type === 'external_action' || pnd.type === 'change') {
      note = 'approved: carry it out now (in an interactive session) and record the result';
    } else if (pnd.type === 'conflict') {
      note = 'acknowledged: the contradiction stays recorded until a supersede or correction resolves it';
    }
    const tx = `APPROVE-${id}-${Date.now()}`;
    ops.push(...resolveOps(pnd, 'approved', { owner: words, note }), { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` });
    transact(p, tx, ops, events);
    return { note, item: pnd.item, reprocess };
  });
  const after = afterResolution(p, out.item, { reprocess: out.reprocess });
  return { id, note: out.note, item: out.item, after };
}

export function reject(p, id, { owner, reason }) {
  const words = ownerGuard(owner, 'reject');
  const item = withLock(p, () => {
    const pnd = readPending(p, id);
    transact(p, `REJECT-${id}-${Date.now()}`, resolveOps(pnd, 'rejected', { owner: words, reason: reason ?? null }), [{ type: 'reject', pending: id, owner: words, reason }]);
    return pnd.item;
  });
  return { id, item, after: afterResolution(p, item) };
}

export function answer(p, id, text, { owner }) {
  const words = ownerGuard(owner, 'answer');
  if (!text || !String(text).trim()) throw new PsiError('the answer text is required', 2);
  const pnd = withLock(p, () => {
    const x = readPending(p, id);
    transact(p, `ANSWER-${id}-${Date.now()}`, resolveOps(x, 'answered', { owner: words, answer: String(text) }), [{ type: 'answer', pending: id, owner: words, answer: String(text) }]);
    return x;
  });
  return { id, item: pnd.item, type: pnd.type, after: pnd.type === 'needs_rule' ? 'record the answer as a rule (psi rule add) and then psi reprocess' : afterResolution(p, pnd.item) };
}

export function confirm(p, ids, { owner }) {
  const words = ownerGuard(owner, 'confirm');
  return withLock(p, () => {
    const index = readIndex(p); const store = readStore(p);
    const date = today(); const ops = []; const entries = {}; const done = [];
    for (const id of ids) {
      const { record: r, file } = readRecord(p, id, index);
      if (r.kind === 'source') throw new PsiError(`${id} is a source record`, 1);
      if (['superseded', 'rejected', 'dropped', 'retracted'].includes(r.status)) throw new PsiError(`${id} is ${r.status}; it cannot be confirmed`, 1);
      const from = r.status;
      if ((OWNER_ONLY[r.kind] ?? []).length && r.status === 'proposed') r.status = 'accepted';
      if (r.kind === 'fact' && r.status === 'disputed') throw new PsiError(`${id} is disputed; resolve the conflict first`, 1);
      r.confirmed = `${date} owner: ${words}`;
      r.updated = date;
      r.history = [...r.history, `${date} confirmed by the owner${from !== r.status ? ` (${from} → ${r.status})` : ''}: ${JSON.stringify(words)}`];
      const t = serializeRecord(r);
      ops.push({ type: 'write', path: file, content: t }); entries[id] = indexEntry(r, file, sha256(t)); done.push({ id, status: r.status });
    }
    const tx = allocate(store, 'RUN');
    ops.push({ type: 'write', path: 'index.json', content: JSON.stringify({ ...index, built: now(), records: { ...index.records, ...entries } }) },
      { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` });
    transact(p, tx, ops, [{ type: 'confirm', tx, ids, owner: words }]);
    return done;
  });
}

export function retire(p, id, status, { owner, reason }) {
  const words = ownerGuard(owner, 'retire');
  return withLock(p, () => {
    const index = readIndex(p); const store = readStore(p);
    const { record: r, file } = readRecord(p, id, index);
    if (!KINDS[r.kind].states.includes(status)) throw new PsiError(`status for ${r.kind} must be one of ${KINDS[r.kind].states.join(', ')}`, 2);
    if ((OWNER_ONLY[r.kind] ?? []).includes(status)) throw new PsiError(`use psi confirm to accept ${id}`, 2);
    const from = r.status; r.status = status; r.updated = today();
    r.history = [...r.history, `${today()} status ${from} → ${status} by the owner: ${JSON.stringify(words)}${reason ? ` (${reason})` : ''}`];
    const t = serializeRecord(r);
    const tx = allocate(store, 'RUN');
    transact(p, tx, [{ type: 'write', path: file, content: t },
      { type: 'write', path: 'index.json', content: JSON.stringify({ ...index, records: { ...index.records, [id]: indexEntry(r, file, sha256(t)) } }) },
      { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` }], [{ type: 'retire', tx, id, from, to: status, owner: words }]);
    return { id, from, to: status };
  });
}

export function addRule(p, rule, { owner }) {
  const words = ownerGuard(owner, 'rule add');
  if (!rule.title || !rule.rule) throw new PsiError('--title and the rule text are required', 2);
  return withLock(p, () => {
    const store = readStore(p);
    const r = appendRule(p, store, rule, words, null);
    transact(p, `RULE-${Date.now()}`, [r.op, { type: 'write', path: 'store.json', content: `${JSON.stringify(store, null, 2)}\n` }], [{ type: 'rule-add', rule: r.id, owner: words }]);
    return r.id;
  });
}

/** Owner: drop an inbox item without processing it (raw → trash; its open questions close). */
export function discard(p, item, { owner }) {
  const words = ownerGuard(owner, 'discard');
  return withLock(p, () => {
    const open = listPending(p).filter((x) => x.item === item);
    const ops = [...open.flatMap((x) => resolveOps(x, 'rejected', { owner: words, reason: 'item discarded' })), ...trashOps(p, item, `discarded by the owner: ${words}`)];
    transact(p, `DISCARD-${item}-${Date.now()}`, ops, [{ type: 'discard', item, owner: words, closed: open.map((x) => x.id) }]);
    return { item, closed: open.map((x) => x.id) };
  });
}

export function formatPending(list) {
  if (!list.length) return 'pending queue: empty';
  const groups = {};
  for (const x of list) (groups[x.source ?? x.item ?? '-'] ??= []).push(x);
  const lines = [`pending queue: ${list.length} item(s)`];
  for (const [g, xs] of Object.entries(groups)) {
    lines.push(`  from ${g}:`);
    for (const x of xs) lines.push(`    ${x.id} [${x.type}] ${x.summary}${x.options?.length ? `  options: ${x.options.join(' | ')}` : ''}`);
  }
  lines.push('owner: psi approve|reject|answer <PND> --owner "<your words>"; decisions/requirements: psi confirm <IDs> --owner "..."');
  return lines.join('\n');
}

export { atomicWrite };
