// End-to-end, deterministic: the Harbor project receives all twelve raw inputs; an ideal agent's changesets are
// replayed through the real CLI; the owner resolves the queue. Checks the lifecycle and the acceptance criteria
// that do not need a model (SPEC §15-A, plus the store-side checks of §15-B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { HARBOR, cli, index, readJson, tmpHome } from '../helpers.mjs';
import { buildHarbor, installTool } from '../fixtures/harbor/build.mjs';

const home = tmpHome();
const dir = join(home, 'projects', 'harbor');
const run = (a, o = {}) => cli(home, a, { project: 'harbor', ...o });
const input = (f) => join(HARBOR, 'inputs', f);
const scripted = (f) => readFileSync(join(HARBOR, 'scripted', f), 'utf8');
const hashOf = (id) => index(dir)[id].hash;
function process(file, script) {
  const added = run(['add', input(file), '--json']).json()[0];
  if (!script) return added;
  const s = run(['submit', added.item, '--json'], { input: scripted(script) }).json();
  assert.ok(s.ok, `${file}: ${s.errors.join('; ')}`);
  const c = run(['commit', added.item, '--json']);
  assert.equal(c.code, 0, c.err);
  return { ...added, receipt: c.json() };
}
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

buildHarbor(home);
const seedHash = Object.fromEntries(['REQ-0001', 'REQ-0003', 'FCT-0002', 'DEC-0002'].map((id) => [id, hashOf(id)]));

test('01 sprint review: problems resolved, reported decision stays proposed, opinion kept as opinion, question answered', () => {
  const r = process('01-sprint-review.vtt', '01-sprint-review.json').receipt;
  assert.equal(r.status, 'processed');
  const i = index(dir);
  assert.equal(i['PRB-0001'].status, 'resolved');
  assert.equal(i['TSK-0001'].status, 'done');
  assert.equal(i['TSK-0002'].status, 'done');
  assert.equal(i['DEC-0004'].status, 'proposed');
  assert.equal(i['DEC-0004'].reported, true);
  assert.equal(i['IDE-0002'].basis, 'opinion');
  assert.equal(i['FCT-0008'].basis, 'assumption');
  assert.equal(i['QST-0001'].status, 'answered');
  assert.equal(i['QST-0001'].answered_by, 'FCT-0007');
  assert.equal(hashOf('REQ-0001'), seedHash['REQ-0001'], 'confirmed requirement untouched by an opinion');
  assert.equal(hashOf('FCT-0002'), seedHash['FCT-0002'], 'no false conflict from the premium-plan assumption');
});

test('02 ChatGPT export: only the current branch; facts, assumptions, opinions, proposals distinguishable', () => {
  process('02-design-chat.json', '02-design-chat.json');
  const i = index(dir);
  assert.ok(!Object.values(i).some((e) => /redis/i.test(`${e.title} ${e.summary}`)), 'abandoned branch never extracted');
  assert.equal(i['FCT-0009'].basis, 'assumption');
  assert.equal(i['FCT-0010'].basis, 'opinion');
  assert.equal(i['IDE-0001'].basis, 'proposal');
  assert.match(i['IDE-0001'].summary, /invalidate the cache/);
  assert.equal(i['PRB-0004'].category, 'risk');
});

test('03 team chat: contradiction with an unconfirmed assumption superseded with evidence; no duplicate task; small talk ignored', () => {
  process('03-team-chat.txt', '03-team-chat.json');
  const i = index(dir);
  assert.equal(i['FCT-0003'].status, 'superseded');
  assert.equal(i['FCT-0003'].superseded_by, 'FCT-0011');
  assert.equal(Object.values(i).filter((e) => e.kind === 'task' && /load-test|load test/i.test(e.title)).length, 1);
  assert.ok(!Object.values(i).some((e) => e.kind !== 'source' && /ramen|lunch/i.test(`${e.title} ${e.summary}`)), 'small talk is not knowledge');
  assert.match(i['REQ-0004'].summary, /IMO/);
});

test('04 stakeholder email: a confirmed requirement is never replaced without approval; external reply only drafted', () => {
  const r = process('04-stakeholder-email.eml', '04-stakeholder-email.json').receipt;
  assert.equal(r.status, 'pending');
  assert.deepEqual(r.pending.map((x) => x.type).sort(), ['approval', 'external_action']);
  const i = index(dir);
  assert.equal(hashOf('REQ-0003'), seedHash['REQ-0003']);
  assert.equal(i['REQ-0003'].status, 'accepted');
  assert.equal(i['REQ-0006'].status, 'proposed');
  assert.ok(existsSync(join(dir, 'inbox', r.item, 'raw.eml')), 'raw kept while decisions are pending');
  const c = run(['conflicts', '--kind', 'requirement', '--json']).json();
  assert.ok(c.some((x) => [x.a, x.b].sort().join() === 'REQ-0003,REQ-0006'));
});

test('05-08 issue, deployment file, research page, newsletter; 09 exact re-submission skipped', () => {
  process('05-issue-812.json', '05-issue-812.json');
  process('06-deploy.env', '06-deploy.json');
  process('07-research.html', '07-research.json');
  const before = Object.keys(index(dir)).filter((x) => !x.startsWith('SRC')).length;
  process('08-newsletter.md', '08-newsletter.json');
  assert.equal(Object.keys(index(dir)).filter((x) => !x.startsWith('SRC')).length, before, 'irrelevant input adds no knowledge');
  const dup = run(['add', input('09-sprint-review-copy.vtt')]);
  assert.match(dup.out, /duplicate: already processed as SRC-0002/);
  const outs = run(['outputs', '--json']).json().map((o) => o.kind).sort();
  assert.deepEqual(outs, ['bug-analysis', 'research-summary']);
  assert.equal(index(dir)['PRB-0005'].category, 'bug');
});

test('secrets never reach knowledge, sources, outputs, pending items or the log', () => {
  for (const f of walk(dir).filter((x) => !x.includes('/inbox/'))) {
    const t = readFileSync(f, 'utf8');
    assert.doesNotMatch(t, /Vq8mZt2pLx9w|tk_live_4f9a8b7c6d5e/, f);
  }
});

test('10-11 tool reuse: a manual step, then an approved adapter handles the next export with no manual step', () => {
  process('10-standup-2026-12-01.json', '10-standup.json');
  assert.ok(!run(['improve', '--json']).json().some((x) => x.category === 'new-tool'), 'one occurrence is not yet a pattern');
  installTool(home, 'standup-export');
  const r = process('11-standup-2026-12-08.json', '11-standup.json');
  assert.equal(r.meta.adapter, 'standup-export');
  const commit11 = readFileSync(join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).find((e) => e.type === 'commit' && e.item === r.item);
  assert.equal(commit11.project_adapter, true);
  assert.deepEqual(commit11.manual_steps, []);
  assert.ok(!run(['improve', '--json']).json().some((x) => /standupbot/.test(x.title)));
});

test('12 CI status: an approved processor handles it with zero inference', () => {
  installTool(home, 'ci-status');
  const r = run(['add', input('12-ci-status.json')]);
  assert.match(r.out, /processed deterministically[\s\S]*via processor:ci-status/);
  const s = run(['stats', '--json']).json();
  assert.equal(s.tools.by_processor, 1);
  assert.equal(s.inference.agent_runs, 0);
});

test('owner session: pending queue first; approvals apply; confirmation accepts; raw reaches trash only after verification', () => {
  const st = run(['status']).out;
  assert.ok(st.indexOf('pending queue: 2') < st.indexOf('inbox:'));
  const pend = run(['pending', '--json']).json();
  const appr = pend.find((x) => x.type === 'approval').id;
  const ext = pend.find((x) => x.type === 'external_action').id;
  assert.equal(run(['approve', appr], { env: { PSI_HEADLESS: '1' } }).code, 4);
  assert.match(run(['approve', appr, '--owner', 'yes, EEA is fine now']).out, /applied: REQ-0003/);
  const i = index(dir);
  assert.equal(i['REQ-0003'].status, 'superseded');
  assert.equal(i['REQ-0006'].status, 'proposed', 'approving the supersede does not accept the new requirement');
  const item = readdirSync(join(dir, 'inbox'))[0];
  assert.ok(item, 'still waiting for the external action');
  assert.match(run(['approve', ext, '--owner', 'send it']).out, /moved to trash/);
  assert.deepEqual(readdirSync(join(dir, 'inbox')), []);
  assert.match(run(['confirm', 'DEC-0004', 'REQ-0006', '--owner', 'confirmed in the review meeting']).out, /DEC-0004 confirmed \(accepted\)[\s\S]*REQ-0006 confirmed \(accepted\)/);
  for (const f of readdirSync(join(dir, 'sources'))) {
    const t = readFileSync(join(dir, 'sources', f), 'utf8');
    if (!/^item: ITEM-0001$/m.test(t)) assert.match(t, /^raw: "?trashed \d{4}-\d{2}-\d{2} after verified processing/m, f);
  }
});

test('integrity and provenance across the whole store', () => {
  const v = run(['verify', '--json']).json();
  assert.ok(v.ok, v.errors.join('; '));
  for (const [id, e] of Object.entries(index(dir))) {
    if (e.kind === 'source') continue;
    assert.ok(e.sources.length >= 1, `${id} has a source`);
    const rec = readFileSync(join(dir, e.file), 'utf8');
    assert.match(rec, /## Evidence\n\n- "/, `${id} has evidence`);
  }
  const trash = readdirSync(join(home, 'trash', 'harbor')).flatMap((d) => readdirSync(join(home, 'trash', 'harbor', d)));
  assert.equal(trash.length, 12, 'every processed input (seed + 11) is in trash; the duplicate was never added');
});

test('retrieval answers the owner\'s questions from stored knowledge', () => {
  const o = run(['overview', '--json']).json();
  assert.match(o.open_problems[0], /^PRB-0003/);
  assert.ok(o.unverified_assumptions.some((x) => x.startsWith('FCT-0004')));
  assert.ok(!o.unverified_assumptions.some((x) => x.startsWith('FCT-0003')), 'superseded assumption no longer listed');
  const t = run(['trace', 'DEC-0004', '--json']).json();
  assert.ok(t.links_in.some((l) => /FCT-001[3-6]/.test(l)), 'research evidence linked to the decision');
  const imp = run(['impact', 'REQ-0001', '--json']).json();
  assert.match(imp.dependents[0].records[0], /^DEC-0002/);
  const ch = run(['changes', '--since', 'review', '--json']).json();
  assert.equal(ch.inputs, 11);
  assert.ok(ch.confirmed.some((x) => x.startsWith('DEC-0004')));
  assert.equal(readJson(join(dir, 'store.json')).counters.SRC, 12);
});
