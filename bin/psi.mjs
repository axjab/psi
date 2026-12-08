#!/usr/bin/env node
// psi — the command-line interface of Psi (working name), a tool-driven project intelligence system.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE_ROOT, ENGINE_VERSION, PsiError, config, home, isHeadless, listProjects, projectPaths, resolveProject, validProjectName } from '../lib/config.mjs';
import { initProject, readIndex, readStore } from '../lib/store.mjs';
import {
  addInput, emptyTrash, fetchSource, inputText, listInbox, listTrash, readMeta, reprocess, sourcesFromPath,
} from '../lib/intake.mjs';
import { SCHEMA_TEXT, check, commit, formatCheck, submit, verifyStore } from '../lib/changeset.mjs';
import { addRule, answer, approve, confirm, discard, formatPending, listPending, reject, retire } from '../lib/pending.mjs';
import {
  VIEWS, changes, conflicts, find, impact, line, list, markReview, outputs, overview, related, saveOutput, show, trace,
} from '../lib/query.mjs';
import { activate, deactivate, discover, improve, projectAdapters, promote, runProcessors, stats, testTool } from '../lib/tools.mjs';
import {
  backup, doctor, install, listBackups, migrate, processProject, recoverAll, restore, serve, watchProjects,
} from '../lib/runner.mjs';

const BOOL = new Set(['json', 'append', 'open', 'all', 'process', 'stale', 'rebuild', 'list', 'mark', 'deterministic-only', 'no-process', 'help', 'with-evidence']);
function parse(argv) {
  const pos = []; const fl = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) fl[k] = v;
      else if (BOOL.has(k) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) fl[k] = true;
      else { fl[k] = argv[i + 1]; i += 1; }
    } else pos.push(a);
  }
  return { pos, fl };
}
const stdin = () => { try { return process.stdin.isTTY ? '' : readFileSync(0, 'utf8'); } catch { return ''; } };
const ids = (xs) => xs.flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);
let JSON_OUT = false;
const out = (human, data) => { if (JSON_OUT) console.log(JSON.stringify(data ?? human, null, 2)); else console.log(typeof human === 'string' ? human : JSON.stringify(human, null, 2)); };
const section = (title, rows) => (rows?.length ? `${title} (${rows.length}):\n${rows.map((r) => `  ${r}`).join('\n')}` : `${title}: none`);

const HELP = `psi ${ENGINE_VERSION}: project intelligence (working name). Data root: $PSI_HOME. Project: --project, $PSI_PROJECT or .psi-project.

Setup        init <project> · projects · status · doctor · install [--bin-dir d] [--skill-dir d] · schema · profile · rules
Intake       add <file|dir|url|-> [--name n] [--origin o] [--no-process] · fetch <path|url> [--integration name]
             inbox · input <ITEM> [--chunk n] · related <ITEM> · submit <ITEM> [--append] (JSON on stdin or --file)
             check <ITEM> · commit <ITEM> · reprocess <ITEM> · discard <ITEM> --owner "..."
Knowledge    overview · find <words> [--kind k --status s --basis b --open --confirmed yes|no --limit n]
             show <ID...> · list [filters] · view <${Object.keys(VIEWS).join('|')}> · trace <ID> · impact <ID>
             conflicts [--kind k] · changes [--since review|<date>] · review --mark
Owner        pending · confirm <ID...> · approve <PND> [--ops 0,2] · reject <PND> [--reason r] · answer <PND> "<text>"
             rule add --title t [--applies a] [--rationale r] "<rule>" · retire <ID> --status s
             (all owner commands need --owner "<your words>" and refuse in unattended runs)
Outputs      output save --kind k --title t [--based-on IDs] [--question q] (body on stdin) · outputs [--stale] [--question q]
Integrity    verify [--rebuild] · recover · backup [--list] · restore <snapshot> --owner "..." · migrate · trash [list|empty [--older-than days]]
Automation   process [--all] [--limit n] [--batch n] [--max-cost usd] [--deterministic-only] · watch [--all] [--process]
             serve [--port 8787] [--host 127.0.0.1] [--process]   (needs PSI_SERVE_TOKEN)
Improvement  tools [list|test <name>|activate <name>|deactivate <name>] · improve · stats · promote <name> --owner "..."
Every command accepts --json.`;

function receipt(r, p) {
  if (JSON_OUT) return r;
  const idx = readIndex(p);
  const t = (id) => (idx.records[id] ? `${id} "${idx.records[id].title}"` : id);
  const lines = [`${r.item} → ${r.status}${r.source ? ` (${r.source}, ${r.tx}, via ${r.via})` : ''}`];
  if (r.summary) lines.push(`  ${r.summary}`);
  if (r.created?.length) lines.push(`  created: ${r.created.map(t).join(' · ')}`);
  if (r.updated?.length) lines.push(`  updated: ${r.updated.map(t).join(' · ')}`);
  for (const k of r.key_conflicts ?? []) lines.push(`  conflict: ${k.a} vs ${k.b} (key ${k.key})`);
  for (const x of r.pending ?? []) lines.push(`  pending: ${x.id} [${x.type}] ${x.summary}`);
  if (r.outputs?.length) lines.push(`  outputs: ${r.outputs.join(', ')}`);
  if (r.verify_errors?.length) lines.push(`  verification errors: ${r.verify_errors.join('; ')}`);
  if (r.raw) lines.push(`  raw: ${r.raw}`);
  return lines.join('\n');
}

async function main() {
  const { pos, fl } = parse(process.argv.slice(2));
  JSON_OUT = Boolean(fl.json);
  const [cmd, ...args] = pos;
  if (!cmd || cmd === 'help' || fl.help) return out(HELP);
  if (cmd === 'version' || cmd === '--version') return out(`psi ${ENGINE_VERSION}`);
  if (cmd === 'schema') return out(SCHEMA_TEXT);
  if (cmd === 'doctor') {
    const c = doctor();
    return out(c.map((x) => `${x.ok ? 'ok  ' : 'FIX '} ${x.what}${x.fix ? `\n      → ${x.fix}` : ''}`).join('\n'), c);
  }
  if (cmd === 'install') return out(install({ ...(fl['bin-dir'] ? { binDir: fl['bin-dir'] } : {}), ...(fl['skill-dir'] ? { skillDir: fl['skill-dir'] } : {}) }).map((x) => `linked ${x}`).join('\n'));
  if (cmd === 'projects') { const ps = listProjects(); return out(ps.length ? ps.join('\n') : `no projects under ${home()} (psi init <name>)`, ps); }
  if (cmd === 'init') {
    const name = args[0] ?? fl.project;
    if (!validProjectName(name)) throw new PsiError('usage: psi init <project>  (lowercase letters, digits, - and _)', 2);
    const p = projectPaths(name);
    initProject(p, { templatesDir: join(ENGINE_ROOT, 'templates') });
    return out(`created project "${name}" at ${p.dir}\nnext: describe it in ${join(p.dir, 'PROJECT.md')} (purpose, scope, components, aliases), then psi add <material> --project ${name}`, { project: name, dir: p.dir });
  }
  if (cmd === 'serve') {
    const port = Number(fl.port ?? 8787); const host = fl.host ?? '127.0.0.1';
    await serve({ port, host, processAfter: Boolean(fl.process), report: (l) => console.error(l) });
    console.error(`psi intake listening on http://${host}:${port}  (POST /projects/<project>/inbox, Authorization: Bearer $PSI_SERVE_TOKEN)`);
    return new Promise(() => {});
  }
  if (cmd === 'watch') {
    const names = fl.all ? listProjects() : [resolveProject(fl.project).name];
    watchProjects(names, { processAfter: Boolean(fl.process), report: (l) => console.error(`${new Date().toISOString()} ${l}`) });
    console.error(`watching drop folders of: ${names.join(', ')}${fl.process ? ' (processing new items)' : ''}. Ctrl-C to stop.`);
    return new Promise(() => {});
  }
  if (cmd === 'process') {
    const names = fl.all ? listProjects() : [resolveProject(fl.project).name];
    const all = [];
    for (const n of names) {
      const r = await processProject(projectPaths(n), { limit: fl.limit ? Number(fl.limit) : Infinity, batch: fl.batch, maxCost: fl['max-cost'] ? Number(fl['max-cost']) : Infinity, deterministicOnly: Boolean(fl['deterministic-only']), report: (l) => console.error(`${n}: ${l}`) });
      all.push({ project: n, ...r });
    }
    return out(all.map((r) => `${r.project}: ${r.results.length} item(s) · ${r.agent_runs} agent run(s) · ${r.cost_usd} USD${r.results.length ? `\n${r.results.map((x) => `  ${x.item} ${x.status} (${x.via})`).join('\n')}` : ''}`).join('\n'), all);
  }

  // ── project commands ──
  const p = resolveProject(fl.project);
  if (!['verify', 'migrate'].includes(cmd)) { readStore(p); recoverAll(p); }
  const owner = fl.owner;
  switch (cmd) {
    case 'status': {
      const ov = overview(p); const pend = listPending(p); const trash = listTrash(p);
      const props = await improve(p);
      const v = verifyStore(p);
      const lines = [`Psi · project ${p.name} · ${ov.records} records · ${ov.sources} sources${isHeadless() ? ' · UNATTENDED' : ''}`];
      lines.push(pend.length ? formatPending(pend) : 'pending queue: empty');
      lines.push(`inbox: ${Object.entries(ov.inbox).map(([k, n]) => `${k} ${n}`).join(' · ') || 'empty'}`);
      if (trash.length) lines.push(`trash: ${trash.length} raw input(s)${trash.some((t) => t.secrets.length) ? ` (${trash.filter((t) => t.secrets.length).length} contain masked credentials)` : ''}; empty it when no longer needed: psi trash empty --owner "..."`);
      if (props.length) lines.push(`improvement proposals: ${props.length} (psi improve)`);
      if (ov.last_review) lines.push(`last review ${ov.last_review}: ${ov.changed_since_review} record change(s) since (psi changes)`);
      for (const w of [...v.errors, ...v.warnings]) lines.push(`warning: ${w}`);
      return out(lines.join('\n'), { overview: ov, pending: pend, trash: trash.length, improvements: props.length, verify: v });
    }
    case 'add': {
      const target = args[0];
      if (!target) throw new PsiError('usage: psi add <file|dir|url|->', 2);
      const srcs = target === '-' ? [{ bytes: Buffer.from(stdin(), 'utf8'), name: fl.name ?? 'pasted.md', origin: fl.origin ?? 'pasted by owner' }]
        : /^https?:\/\//.test(target) ? [await fetchSource(target)] : sourcesFromPath(target).map((s) => ({ ...s, origin: fl.origin ?? s.origin }));
      const adapters = await projectAdapters(p);
      const results = [];
      for (const s of srcs) {
        if (fl.name && srcs.length === 1) s.name = fl.name;
        const r = addInput(p, s, { projectAdapters: adapters });
        if (r.item && !fl['no-process']) {
          const done = await runProcessors(p, r.item);
          if (done) { results.push({ ...r, processed: done }); continue; }
        }
        results.push(r);
      }
      return out(results.map((r) => (r.duplicate_of ? `duplicate: already processed as ${r.duplicate_of} (nothing added)`
        : r.processed ? `${r.item} added and processed deterministically\n${receipt(r.processed, p)}`
          : `${r.item} added · ${r.meta.format} via ${r.meta.adapter}${r.meta.secrets.length ? ` · ${r.meta.secrets.map((s) => `${s.count} ${s.type}`).join(', ')} masked` : ''}${r.meta.near_duplicate_of ? ` · nearly identical to ${r.meta.near_duplicate_of}` : ''}\n  next: psi input ${r.item}`)).join('\n'), results);
    }
    case 'fetch': {
      const s = await fetchSource(args[0], { integration: fl.integration });
      const r = addInput(p, s, { projectAdapters: await projectAdapters(p) });
      return out(r.duplicate_of ? `duplicate of ${r.duplicate_of}` : `${r.item} added from ${s.origin}\n  next: psi input ${r.item}`, r);
    }
    case 'rules': return out(readFileSync(join(p.dir, 'rules.md'), 'utf8').trim(), { text: readFileSync(join(p.dir, 'rules.md'), 'utf8') });
    case 'profile': return out(readFileSync(join(p.dir, 'PROJECT.md'), 'utf8').trim(), { text: readFileSync(join(p.dir, 'PROJECT.md'), 'utf8') });
    case 'inbox': {
      const xs = listInbox(p);
      return out(xs.length ? xs.map((m) => `${m.item}  ${m.status.padEnd(10)} ${m.format.padEnd(14)} ${m.filename}${m.note ? `  — ${m.note}` : ''}`).join('\n') : 'inbox: empty', xs);
    }
    case 'input': return out(inputText(p, args[0], fl.chunk), { text: inputText(p, args[0], fl.chunk) });
    case 'related': {
      const r = related(p, args[0]);
      const lines = [];
      if (r.near_duplicate_of) lines.push(`near-duplicate of ${r.near_duplicate_of}: check it first`);
      for (const o of r.by_op) lines.push(`draft ${o.ref} "${o.title}":\n${o.candidates.map((c) => `    ${c.same_key ? 'SAME KEY ' : ''}${c.id} [${c.status}] ${c.title} (${c.score})`).join('\n')}`);
      lines.push(r.by_text.length ? `existing records related to the input (terms: ${r.terms.slice(0, 12).join(', ')}):\n${r.by_text.map((x) => `  ${x.line}`).join('\n')}` : 'no related records');
      return out(lines.join('\n'), r);
    }
    case 'submit': {
      const raw = fl.file ? readFileSync(fl.file, 'utf8') : stdin();
      if (!raw.trim()) throw new PsiError('provide the changeset JSON on stdin or with --file (format: psi schema)', 2);
      const r = submit(p, args[0], raw, { append: Boolean(fl.append) });
      return out(formatCheck(r).replace('<ITEM>', args[0]), r);
    }
    case 'check': { const r = check(p, args[0]); return out(formatCheck(r).replace('<ITEM>', args[0]), r); }
    case 'commit': { const r = commit(p, args[0], { via: isHeadless() ? 'agent' : 'agent' }); return out(receipt(r, p), r); }
    case 'reprocess': { const m = reprocess(p, args[0]); return out(`${m.item} is ready for processing again (psi input ${m.item})`, m); }
    case 'discard': return out(discard(p, args[0], { owner }));
    case 'overview': {
      const o = overview(p);
      return out([`project ${o.project}: ${o.records} records from ${o.sources} sources`,
        `counts: ${Object.entries(o.counts).filter(([k]) => k !== 'source').map(([k, v]) => `${k} ${Object.entries(v).map(([s, n]) => `${s}:${n}`).join(',')}`).join(' · ')}`,
        section('open problems (by severity)', o.open_problems), section('decisions/requirements awaiting confirmation', o.unconfirmed_decisions),
        section('confirmed decisions/requirements', o.confirmed_decisions), section('unverified assumptions', o.unverified_assumptions),
        section('conflicts', o.conflicts), section('open questions', o.open_questions), section('open tasks', o.open_tasks), section('pending (owner)', o.pending),
        `inbox: ${JSON.stringify(o.inbox)} · last review: ${o.last_review ?? 'never'}`].join('\n'), o);
    }
    case 'find': {
      const r = find(p, args.join(' '), { kind: fl.kind, status: fl.status, basis: fl.basis, open: fl.open, confirmed: fl.confirmed, limit: fl.limit ? Number(fl.limit) : 20 });
      if (fl['with-evidence'] && !JSON_OUT) return out(show(p, r.slice(0, 8).map((x) => x.id)), r);
      return out(r.length ? r.map((e) => line(e.id, e)).join('\n') : 'no match (try other words, aliases, or psi list)', r);
    }
    case 'show': return out(show(p, ids(args)), { text: show(p, ids(args)) });
    case 'list': case 'view': {
      const f = cmd === 'view' ? VIEWS[args[0]] : {};
      if (cmd === 'view' && !f) throw new PsiError(`unknown view "${args[0]}": ${Object.keys(VIEWS).join(', ')}`, 2);
      const r = list(p, { ...f, kind: fl.kind ?? f.kind, status: fl.status ?? f.status, basis: fl.basis ?? f.basis, open: fl.open ?? f.open, confirmed: fl.confirmed ?? f.confirmed, sort: fl.sort ?? f.sort, sources: f.sources, limit: fl.limit ? Number(fl.limit) : undefined });
      return out(r.length ? r.map((e) => line(e.id, e)).join('\n') : 'none', r);
    }
    case 'trace': {
      const t = trace(p, args[0]);
      return out([t.record.trim(), '', section('sources', t.sources), section('supersedes (older versions)', t.supersedes_chain), section('superseded by (newer versions)', t.superseded_by_chain), section('links out', t.links_out), section('links in', t.links_in)].join('\n'), t);
    }
    case 'impact': {
      const r = impact(p, args[0]);
      return out([r.record, section('it depends on', r.depends_on), ...(r.dependents.length ? r.dependents.map((l) => section(`depends on it (distance ${l.depth})`, l.records)) : ['nothing depends on it']), section('related', r.related), section('in conflict with', r.conflicts)].join('\n'), r);
    }
    case 'conflicts': { const c = conflicts(p, { kind: fl.kind }); return out(c.length ? c.map((x) => `${x.a} "${x.a_title}"\n  ⟷ ${x.b} "${x.b_title}"  (${x.reason})`).join('\n') : 'no conflicts recorded', c); }
    case 'changes': {
      const c = changes(p, { since: fl.since });
      return out([`changes since ${c.since}: ${c.inputs} input(s) processed`, section('created', c.created), section('updated', c.updated), section('confirmed by the owner', c.confirmed), section('retired', c.retired), section('owner decisions', c.decisions)].join('\n'), c);
    }
    case 'review': { if (!fl.mark) throw new PsiError('usage: psi review --mark  (records "now" as the last review; psi changes --since review)', 2); return out(`review marked at ${markReview(p)}`); }
    case 'pending': { const xs = listPending(p); return out(formatPending(xs), xs); }
    case 'confirm': { const r = confirm(p, ids(args), { owner }); return out(r.map((x) => `${x.id} confirmed (${x.status})`).join('\n'), r); }
    case 'approve': { const r = approve(p, args[0], { owner, only: fl.ops ? ids([fl.ops]).map(Number) : undefined }); return out(`${r.id} approved: ${r.note}${r.after ? `\n  ${r.item}: ${r.after}` : ''}`, r); }
    case 'reject': { const r = reject(p, args[0], { owner, reason: fl.reason }); return out(`${r.id} rejected${r.after ? `\n  ${r.item}: ${r.after}` : ''}`, r); }
    case 'answer': { const r = answer(p, args[0], args.slice(1).join(' '), { owner }); return out(`${r.id} answered${r.after ? `\n  ${r.after}` : ''}`, r); }
    case 'retire': { if (!fl.status) throw new PsiError('usage: psi retire <ID> --status <status> --owner "..."', 2); const r = retire(p, args[0], fl.status, { owner, reason: fl.reason }); return out(`${r.id}: ${r.from} → ${r.to}`, r); }
    case 'rule': {
      if (args[0] !== 'add') throw new PsiError('usage: psi rule add --title "..." [--applies "..."] [--rationale "..."] "<rule text>" --owner "..."', 2);
      const id = addRule(p, { title: fl.title, applies: fl.applies, rationale: fl.rationale, rule: args.slice(1).join(' ') || stdin().trim() }, { owner });
      return out(`added ${id}`);
    }
    case 'output': {
      if (args[0] !== 'save') throw new PsiError('usage: psi output save --kind k --title t [--based-on IDs] [--question q]  (body on stdin)', 2);
      const r = saveOutput(p, { kind: fl.kind, title: fl.title, based_on: fl['based-on'] ? ids([fl['based-on']]) : [], question: fl.question, body: stdin() });
      return out(`saved ${r.id} → ${r.file}`, r);
    }
    case 'outputs': {
      const r = outputs(p, { stale: Boolean(fl.stale), question: fl.question });
      return out(r.length ? r.map((o) => `${o.id} [${o.kind}${o.stale ? `, STALE: ${o.changed.join(', ')} changed` : ''}] ${o.title}${o.question ? ` (q: ${o.question})` : ''}  ${o.file}`).join('\n') : 'no outputs', r);
    }
    case 'verify': {
      const v = verifyStore(p, { rebuild: Boolean(fl.rebuild) });
      return out(`${v.ok ? 'OK' : 'PROBLEMS'}: ${v.records} records${v.errors.length ? `\n${v.errors.map((e) => `  error: ${e}`).join('\n')}` : ''}${v.warnings.length ? `\n${v.warnings.map((e) => `  warning: ${e}`).join('\n')}` : ''}`, v);
    }
    case 'recover': return out(recoverAll(p));
    case 'backup': {
      if (fl.list) { const b = listBackups(p); return out(b.length ? b.join('\n') : 'no backups', b); }
      const b = backup(p); return out(`backup: ${b.dest} (${b.files} files)`, b);
    }
    case 'restore': { const r = restore(p, args[0], { owner }); return out(`restored ${r.restored}; the previous state was moved to ${r.previous}; verify: ${r.verify.ok ? 'OK' : r.verify.errors.join('; ')}`, r); }
    case 'migrate': { const r = migrate(p); return out(r.applied.length ? `migrated ${r.applied.join(', ')} (backup ${r.backup})` : `store is at schema ${r.to}; nothing to migrate`, r); }
    case 'trash': {
      if (args[0] === 'empty') { if (!owner) throw new PsiError('emptying trash is an owner action: --owner "<your words>"', 2); const r = emptyTrash(p, { olderThanDays: Number(fl['older-than'] ?? 0) }); return out(`removed ${r.length} raw input(s) from trash`, r); }
      const t = listTrash(p); return out(t.length ? t.map((x) => `${x.date}/${x.item}  ${x.filename ?? ''}${x.secrets.length ? '  (masked credentials inside)' : ''}`).join('\n') : 'trash is empty', t);
    }
    case 'tools': {
      const sub = args[0] ?? 'list';
      if (sub === 'list') {
        const ts = await discover(p);
        return out([`engine commands: psi help · core adapters: chatgpt-export, claude-export, transcript-vtt, transcript-srt, email, html, code, json, text, agent-read`,
          ts.length ? ts.map((t) => `${t.name} [${t.scope} ${t.meta.type ?? '?'} v${t.meta.version ?? '?'}] ${t.status}${t.has_test ? '' : ' · NO TESTS'} — ${t.meta.description ?? ''}${t.problems.length ? `\n    problems: ${t.problems.join('; ')}` : ''}`).join('\n') : 'no project tools yet (templates/tool.mjs to start one)'].join('\n'),
        ts.map(({ tool, ...x }) => x));
      }
      if (sub === 'test') { const r = testTool(p, args[1]); return out(`${args[1]}: tests ${r.ok ? 'PASS' : 'FAIL'}\n${r.output}`, r); }
      if (sub === 'activate') { const r = await activate(p, args[1], { owner }); return out(`${args[1]} v${r.version} active (sha256 ${r.sha256.slice(0, 12)}); it stops running if the file changes`, r); }
      if (sub === 'deactivate') return out(deactivate(p, args[1], { owner }));
      throw new PsiError('usage: psi tools [list|test <name>|activate <name>|deactivate <name>]', 2);
    }
    case 'improve': {
      const r = await improve(p);
      return out(r.length ? r.map((x) => `${x.id} [${x.category}] ${x.title}\n    why: ${x.rationale}\n    next: ${x.action}`).join('\n') : 'no improvement proposals', r);
    }
    case 'stats': return out(stats(p));
    case 'promote': return out(await promote(p, args[0], { owner }));
    default: throw new PsiError(`unknown command "${cmd}" (psi help)`, 2);
  }
}

main().then(() => { if (!['serve', 'watch'].includes(process.argv[2])) process.exitCode = process.exitCode ?? 0; }).catch((e) => {
  if (e instanceof PsiError) {
    console.error(`psi: ${e.message}${e.hint ? `\n  → ${e.hint}` : ''}`);
    process.exit(e.code ?? 1);
  }
  console.error(`psi: internal error: ${e.stack}`);
  process.exit(1);
});

export { config };
