import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cli, cs, ev, tmpHome } from '../helpers.mjs';
import { buildHarbor } from '../fixtures/harbor/build.mjs';

let home; let run;
before(() => { home = tmpHome(); buildHarbor(home); run = (args, o = {}) => cli(home, args, { project: 'harbor', ...o }); });

test('find expands aliases from PROJECT.md (planner → optimizer, scheduler)', () => {
  const ids = run(['find', 'planner', '--json']).json().map((x) => x.id);
  assert.ok(ids.includes('PRB-0003'), ids.join());
  assert.ok(ids.includes('TSK-0002'));
  assert.deepEqual(run(['find', 'tide', '--kind', 'question', '--json']).json().map((x) => x.id), ['QST-0002']);
});

test('overview answers "what do we know": unconfirmed, assumptions, problems by severity', () => {
  const o = run(['overview', '--json']).json();
  assert.equal(o.records, 21);
  assert.match(o.open_problems[0], /^PRB-0003 .*critical/);
  assert.deepEqual(o.unconfirmed_decisions.map((x) => x.split(' ')[0]).sort(), ['DEC-0003', 'REQ-0004']);
  assert.deepEqual(o.unverified_assumptions.map((x) => x.split(' ')[0]), ['FCT-0003', 'FCT-0004']);
});

test('trace answers "why": evidence, sources, links both ways', () => {
  const t = run(['trace', 'DEC-0002', '--json']).json();
  assert.match(t.record, /because it meets the replanning latency target/);
  assert.match(t.sources[0], /^SRC-0001 .*project brief v3/);
  assert.ok(t.links_out.some((l) => l.startsWith('depends_on → REQ-0001')));
  assert.ok(t.links_in.some((l) => l.includes('TSK-0002')));
});

test('impact answers "consequences of a change": transitive dependents', () => {
  const r = run(['impact', 'REQ-0001', '--json']).json();
  assert.match(r.dependents[0].records[0], /^DEC-0002/);
  assert.match(r.dependents[1].records[0], /^TSK-0002/);
  assert.ok(r.related.some((x) => x.startsWith('PRB-0003')));
});

test('changes since review, outputs and staleness, conflicts by kind', () => {
  run(['add', '-', '--name', 'n.md', '--no-process'], { input: 'Update: Harbor will be deployed to eu-north-1 instead, decided by Alex.' });
  const item = run(['inbox', '--json']).json()[0].item;
  const o = run(['output', 'save', '--kind', 'answer', '--title', 'Where do we deploy?', '--question', 'which region do we deploy to', '--based-on', 'DEC-0003'], { input: 'DEC-0003 proposes eu-central-1; it is not confirmed yet.' });
  assert.equal(o.code, 0, o.err);
  assert.equal(run(['outputs', '--stale', '--json']).json().length, 0);
  run(['submit', item], { input: cs([{ op: 'update', id: 'DEC-0003', set: { body: 'Moved to eu-north-1 (reported by Alex).' }, evidence: ev('deployed to eu-north-1 instead') },
    { op: 'create', ref: 'r1', kind: 'requirement', title: 'Data must stay in eu-north-1', key: 'compliance.data.residency', basis: 'fact', evidence: ev('deployed to eu-north-1 instead') }]) });
  run(['commit', item]);
  const stale = run(['outputs', '--stale', '--json']).json();
  assert.equal(stale.length, 1);
  assert.deepEqual(stale[0].changed, ['DEC-0003']);
  assert.equal(run(['outputs', '--question', 'what region are we deploying to', '--json']).json()[0].id, 'OUT-0001');
  const ch = run(['changes', '--json']).json();
  assert.equal(ch.inputs, 1);
  assert.ok(ch.updated.some((x) => x.startsWith('DEC-0003')));
  assert.ok(ch.created.some((x) => x.startsWith('REQ-0005')));
  const cf = run(['conflicts', '--kind', 'requirement', '--json']).json();
  assert.deepEqual([cf[0].a, cf[0].b].sort(), ['REQ-0003', 'REQ-0005']);
});
