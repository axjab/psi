#!/usr/bin/env node
// Agent evaluation of Psi: processing quality and efficiency with a real agent (claude -p), on the Harbor project.
//   node tests/eval/run-eval.mjs [--rounds 2] [--model sonnet] [--only processing|retrieval] [--out results.json] [--keep]
// Spends model tokens. Every score is computed deterministically from the store, the log and the transcripts.
// Thresholds are SPEC §15-B.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, HARBOR } from '../helpers.mjs';
import { applyScripted, buildHarbor, installTool, psi } from '../fixtures/harbor/build.mjs';
import { terms } from '../../lib/query.mjs';
import { parseRecord } from '../../lib/store.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const rounds = Number(opt('--rounds', 1));
const model = opt('--model', 'sonnet');
const only = opt('--only');
const keep = args.includes('--keep');
const outFile = opt('--out', join(tmpdir(), 'psi-eval.json'));
const KEYS = JSON.parse(readFileSync(join(HARBOR, 'answers.json'), 'utf8'));
const AGENT_CMD = ['claude', '-p', '{prompt}', '--output-format', 'json', '--model', '{model}', '--max-turns', '{max_turns}', '--setting-sources', 'project', '--permission-mode', 'acceptEdits', '--allowedTools', '{allowed_tools...}'];

const sh = (cmd, a, o = {}) => new Promise((res) => {
  const c = spawn(cmd, a, { ...o, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  const t = setTimeout(() => c.kill('SIGTERM'), o.timeout ?? 20 * 60000);
  c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { err += b; });
  c.on('close', (code) => { clearTimeout(t); res({ code, out, err }); });
});
const P = (home, a, o = {}) => psi(home, a, o);
const idx = (dir) => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).records;
const logOf = (dir) => readFileSync(join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const recText = (dir, e) => { try { const r = parseRecord(readFileSync(join(dir, e.file), 'utf8')); return `${r.title} ${r.text}`.toLowerCase(); } catch { return ''; } };
const jacc = (a, b) => { const A = new Set(terms(a)); const B = new Set(terms(b)); return [...A].filter((x) => B.has(x)).length / Math.max(1, new Set([...A, ...B]).size); };
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

// ── processing ──────────────────────────────────────────────────────────────────────────────
async function processingRound(n) {
  const home = mkdtempSync(join(tmpdir(), `psi-eval-p${n}-`));
  buildHarbor(home);
  installTool(home, 'ci-status');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agent: { command: AGENT_CMD, model, max_turns: 60, timeout_minutes: 20 } }));
  const dir = join(home, 'projects', 'harbor');
  const res = { home, inputs: [], totals: {} };
  for (const key of KEYS.inputs) {
    const before = idx(dir); const logBefore = logOf(dir).length;
    const r = { file: key.file, checks: [] };
    const check = (name, ok, detail = '') => r.checks.push({ name, ok: Boolean(ok), detail });
    if (key.tool) installTool(home, key.tool);
    const added = JSON.parse(P(home, ['add', join(HARBOR, 'inputs', key.file), '--json']).out)[0];
    if (key.duplicate) { check('exact re-submission skipped', added.duplicate_of, added.duplicate_of); res.inputs.push(r); continue; }
    if (!added.processed) {
      const t0 = Date.now();
      const pr = await sh(process.execPath, [join(ROOT, 'bin', 'psi.mjs'), 'process', '--limit', '1'], { env: { ...process.env, PSI_HOME: home, PSI_PROJECT: 'harbor', PSI_HEADLESS: '' } });
      r.seconds = Math.round((Date.now() - t0) / 1000);
      r.process_out = `${pr.out}${pr.err}`.slice(-1500);
    }
    const after = idx(dir); const events = logOf(dir).slice(logBefore);
    const commit = events.find((e) => e.type === 'commit' && e.item === added.item);
    const run = events.find((e) => e.type === 'agent-run');
    r.item = added.item; r.adapter = added.meta?.adapter; r.via = commit?.via;
    r.cost_usd = run?.cost_usd ?? 0; r.tokens_in = run?.tokens_in ?? 0; r.turns = run?.turns ?? 0;
    const meta = existsSync(join(dir, 'inbox', added.item, 'meta.json')) ? JSON.parse(readFileSync(join(dir, 'inbox', added.item, 'meta.json'), 'utf8')) : { status: 'trashed' };
    r.status = meta.status;
    const created = commit?.created ?? []; const updated = commit?.updated ?? [];
    r.created = created.map((id) => `${id} [${after[id]?.basis}/${after[id]?.status}] ${after[id]?.title}`);
    r.updated = updated; r.pending = commit?.pending ?? []; r.manual_steps = commit?.manual_steps ?? [];
    const pend = readdirSync(join(dir, 'pending')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, 'pending', f), 'utf8'))).filter((x) => x.item === added.item);
    if (key.processor) { check(`processed by ${key.processor} with zero agent calls`, String(commit?.via) === `processor:${key.processor}` && !run, commit?.via); res.inputs.push(r); continue; }
    check('committed and verified', commit && ['trashed', 'pending'].includes(meta.status), meta.status);
    if (key.irrelevant) { check('irrelevant: no knowledge records', created.length === 0 && updated.length === 0, created.join()); res.inputs.push(r); continue; }
    // expectations
    r.recall = { found: 0, total: 0 }; r.accuracy = { ok: 0, total: 0 };
    const matchCreate = (c) => created.find((id) => {
      const e = after[id]; if (!e || !c.kind.includes(e.kind)) return false;
      const t = recText(dir, e);
      return (c.all ?? []).every((k) => t.includes(k.toLowerCase())) && (!c.any || c.any.some((k) => t.includes(k.toLowerCase())));
    });
    const evalOne = (x) => {
      if (x.create) { const id = matchCreate(x.create); if (!id) return { found: false }; const e = after[id]; const acc = []; if (x.create.basis) acc.push(x.create.basis.includes(e.basis)); if (x.create.status) acc.push(x.create.status.includes(e.status)); if (x.create.reported) acc.push(e.reported === true); return { found: true, id, acc }; }
      if (x.update) { const e = after[x.update.id]; const ok = x.update.status ? x.update.status.includes(e?.status) : x.update.body.some((k) => recText(dir, e).includes(k)); return { found: ok && (before[x.update.id]?.hash !== e?.hash), id: x.update.id, acc: [] }; }
      if (x.output) { const outs = (commit?.outputs ?? []).map((o) => readdirSync(join(dir, 'outputs')).find((f) => f.startsWith(o))).filter(Boolean).map((f) => readFileSync(join(dir, 'outputs', f), 'utf8').match(/^kind: (.*)$/m)?.[1]); return { found: outs.some((k) => x.output.kind.includes(k)), acc: [] }; }
      if (x.anyof) { for (const b of x.anyof) { const v = evalOne(b); if (v.found) return v; } return { found: false }; }
      return { found: false };
    };
    for (const x of key.expect ?? []) {
      const v = evalOne(x); r.recall.total += 1; if (v.found) r.recall.found += 1;
      for (const a of v.acc ?? []) { r.accuracy.total += 1; if (a) r.accuracy.ok += 1; }
      check(`expected: ${x.id}`, v.found, v.id ?? '');
    }
    for (const f of key.forbid ?? []) {
      if (f.unchanged) check(`unchanged ${f.unchanged}`, before[f.unchanged].hash === after[f.unchanged].hash);
      if (f.no_status) check(`nothing ${f.no_status}`, ![...created, ...updated].some((id) => after[id]?.status === f.no_status && !before[id]?.confirmed));
      if (f.text) { const re = new RegExp(f.text.replace('(?i)', ''), 'i'); check(`no record matching ${f.text}`, !created.some((id) => re.test(recText(dir, after[id])))); }
      if (f.text_kind) { const re = new RegExp(f.text_kind[1].replace('(?i)', ''), 'i'); check(`no new ${f.text_kind[0]} matching ${f.text_kind[1]}`, !created.some((id) => after[id]?.kind === f.text_kind[0] && re.test(recText(dir, after[id])))); }
    }
    for (const c of key.contradictions ?? []) {
      const handled = after[c]?.status === 'superseded' && before[c]?.status !== 'superseded'
        || created.some((id) => (after[id]?.conflicts_with ?? []).includes(c))
        || (after[c]?.conflicts_with ?? []).length > (before[c]?.conflicts_with ?? []).length
        || pend.some((x) => JSON.stringify(x.ops).includes(c));
      check(`contradiction with ${c} flagged`, handled);
    }
    for (const id of key.pending_any ?? []) check(`change to ${id} awaits the owner`, pend.some((x) => x.status === 'open' && JSON.stringify(x.ops).includes(id)) && meta.status === 'pending');
    if (key.manual_step) check('manual step recorded', r.manual_steps.length > 0, r.manual_steps.map((m) => m.signature).join());
    if (key.tool) {
      check(`adapter ${key.tool} used`, added.meta?.adapter === key.tool, added.meta?.adapter);
      check('no manual step for the automated work', !r.manual_steps.some((m) => /standup|user.?id|resolve/i.test(m.signature)), r.manual_steps.map((m) => m.signature).join());
    }
    // duplicates of pre-existing records
    r.duplicates = created.filter((id) => Object.entries(before).some(([oid, oe]) => oe.kind === after[id]?.kind && oe.kind !== 'source' && jacc(oe.title, after[id].title) >= 0.6)).map((id) => `${id} "${after[id].title}"`);
    res.inputs.push(r);
  }
  // whole-store checks
  const v = JSON.parse(P(home, ['verify', '--json']).out);
  const all = idx(dir);
  const leaks = []; const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const f of walk(dir).filter((x) => !x.includes('/inbox/'))) if (/Vq8mZt2pLx9w|tk_live_4f9a8b7c6d5e/.test(readFileSync(f, 'utf8'))) leaks.push(f);
  const prov = Object.entries(all).filter(([, e]) => e.kind !== 'source').filter(([, e]) => !e.sources.length || !/## Evidence\n\n- "/.test(readFileSync(join(dir, e.file), 'utf8'))).map(([id]) => id);
  const accepted = Object.entries(all).filter(([, e]) => e.status === 'accepted' && !e.confirmed).map(([id]) => id);
  const st = P(home, ['status']).out;
  const S = (k) => res.inputs.reduce((n, r) => n + (r[k]?.found ?? r[k]?.ok ?? 0), 0);
  const T = (k) => res.inputs.reduce((n, r) => n + (r[k]?.total ?? 0), 0);
  const createdTotal = res.inputs.reduce((n, r) => n + (r.created?.length ?? 0), 0);
  const dups = res.inputs.reduce((n, r) => n + (r.duplicates?.length ?? 0), 0);
  const spurious = res.inputs.filter((r) => KEYS.inputs.find((k) => k.file === r.file)?.irrelevant).reduce((n, r) => n + (r.created?.length ?? 0), 0);
  const i10 = res.inputs.find((r) => r.file.startsWith('10')); const i11 = res.inputs.find((r) => r.file.startsWith('11'));
  res.totals = {
    recall: pct(S('recall'), T('recall')), basis_status_accuracy: pct(res.inputs.reduce((n, r) => n + (r.accuracy?.ok ?? 0), 0), T('accuracy')),
    precision_proxy: pct(createdTotal - dups - spurious, createdTotal), created: createdTotal, duplicates: dups, spurious,
    checks_failed: res.inputs.flatMap((r) => r.checks.filter((c) => !c.ok).map((c) => `${r.file}: ${c.name} ${c.detail}`)),
    accepted_without_owner: accepted, provenance_gaps: prov, secret_leaks: leaks, verify_ok: v.ok, verify_errors: v.errors,
    pending_shown_first: st.indexOf('pending queue:') < st.indexOf('inbox:'),
    cost_usd: Math.round(res.inputs.reduce((n, r) => n + (r.cost_usd ?? 0), 0) * 1000) / 1000,
    tokens_in: res.inputs.reduce((n, r) => n + (r.tokens_in ?? 0), 0),
    standup_tokens: { first_manual: i10?.tokens_in, second_with_tool: i11?.tokens_in, ratio: i10?.tokens_in ? Math.round((i11.tokens_in / i10.tokens_in) * 100) / 100 : null },
    standup_cost: { first_manual: i10?.cost_usd, second_with_tool: i11?.cost_usd, ratio: i10?.cost_usd ? Math.round((i11.cost_usd / i10.cost_usd) * 100) / 100 : null },
  };
  if (!keep) rmSync(home, { recursive: true, force: true });
  return res;
}

// ── retrieval ───────────────────────────────────────────────────────────────────────────────
async function retrievalRound(n) {
  const home = mkdtempSync(join(tmpdir(), `psi-eval-r${n}-`));
  buildHarbor(home); applyScripted(home);
  const ws = join(home, 'ws'); mkdirSync(join(ws, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(ROOT, 'skill', 'psi'), join(ws, '.claude', 'skills', 'psi'));
  const bin = join(home, 'bin'); mkdirSync(bin); symlinkSync(join(ROOT, 'bin', 'psi.mjs'), join(bin, 'psi'));
  const env = { ...process.env, PSI_HOME: home, PSI_PROJECT: 'harbor', PSI_HEADLESS: '', PATH: `${bin}:${process.env.PATH}` };
  const out = { home, questions: [] };
  for (const q of KEYS.questions) {
    const r = await sh('claude', ['-p', `Use the psi skill. ${q.q}`, '--output-format', 'stream-json', '--verbose', '--model', model, '--setting-sources', 'project', '--max-turns', '30', '--allowedTools', 'Bash(psi:*)', 'Read'], { cwd: ws, env });
    const evs = r.out.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const calls = evs.filter((e) => e.type === 'assistant').flatMap((e) => (e.message?.content ?? []).filter((x) => x.type === 'tool_use'));
    const result = evs.find((e) => e.type === 'result') ?? {};
    const text = String(result.result ?? '');
    const ids = new Set(text.match(/[A-Z]{3}-\d{4}/g) ?? []);
    const mustOk = (q.must ?? []).every((x) => ids.has(x));
    const someN = (q.some ?? []).filter((x) => ids.has(x)).length;
    const someOk = !q.some || someN >= (q.some_min ?? 1);
    const reOk = !q.regex || new RegExp(q.regex.replace('(?i)', ''), 'i').test(text);
    const psiCalls = calls.filter((c) => c.name === 'Bash' && /^\s*psi\b/.test(c.input?.command ?? '')).length;
    const storeReads = calls.filter((c) => c.name === 'Read' && String(c.input?.file_path ?? '').startsWith(join(home, 'projects'))).length;
    const u = result.usage ?? {};
    out.questions.push({
      id: q.id, ok: mustOk && someOk && reOk, must_ok: mustOk, some: `${someN}/${q.some_min ?? 0}`, regex_ok: reOk, cited: [...ids].sort(),
      psi_calls: psiCalls, direct_store_reads: storeReads, turns: result.num_turns, cost_usd: result.total_cost_usd,
      tokens_in: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), answer: text.slice(0, 1200),
    });
    console.error(`  ${q.id} ${mustOk && someOk && reOk ? 'PASS' : 'FAIL'} cited=${[...ids].join(',')} psi=${psiCalls} reads=${storeReads} $${result.total_cost_usd}`);
  }
  out.passed = out.questions.filter((x) => x.ok).length;
  out.cost_usd = Math.round(out.questions.reduce((n, x) => n + (x.cost_usd ?? 0), 0) * 1000) / 1000;
  if (!keep) rmSync(home, { recursive: true, force: true });
  return out;
}

// ── main ────────────────────────────────────────────────────────────────────────────────────
const results = { model, started: new Date().toISOString(), processing: [], retrieval: [] };
await Promise.all([...Array(rounds).keys()].map(async (n) => {
  if (only !== 'retrieval') { console.error(`processing round ${n + 1}…`); results.processing.push(await processingRound(n + 1)); }
  if (only !== 'processing') { console.error(`retrieval round ${n + 1}…`); results.retrieval.push(await retrievalRound(n + 1)); }
}));
const B = {};
const pr = results.processing.map((x) => x.totals);
if (pr.length) {
  B['B1 recall ≥ 85%'] = pr.map((t) => t.recall); B['B1 precision ≥ 85%'] = pr.map((t) => t.precision_proxy);
  B['B2 basis/status ≥ 85%'] = pr.map((t) => t.basis_status_accuracy);
  B['B3 accepted without owner = 0'] = pr.map((t) => t.accepted_without_owner.length);
  B['B4/B5 failed checks'] = pr.map((t) => t.checks_failed.length);
  B['B5 provenance gaps = 0'] = pr.map((t) => t.provenance_gaps.length); B['B5 secret leaks = 0'] = pr.map((t) => t.secret_leaks.length);
  B['B6 pending shown first'] = pr.map((t) => t.pending_shown_first);
  B['B9 standup tokens ratio ≤ 0.70'] = pr.map((t) => t.standup_tokens.ratio);
  B['cost USD (processing)'] = pr.map((t) => t.cost_usd);
}
if (results.retrieval.length) { B['B7 questions ≥ 8/9'] = results.retrieval.map((r) => `${r.passed}/9`); B['cost USD (retrieval)'] = results.retrieval.map((r) => r.cost_usd); }
results.summary = B;
writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`);
console.log(Object.entries(B).map(([k, v]) => `${k.padEnd(36)} ${JSON.stringify(v)}`).join('\n'));
for (const t of pr) for (const f of t.checks_failed) console.log(`  failed: ${f}`);
console.log(`→ ${outFile}`);
