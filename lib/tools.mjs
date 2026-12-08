// tools.mjs — Tool-First machinery: the tool registry (hash-pinned activation), deterministic processors,
// the improvement analysis (`psi improve`) and the 60/30/10 indicators (`psi stats`).
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE_ROOT, PsiError } from './config.mjs';
import { CORE_ADAPTERS, makeContext } from './adapters.mjs';
import { check, commit, listPendingFiles, submit } from './changeset.mjs';
import { itemDir, listInbox, readMeta, setItemStatus } from './intake.mjs';
import { ownerGuard } from './pending.mjs';
import { INACTIVE, appendLog, atomicWrite, now, readIndex, readLog, sha256, withLock } from './store.mjs';
import { terms } from './query.mjs';

export const TOOL_TYPES = ['adapter', 'processor', 'view', 'check'];
export const ENGINE_TOOLS_DIR = join(ENGINE_ROOT, 'tools');
const registryFile = (p) => join(p.dir, 'tools', 'registry.json');
export const readRegistry = (p) => (existsSync(registryFile(p)) ? JSON.parse(readFileSync(registryFile(p), 'utf8')) : { tools: {} });

async function loadModule(file) {
  const h = sha256(readFileSync(file));
  const mod = await import(`${pathToFileURL(file).href}?h=${h}`);
  const t = mod.default ?? mod;
  const problems = [];
  if (!t.meta?.name || !t.meta?.version) problems.push('export meta { name, version, type, description, input, output, limitations }');
  if (!TOOL_TYPES.includes(t.meta?.type)) problems.push(`meta.type must be one of ${TOOL_TYPES.join(', ')}`);
  if (typeof t.detect !== 'function') problems.push('export detect(ctx, meta) → score 0..1');
  if (t.meta?.type === 'adapter' && typeof t.normalize !== 'function') problems.push('an adapter exports normalize(ctx) → { text, format }');
  if (t.meta?.type === 'processor' && typeof t.run !== 'function') problems.push('a processor exports run(ctx, api) → changeset');
  return { tool: t, sha: h, problems };
}

/** All tools: engine (promoted, trusted) and project tools with their activation state. */
export async function discover(p) {
  const out = [];
  for (const [dir, scope] of [[ENGINE_TOOLS_DIR, 'engine'], [join(p.dir, 'tools'), 'project']]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.mjs') && !x.endsWith('.test.mjs')).sort()) {
      const file = join(dir, f); const name = f.replace(/\.mjs$/, '');
      let info;
      try { info = await loadModule(file); } catch (e) { out.push({ name, scope, file, status: 'broken', problems: [e.message.split('\n')[0]] }); continue; }
      const reg = readRegistry(p).tools[name];
      let status = scope === 'engine' ? 'active' : 'draft';
      if (scope === 'project' && reg) status = reg.deactivated ? 'deactivated' : reg.sha256 === info.sha ? 'active' : 'modified (inactive until re-approved)';
      if (info.problems.length) status = 'broken';
      out.push({ name, scope, file, status, sha256: info.sha, meta: info.tool.meta ?? {}, problems: info.problems, tool: info.tool, has_test: existsSync(file.replace(/\.mjs$/, '.test.mjs')) });
    }
  }
  return out;
}

export async function activeTools(p, type) {
  return (await discover(p)).filter((t) => t.status === 'active' && t.meta.type === type)
    .map((t) => ({ ...t.tool, name: t.meta.name, version: t.meta.version, type: t.meta.type, description: t.meta.description }));
}

export async function projectAdapters(p) {
  return (await activeTools(p, 'adapter')).map((t) => ({ name: t.name, version: t.version, type: 'adapter', detect: t.detect, normalize: t.normalize }));
}

export function testTool(p, name) {
  const file = join(p.dir, 'tools', `${name}.test.mjs`);
  if (!existsSync(file)) throw new PsiError(`no test file tools/${name}.test.mjs: every tool needs meaningful tests`, 1);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a parent test runner must not swallow the tool's own result
  const r = spawnSync(process.execPath, ['--test', file], { cwd: join(p.dir, 'tools'), encoding: 'utf8', timeout: 120000, env });
  const ok = r.status === 0;
  appendLog(p, { type: 'tool-test', tool: name, ok });
  return { ok, output: `${r.stdout}${r.stderr}`.trim().split('\n').slice(-25).join('\n') };
}

export async function activate(p, name, { owner }) {
  const words = ownerGuard(owner, 'tools activate');
  const t = (await discover(p)).find((x) => x.name === name && x.scope === 'project');
  if (!t) throw new PsiError(`no project tool tools/${name}.mjs`, 1);
  if (t.problems.length) throw new PsiError(`tool ${name} is broken: ${t.problems.join('; ')}`, 1);
  const tested = testTool(p, name);
  if (!tested.ok) throw new PsiError(`tests of ${name} fail; it cannot be activated\n${tested.output}`, 1);
  return withLock(p, () => {
    const reg = readRegistry(p);
    reg.tools[name] = { version: t.meta.version, type: t.meta.type, sha256: t.sha256, test_sha256: sha256(readFileSync(join(p.dir, 'tools', `${name}.test.mjs`))), activated: now(), owner: words, generic: Boolean(t.meta.generic) };
    atomicWrite(registryFile(p), `${JSON.stringify(reg, null, 2)}\n`);
    appendLog(p, { type: 'tool-activate', tool: name, version: t.meta.version, sha256: t.sha256, owner: words });
    return reg.tools[name];
  });
}

export function deactivate(p, name, { owner }) {
  const words = ownerGuard(owner, 'tools deactivate');
  return withLock(p, () => {
    const reg = readRegistry(p);
    if (!reg.tools[name]) throw new PsiError(`${name} is not registered`, 1);
    reg.tools[name].deactivated = now();
    atomicWrite(registryFile(p), `${JSON.stringify(reg, null, 2)}\n`);
    appendLog(p, { type: 'tool-deactivate', tool: name, owner: words });
    return reg.tools[name];
  });
}

/** Promote a generic, proven project tool into the shared engine (an engine change: owner only). */
export async function promote(p, name, { owner }) {
  const words = ownerGuard(owner, 'promote');
  const t = (await discover(p)).find((x) => x.name === name && x.scope === 'project');
  if (!t || t.status !== 'active') throw new PsiError(`${name} must be an active project tool`, 1);
  if (!t.meta.generic) throw new PsiError(`${name} is not marked generic (meta.generic: true); project-specific tools stay in the project`, 1);
  if (!testTool(p, name).ok) throw new PsiError(`tests of ${name} fail`, 1);
  mkdirSync(ENGINE_TOOLS_DIR, { recursive: true });
  for (const f of [`${name}.mjs`, `${name}.test.mjs`]) {
    if (existsSync(join(ENGINE_TOOLS_DIR, f))) throw new PsiError(`engine already has tools/${f}`, 1);
    copyFileSync(join(p.dir, 'tools', f), join(ENGINE_TOOLS_DIR, f));
  }
  appendLog(p, { type: 'tool-promote', tool: name, owner: words });
  return { promoted: name, to: ENGINE_TOOLS_DIR };
}

// ── deterministic processors: inputs handled with zero inference ────────────────────────────
export async function runProcessors(p, item) {
  const procs = await activeTools(p, 'processor');
  if (!procs.length) return null;
  const meta = readMeta(p, item);
  if (meta.status !== 'new') return null;
  const bytes = readFileSync(join(itemDir(p, item), meta.raw));
  const ctx = { ...makeContext(bytes, meta.filename), normalized: readFileSync(join(itemDir(p, item), 'text.md'), 'utf8') };
  for (const t of procs) {
    let score = 0;
    try { score = Number(t.detect(ctx, meta)) || 0; } catch { score = 0; }
    if (score < 0.5) continue;
    try {
      const index = readIndex(p);
      const api = {
        meta, index: JSON.parse(JSON.stringify(index)),
        byKey: (k) => Object.entries(index.records).filter(([, e]) => e.key === k && !INACTIVE.has(e.status)).map(([id, e]) => ({ id, ...e })),
        find: (pred) => Object.entries(index.records).filter(([id, e]) => pred(e, id)).map(([id, e]) => ({ id, ...e })),
      };
      const cs = await t.run(ctx, api);
      const res = submit(p, item, cs);
      if (!res.ok) { appendLog(p, { type: 'processor-failed', item, tool: t.name, errors: res.errors.slice(0, 5) }); continue; }
      const receipt = commit(p, item, { via: `processor:${t.name}` });
      appendLog(p, { type: 'tool-used', tool: t.name, item });
      return receipt;
    } catch (e) {
      appendLog(p, { type: 'processor-failed', item, tool: t.name, errors: [String(e.message).slice(0, 300)] });
      if (readMeta(p, item).status !== 'new') setItemStatus(p, item, 'new', `processor ${t.name} failed; left for the agent`);
    }
  }
  return null;
}

// ── improvement analysis ────────────────────────────────────────────────────────────────────
export async function improve(p, { minRepeat = 2 } = {}) {
  const log = readLog(p);
  const commits = log.filter((e) => e.type === 'commit' && e.item);
  const proposals = [];
  const push = (category, title, rationale, action) => proposals.push({ id: `IMP-${proposals.length + 1}`, category, title, rationale, action });
  const tools = await discover(p);

  // 1. repeated manual steps → tools
  const steps = {};
  for (const e of log.filter((x) => ['commit', 'needs-rule'].includes(x.type))) for (const m of e.manual_steps ?? []) (steps[m.signature] ??= []).push({ item: e.item, format: e.format, note: m.note, ts: e.ts });
  for (const [sig, uses] of Object.entries(steps)) {
    const covered = tools.find((t) => t.status === 'active' && (t.meta.handles_signature === sig || t.name === sig));
    if (covered) {
      const since = readRegistry(p).tools[covered.name]?.activated ?? '';
      const after = uses.filter((u) => u.ts > since);
      if (after.length) push('tool-not-used', `"${sig}" was still done by hand although ${covered.name} is active`, `${after.length} time(s) since activation (${after.map((u) => u.item).join(', ')})`, `check why ${covered.name} did not match (psi tools)`);
      continue;
    }
    if (uses.length < minRepeat) continue;
    push('new-tool', `automate "${sig}"`, `done by hand ${uses.length} times (${uses.map((u) => u.item).join(', ')}): ${uses[0].note ?? ''}`, `extend an existing tool if one is close; otherwise draft tools/${sig}.mjs + tests (templates/tool.mjs), psi tools test ${sig}, then ask the owner to activate`);
  }
  // 2. recurring agent-processed structured formats → processors / adapters
  const fmt = {};
  for (const e of commits.filter((x) => x.via === 'agent')) (fmt[`${e.format}|${e.adapter}`] ??= []).push(e);
  for (const [k, es] of Object.entries(fmt)) {
    const [format, adapter] = k.split('|');
    if (es.length >= 3 && /^(json|chat-export|transcript|email|code:)/.test(format)) push('processor', `consider a deterministic processor for ${format} inputs`, `${es.length} ${format} inputs (adapter ${adapter}) were processed by the agent`, 'if their structure is stable and the records they produce are predictable, a processor removes inference entirely');
  }
  // 3. recurring needs_rule questions → rules
  const nr = listPendingFiles(p, { resolved: true }).filter((x) => x.type === 'needs_rule');
  if (nr.length >= minRepeat) push('rule', 'recurring situations without a rule', `${nr.length} needs_rule questions: ${nr.slice(-3).map((x) => x.summary).join(' | ')}`, 'propose a rule that covers them (propose_rule)');
  // 4. rediscovery: engine-detected key collisions, near-duplicate records
  const collisions = commits.reduce((n, e) => n + (e.key_conflicts ?? 0), 0);
  if (collisions) push('rediscovery', 'records created for keys that already existed', `${collisions} key collision(s) detected by the engine, not declared by the agent`, 'check related/find before creating; add aliases to PROJECT.md for names that hide existing records');
  const index = readIndex(p);
  const act = Object.entries(index.records).filter(([, e]) => e.kind !== 'source' && !INACTIVE.has(e.status));
  const dups = [];
  for (let i = 0; i < act.length; i += 1) {
    const a = new Set(terms(act[i][1].title));
    for (let j = i + 1; j < act.length; j += 1) {
      if (act[i][1].kind !== act[j][1].kind) continue;
      const linked = [...(act[i][1].relates ?? []), ...(act[i][1].conflicts_with ?? [])].includes(act[j][0]) || [...(act[j][1].relates ?? []), ...(act[j][1].conflicts_with ?? [])].includes(act[i][0]);
      if (linked) continue;
      const b = new Set(terms(act[j][1].title));
      const jac = [...a].filter((x) => b.has(x)).length / Math.max(1, new Set([...a, ...b]).size);
      if (jac >= 0.6) dups.push(`${act[i][0]} ≈ ${act[j][0]}`);
    }
  }
  if (dups.length) push('duplicates', 'possible duplicate records', dups.slice(0, 10).join(', '), 'compare them; supersede or link (needs a changeset; confirmed records need approval)');
  // 5. failures
  const fails = listInbox(p).filter((m) => m.status === 'failed');
  const pfails = log.filter((e) => e.type === 'processor-failed');
  if (fails.length) push('failure', 'failed inbox items', fails.map((m) => `${m.item}: ${m.note ?? ''}`).join(' | '), 'fix the cause, then psi reprocess <ITEM>');
  if (pfails.length) push('failure', 'processor failures', pfails.slice(-3).map((e) => `${e.tool} on ${e.item}: ${(e.errors ?? []).join('; ')}`).join(' | '), 'fix the processor and its tests, then re-approve');
  // 6. unused tools and rules
  const used = new Set(log.filter((e) => e.type === 'tool-used').map((e) => e.tool));
  for (const e of commits) if (e.project_adapter) used.add(e.adapter);
  const reg = readRegistry(p).tools;
  for (const [name, r] of Object.entries(reg)) {
    const after = commits.filter((e) => e.ts > r.activated).length;
    if (!r.deactivated && !used.has(name) && after >= 20) push('retire-tool', `tool ${name} has not been used`, `${after} inputs since activation`, `psi tools deactivate ${name} --owner "..."`);
  }
  if (commits.length >= 20) {
    const ruleUse = new Set(commits.flatMap((e) => e.rules_applied ?? []));
    const rules = (readFileSync(join(p.dir, 'rules.md'), 'utf8').match(/^## (RULE-\d+)/gm) ?? []).map((x) => x.slice(3));
    const unused = rules.filter((r) => !ruleUse.has(r) && Number(r.split('-')[1]) > 11);
    if (unused.length) push('retire-rule', 'rules never applied', unused.join(', '), 'keep, reword or retire them with the owner');
  }
  // 7. promotion candidates
  for (const t of tools.filter((x) => x.scope === 'project' && x.status === 'active' && x.meta.generic)) {
    const n = commits.filter((e) => e.adapter === t.name).length + log.filter((e) => e.type === 'tool-used' && e.tool === t.name).length;
    if (n >= 3) push('promote', `promote ${t.name} to the shared engine`, `generic, active, used ${n} times in this project`, `ask the owner: psi promote ${t.name} --owner "..."`);
  }
  // 8. inference cost trend per format
  const runs = log.filter((e) => e.type === 'agent-item' && e.cost_usd !== undefined);
  const perFmt = {};
  for (const r of runs) (perFmt[r.format] ??= []).push(r.cost_usd);
  for (const [f, xs] of Object.entries(perFmt)) {
    if (xs.length < 4) continue;
    const first = xs.slice(0, 2).reduce((a, b) => a + b, 0) / 2; const last = xs.slice(-2).reduce((a, b) => a + b, 0) / 2;
    if (last >= first * 0.9) push('cost', `inference cost for ${f} is not falling`, `first ${first.toFixed(3)} USD/input, recent ${last.toFixed(3)}`, 'look for repeated work in these runs: a tool, a processor, batching or better retrieval');
  }
  appendLog(p, { type: 'improve', proposals: proposals.length });
  return proposals;
}

// ── 60/30/10 indicators ─────────────────────────────────────────────────────────────────────
export function stats(p) {
  const log = readLog(p);
  const commits = log.filter((e) => e.type === 'commit' && e.item);
  const via = (pre) => commits.filter((e) => String(e.via).startsWith(pre)).length;
  const agent = via('agent'); const proc = via('processor');
  const agentRuns = log.filter((e) => e.type === 'agent-run');
  const cost = agentRuns.reduce((n, e) => n + (e.cost_usd ?? 0), 0);
  const items = agentRuns.reduce((n, e) => n + (e.items?.length ?? 0), 0);
  const manual = commits.filter((e) => e.via === 'agent').reduce((n, e) => n + (e.manual_steps?.length ?? 0), 0);
  const q = log.filter((e) => e.type === 'query' && e.total);
  const focus = q.length ? q.reduce((n, e) => n + (e.returned ?? 0) / e.total, 0) / q.length : null;
  const index = readIndex(p);
  const recs = Object.values(index.records).filter((e) => e.kind !== 'source').length;
  const collisions = commits.reduce((n, e) => n + (e.key_conflicts ?? 0), 0);
  return {
    data: {
      records: recs, sources: Object.values(index.records).filter((e) => e.kind === 'source').length,
      rediscovery_per_100_records: recs ? Math.round((collisions / recs) * 1000) / 10 : 0,
      retrieval_focus: focus === null ? null : `${Math.round(focus * 1000) / 10}% of the store returned per query (avg)`,
    },
    tools: {
      inputs_processed: commits.length, by_processor: proc, by_agent: agent,
      zero_inference_share: commits.length ? `${Math.round((proc / commits.length) * 100)}%` : null,
      manual_steps_per_agent_input: agent ? Math.round((manual / agent) * 100) / 100 : 0,
      active_project_tools: Object.values(readRegistry(p).tools).filter((t) => !t.deactivated).length,
    },
    inference: {
      agent_runs: agentRuns.length, items_in_agent_runs: items, cost_usd: Math.round(cost * 10000) / 10000,
      cost_per_item_usd: items ? Math.round((cost / items) * 10000) / 10000 : null,
      turns_per_item: items ? Math.round((agentRuns.reduce((n, e) => n + (e.turns ?? 0), 0) / items) * 10) / 10 : null,
    },
  };
}
