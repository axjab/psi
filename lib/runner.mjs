// runner.mjs — unattended operation (headless agent runner, watch, serve), recovery, backup/restore, migration, install.
import { spawn, spawnSync } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync,
  unlinkSync, watch as fsWatch,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { ENGINE_ROOT, PsiError, SCHEMA, config, home, isHeadless, listProjects, projectPaths } from './config.mjs';
import { addInput, itemDir, listInbox, readMeta, recoverInbox, setItemStatus } from './intake.mjs';
import { finalizeItem, listPendingFiles, verifyStore } from './changeset.mjs';
import { ownerGuard } from './pending.mjs';
import { projectAdapters, runProcessors } from './tools.mjs';
import { appendLog, atomicWrite, now, recoverJournals, sha256, storeFile, withLock } from './store.mjs';

export function recoverAll(p) {
  const r = withLock(p, () => {
    const j = recoverJournals(p);
    const i = recoverInbox(p);
    if (j.rolled_forward.length || j.rolled_back.length || i.reset.length || i.removed.length) appendLog(p, { type: 'recover', ...j, ...i });
    return { ...j, ...i };
  });
  // A commit that became durable but was interrupted before verification and trash: finish it now.
  r.finalized = [];
  for (const m of listInbox(p).filter((x) => x.status === 'committed')) {
    const open = listPendingFiles(p).some((x) => x.item === m.item && x.status === 'open');
    if (open) setItemStatus(p, m.item, 'pending', 'recovered after interruption: awaiting the owner');
    else r.finalized.push(`${m.item}: ${finalizeItem(p, m.item)}`);
  }
  return r;
}

/** Move files dropped into projects/<p>/drop/ into the inbox. Returns the add results. */
export async function ingestDrop(p) {
  const d = join(p.dir, 'drop');
  if (!existsSync(d)) return [];
  const adapters = await projectAdapters(p);
  const out = [];
  for (const f of readdirSync(d).filter((x) => !x.startsWith('.')).sort()) {
    const file = join(d, f);
    const st = statSync(file);
    if (!st.isFile() || Date.now() - st.mtimeMs < 1000) continue; // still being written
    const r = addInput(p, { bytes: readFileSync(file), name: f, origin: `drop:${f}` }, { projectAdapters: adapters });
    unlinkSync(file);
    out.push({ file: f, ...r });
  }
  return out;
}

// ── headless agent runner ───────────────────────────────────────────────────────────────────
function shimDir() {
  const dir = join(home(), '.bin');
  mkdirSync(dir, { recursive: true });
  const link = join(dir, 'psi');
  const target = join(ENGINE_ROOT, 'bin', 'psi.mjs');
  try { chmodSync(target, 0o755); } catch { /* read-only install */ }
  let current = null;
  try { current = readlinkSync(link); } catch { /* missing */ }
  if (current !== target) { rmSync(link, { force: true }); symlinkSync(target, link); }
  return dir;
}

function agentWorkspace() {
  const ws = join(home(), '.agent');
  const skills = join(ws, '.claude', 'skills');
  mkdirSync(skills, { recursive: true });
  const link = join(skills, 'psi');
  if (!existsSync(link)) symlinkSync(join(ENGINE_ROOT, 'skill', 'psi'), link);
  return ws;
}

export function agentPrompt(p, items) {
  return [
    `Use the psi skill. UNATTENDED RUN for project "${p.name}": process inbox items ${items.join(', ')} one at a time with the skill's intake procedure`,
    '(psi input → psi related / psi find → write the changeset JSON to ' + join(home(), '.agent', 'drafts', '<ITEM>.json') + ' → psi submit <ITEM> --file <that path> → psi commit).',
    'Never ask questions and never wait. Anything that needs the owner goes into the changeset (ask_owner, needs_approval, propose_rule) and stays in the pending queue. Owner commands are not available.',
    'Finish with one line per item: "<ITEM> <status>", then one line per held item: "needs_confirmation: <gate> <detail> - <resume>".',
  ].join(' ');
}

function agentArgs(p, items, cfg) {
  const drafts = join(home(), '.agent', 'drafts');
  mkdirSync(drafts, { recursive: true });
  const allowed = ['Bash(psi:*)', `Write(/${drafts}/**)`, `Read(/${drafts}/**)`, ...items.map((i) => `Read(/${itemDir(p, i)}/**)`)];
  const cmd = cfg.agent.command;
  const hasPrompt = cmd.some((a) => a.includes('{prompt}'));
  const base = hasPrompt ? cmd : [...cmd, '{prompt}', '--output-format', 'json', '--model', '{model}', '--max-turns', '{max_turns}', '--permission-mode', 'acceptEdits', '--allowedTools', '{allowed_tools...}'];
  const out = [];
  for (const a of base) {
    if (a === '{allowed_tools...}') out.push(...allowed);
    else out.push(a.replace('{prompt}', agentPrompt(p, items)).replace('{model}', cfg.agent.model).replace('{max_turns}', String(cfg.agent.max_turns)));
  }
  return out;
}

function runAgent(p, items, cfg) {
  return new Promise((resolve) => {
    const [bin, ...args] = agentArgs(p, items, cfg);
    const env = { ...process.env, PSI_HEADLESS: '1', PSI_PROJECT: p.name, PATH: `${shimDir()}:${process.env.PATH}` };
    const child = spawn(bin, args, { cwd: agentWorkspace(), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), (cfg.agent.timeout_minutes ?? 30) * 60000);
    child.stdout.on('data', (b) => { out += b; }); child.stderr.on('data', (b) => { err += b; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

/**
 * Process a project's inbox unattended: drop folder → deterministic processors → agent batches.
 * Never asks, never waits; held items end in the pending queue with their raw input kept.
 */
export async function processProject(p, { limit = Infinity, batch, maxCost = Infinity, deterministicOnly = false, report = () => {} } = {}) {
  const cfg = config();
  recoverAll(p);
  const dropped = await ingestDrop(p);
  for (const d of dropped) report(`dropped ${d.file} → ${d.item ?? `duplicate of ${d.duplicate_of}`}`);
  const results = [];
  for (const m of listInbox(p).filter((x) => x.status === 'new').slice(0, limit)) {
    const r = await runProcessors(p, m.item);
    if (r) { results.push({ item: m.item, via: r.via, status: r.status }); report(`${m.item} processed by ${r.via}: ${r.status}`); }
  }
  if (deterministicOnly) return { results, agent_runs: 0, cost_usd: 0 };
  const todo = listInbox(p).filter((x) => x.status === 'new').slice(0, Math.max(0, limit - results.length)).map((x) => x.item);
  const size = Math.max(1, Number(batch ?? cfg.processing.batch) || 1);
  let cost = 0; let runs = 0;
  for (let i = 0; i < todo.length; i += size) {
    if (cost >= maxCost) { report(`cost cap reached (${cost.toFixed(3)} USD); ${todo.length - i} item(s) left for the next run`); break; }
    const items = todo.slice(i, i + size);
    for (const it of items) setItemStatus(p, it, 'processing', 'headless agent run');
    const t0 = Date.now();
    const r = await runAgent(p, items, cfg);
    runs += 1;
    let j = null;
    try { j = JSON.parse(r.out.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? 'null'); } catch { /* non-JSON agent */ }
    const runCost = Number(j?.total_cost_usd ?? 0);
    cost += runCost;
    const u = j?.usage ?? {};
    appendLog(p, {
      type: 'agent-run', items, exit: r.code, cost_usd: runCost, turns: j?.num_turns, seconds: Math.round((Date.now() - t0) / 1000),
      tokens_in: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), tokens_out: u.output_tokens,
      ...(r.code !== 0 ? { error: `${r.err}${j ? '' : r.out}`.slice(0, 500), subtype: j?.subtype } : {}),
    });
    for (const it of items) {
      const m = existsSync(join(itemDir(p, it), 'meta.json')) ? readMeta(p, it) : null;
      const status = m ? m.status : 'processed';
      appendLog(p, { type: 'agent-item', item: it, format: m?.format ?? 'unknown', cost_usd: runCost / items.length, status });
      if (m?.status === 'processing') setItemStatus(p, it, 'failed', `agent run ended without committing (exit ${r.code})${r.err ? `: ${r.err.slice(0, 200)}` : ''}`);
      results.push({ item: it, via: 'agent', status: m?.status === 'processing' ? 'failed' : status });
    }
    const tail = String(j?.result ?? '').split('\n').filter((l) => /^needs_confirmation:|^ITEM-\d+ /.test(l.trim()));
    for (const l of tail) report(l.trim());
  }
  return { results, agent_runs: runs, cost_usd: Math.round(cost * 10000) / 10000 };
}

// ── watch: file events on drop folders ──────────────────────────────────────────────────────
export function watchProjects(names, { processAfter = false, intervalMs = 5000, report = () => {} } = {}) {
  const busy = new Set(); const again = new Set();
  const handles = [];
  const tick = async (name) => {
    if (busy.has(name)) { again.add(name); return; }
    busy.add(name);
    try {
      const p = projectPaths(name);
      const added = await ingestDrop(p);
      for (const a of added) report(`${name}: ${a.file} → ${a.item ?? `duplicate of ${a.duplicate_of}`}`);
      if (processAfter && (added.some((a) => a.item) || listInbox(p).some((m) => m.status === 'new'))) {
        const r = await processProject(p, { report: (l) => report(`${name}: ${l}`) });
        if (r.results.length) report(`${name}: processed ${r.results.length} item(s), ${r.agent_runs} agent run(s), ${r.cost_usd} USD`);
      }
    } catch (e) { report(`${name}: ${e.message}`); } finally {
      busy.delete(name);
      if (again.delete(name)) setTimeout(() => tick(name), 1100);
    }
  };
  for (const name of names) {
    const d = join(projectPaths(name).dir, 'drop');
    mkdirSync(d, { recursive: true });
    let t = null;
    try { handles.push(fsWatch(d, () => { clearTimeout(t); t = setTimeout(() => tick(name), 1200); })); } catch { /* polling only */ }
    handles.push({ close: ((iv) => () => clearInterval(iv))(setInterval(() => tick(name), intervalMs)) });
    tick(name);
  }
  return { close: () => handles.forEach((h) => h.close()), tick };
}

// ── serve: token-protected local HTTP intake ────────────────────────────────────────────────
export function serve({ port = 8787, host = '127.0.0.1', processAfter = false, report = () => {} } = {}) {
  const token = process.env.PSI_SERVE_TOKEN;
  if (!token || token.length < 16) throw new PsiError('PSI_SERVE_TOKEN must be set (at least 16 characters) to start the intake endpoint', 2, 'export PSI_SERVE_TOKEN="$(openssl rand -hex 24)"');
  const want = Buffer.from(`Bearer ${token}`);
  const authed = (h) => { const got = Buffer.from(String(h ?? '')); return got.length === want.length && timingSafeEqual(got, want); };
  const server = createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url, 'http://local');
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, engine: 'psi' });
    const m = url.pathname.match(/^\/projects\/([a-z0-9][a-z0-9_-]{0,62})\/inbox$/);
    if (!m || req.method !== 'POST') return send(404, { error: 'POST /projects/<project>/inbox' });
    if (!authed(req.headers.authorization)) return send(401, { error: 'unauthorized' });
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 25 * 1024 * 1024) { send(413, { error: 'too large (25 MB)' }); req.destroy(); } else chunks.push(c); });
    req.on('end', async () => {
      if (res.writableEnded) return;
      try {
        const p = projectPaths(m[1]);
        if (!existsSync(storeFile(p))) return send(404, { error: `unknown project ${m[1]}` });
        const ct = String(req.headers['content-type'] ?? '');
        const name = String(req.headers['x-filename'] ?? url.searchParams.get('name') ?? `api-${Date.now()}.${ct.includes('json') ? 'json' : ct.includes('html') ? 'html' : 'txt'}`).replace(/[^\w.-]/g, '_');
        const r = addInput(p, { bytes: Buffer.concat(chunks), name, origin: `api:${String(req.headers['x-origin'] ?? req.socket.remoteAddress).slice(0, 120)}` }, { projectAdapters: await projectAdapters(p) });
        report(`${m[1]}: ${name} → ${r.item ?? `duplicate of ${r.duplicate_of}`}`);
        send(r.item ? 201 : 200, r.item ? { item: r.item, status: 'queued' } : { duplicate_of: r.duplicate_of });
        if (processAfter && r.item) processProject(p, { report }).catch((e) => report(`${m[1]}: ${e.message}`));
      } catch (e) { send(e.code === 1 ? 400 : 500, { error: e.message }); }
    });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

// ── backup, restore, migration ──────────────────────────────────────────────────────────────
const stamp = () => now().replace(/[:.]/g, '-');
function hashTree(dir, base = dir, out = {}) {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) hashTree(f, base, out); else if (n !== '.psi-backup.json') out[relative(base, f)] = sha256(readFileSync(f));
  }
  return out;
}

export function backup(p) {
  return withLock(p, () => {
    const dest = join(p.backups, stamp());
    cpSync(p.dir, dest, { recursive: true, filter: (src) => !/[/\\](\.lock|\.journal)$/.test(src) });
    const files = hashTree(dest);
    atomicWrite(join(dest, '.psi-backup.json'), `${JSON.stringify({ project: p.name, created: now(), files }, null, 2)}\n`);
    appendLog(p, { type: 'backup', dest, files: Object.keys(files).length });
    return { dest, files: Object.keys(files).length };
  });
}

export function listBackups(p) {
  return existsSync(p.backups) ? readdirSync(p.backups).filter((d) => existsSync(join(p.backups, d, '.psi-backup.json'))).sort() : [];
}

export function restore(p, snapshot, { owner }) {
  const words = ownerGuard(owner, 'restore');
  const src = join(p.backups, snapshot);
  if (!existsSync(join(src, '.psi-backup.json'))) throw new PsiError(`no backup "${snapshot}" (psi backup --list)`, 1);
  const man = JSON.parse(readFileSync(join(src, '.psi-backup.json'), 'utf8'));
  const actual = hashTree(src);
  const bad = Object.keys(man.files).filter((f) => actual[f] !== man.files[f]);
  if (bad.length) throw new PsiError(`backup ${snapshot} is damaged: ${bad.slice(0, 5).join(', ')}`, 1);
  return withLock(p, () => {
    const aside = join(p.backups, `pre-restore-${stamp()}`);
    renameSync(p.dir, aside);
    cpSync(src, p.dir, { recursive: true, filter: (f) => !f.endsWith('.psi-backup.json') });
    rmSync(join(aside, '.lock'), { force: true });
    appendLog(p, { type: 'restore', snapshot, previous_moved_to: aside, owner: words });
    return { restored: snapshot, previous: aside, verify: verifyStore(p) };
  });
}

/** Store migrations: from schema N to N+1. Empty in 3.0.0 (schema 1 is the first). */
export const MIGRATIONS = {};

export function migrate(p, { migrations = MIGRATIONS, target = SCHEMA } = {}) {
  const s = JSON.parse(readFileSync(storeFile(p), 'utf8'));
  if (s.schema > target) throw new PsiError(`store schema ${s.schema} is newer than this engine (${target}); upgrade the engine`, 2);
  if (s.schema === target) return { from: s.schema, to: target, applied: [] };
  const b = backup(p);
  const applied = [];
  withLock(p, () => {
    for (let v = s.schema; v < target; v += 1) {
      if (!migrations[v]) throw new PsiError(`no migration from schema ${v} to ${v + 1}`, 2);
      migrations[v](p);
      const cur = JSON.parse(readFileSync(storeFile(p), 'utf8'));
      cur.schema = v + 1;
      atomicWrite(storeFile(p), `${JSON.stringify(cur, null, 2)}\n`);
      applied.push(`${v}→${v + 1}`);
    }
    appendLog(p, { type: 'migrate', from: s.schema, to: target, applied, backup: b.dest });
  });
  return { from: s.schema, to: target, applied, backup: b.dest };
}

// ── install and environment checks ──────────────────────────────────────────────────────────
export function install({ binDir = join(homedir(), '.local', 'bin'), skillDir = join(homedir(), '.claude', 'skills') } = {}) {
  const done = [];
  const target = join(ENGINE_ROOT, 'bin', 'psi.mjs');
  chmodSync(target, 0o755);
  mkdirSync(binDir, { recursive: true });
  const link = join(binDir, 'psi');
  rmSync(link, { force: true }); symlinkSync(target, link); done.push(`${link} → ${target}`);
  mkdirSync(skillDir, { recursive: true });
  const sl = join(skillDir, 'psi');
  if (existsSync(sl) && !lstatSync(sl).isSymbolicLink()) throw new PsiError(`${sl} exists and is not a link; move it away first`, 1);
  rmSync(sl, { force: true }); symlinkSync(join(ENGINE_ROOT, 'skill', 'psi'), sl); done.push(`${sl} → ${join(ENGINE_ROOT, 'skill', 'psi')}`);
  return done;
}

export function doctor() {
  const checks = [];
  const add = (ok, what, fix) => checks.push({ ok, what, ...(ok ? {} : { fix }) });
  add(Number(process.versions.node.split('.')[0]) >= 20, `Node ${process.versions.node} (needs 20+)`, 'install Node 20 or newer');
  let h = null;
  try { h = home(); add(true, `PSI_HOME = ${h}`); } catch (e) { add(false, 'PSI_HOME is not set', e.hint); }
  if (h) {
    try { mkdirSync(h, { recursive: true }); add(true, 'PSI_HOME is writable'); } catch { add(false, 'PSI_HOME is not writable', `check permissions of ${h}`); }
    add(true, `projects: ${listProjects().join(', ') || '(none: psi init <name>)'}`);
  }
  const which = (b) => spawnSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' }).stdout.trim();
  add(Boolean(which('psi')), `psi on PATH${which('psi') ? ` (${which('psi')})` : ''}`, 'psi install   (or: npm link in the engine directory)');
  add(Boolean(which('claude')), 'claude CLI available (needed only for unattended processing)', 'install Claude Code, or set agent.command in $PSI_HOME/config.json');
  const skill = join(homedir(), '.claude', 'skills', 'psi');
  add(existsSync(join(skill, 'SKILL.md')), `psi skill installed for interactive sessions (${skill})`, 'psi install');
  add(!isHeadless(), 'interactive mode (PSI_HEADLESS not set)', 'unset PSI_HEADLESS for owner commands');
  return checks;
}
