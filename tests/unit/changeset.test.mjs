// One test per row of the classification table (SPEC §8.3) plus the owner flows (§8.3 owner commands).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cs, ev, index, project, readJson } from '../helpers.mjs';

const Q = 'The API gateway runs on port 8443';
const fact = (ref, extra = {}) => ({ op: 'create', ref, kind: 'fact', title: `Gateway port ${ref}`, basis: 'fact', evidence: ev(Q), ...extra });
const submit = (run, ops, extra) => run(['submit', 'ITEM-0001', '--json'], { input: cs(ops, extra) });
const classes = (r) => r.json().ops.map((o) => o.cls);
function withRecords(ops) {
  const pj = project();
  const s = submit(pj.run, ops); assert.equal(s.code, 0, s.out + s.err);
  const c = pj.run(['commit', 'ITEM-0001']); assert.equal(c.code, 0, c.out + c.err);
  const f = `${pj.home}/n2.md`;
  pj.run(['add', '-', '--name', 'n2.md', '--no-process'], { input: 'We decided to adopt OpenTelemetry. The gateway actually runs on port 9443 since Monday. Ana thinks the cache is too small. Task finished.' });
  return { ...pj, f };
}
const submit2 = (run, ops) => run(['submit', 'ITEM-0002', '--json'], { input: cs(ops) });

test('auto: create with a fresh key; decisions and requirements are created proposed', () => {
  const { run, dir } = project();
  const r = submit(run, [fact('f1', { key: 'gw.port' }), { op: 'create', ref: 'd1', kind: 'decision', title: 'Adopt OpenTelemetry', basis: 'proposal', reported: true, evidence: ev('We decided to adopt OpenTelemetry') }]);
  assert.deepEqual(classes(r), ['auto', 'auto']);
  assert.equal(run(['commit', 'ITEM-0001']).code, 0);
  const idx = index(dir);
  assert.equal(idx['DEC-0001'].status, 'proposed');
  assert.equal(idx['DEC-0001'].reported, true);
  assert.equal(idx['FCT-0001'].status, 'current');
  for (const id of ['FCT-0001', 'DEC-0001']) assert.deepEqual(idx[id].sources, ['SRC-0001'], 'provenance');
});

test('rejected: creating a decision or requirement as accepted, or setting confirmed', () => {
  const { run } = project();
  const r = submit(run, [{ op: 'create', ref: 'd1', kind: 'decision', title: 'Adopt OpenTelemetry', basis: 'fact', status: 'accepted', evidence: ev('We decided to adopt OpenTelemetry') },
    fact('f1', { confirmed: 'yes' })]);
  assert.deepEqual(classes(r), ['rejected', 'rejected']);
  assert.match(r.json().errors.join(), /proposed until the owner confirms it/);
  assert.match(r.json().errors.join(), /only the owner confirms records/);
  assert.notEqual(run(['commit', 'ITEM-0001']).code, 0, 'commit refuses an invalid changeset');
});

test('rejected: missing evidence, quote not in the input; ellipsis quotes are accepted', () => {
  const { run } = project();
  const r = submit(run, [fact('a', { evidence: [] }), fact('b', { evidence: ev('the gateway runs on port 9999') }), fact('c', { evidence: ev('The API gateway ... port 8443') })]);
  assert.deepEqual(classes(r), ['rejected', 'rejected', 'auto']);
  assert.match(r.json().errors.join(), /quote not found in the input/);
});

test('rejected: credentials in any field; unknown operations such as delete', () => {
  const { run } = project();
  const r = submit(run, [fact('a', { body: 'token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij12' }), { op: 'delete', id: 'FCT-0001' }]);
  assert.deepEqual(classes(r), ['rejected', 'rejected']);
  assert.match(r.json().errors.join(), /contains a credential/);
  assert.match(r.json().errors.join(), /unknown op "delete"/);
});

test('auto: update and supersede of unconfirmed records; pending: the same on confirmed records and basis changes', () => {
  const { run, dir } = withRecords([fact('f1', { key: 'gw.port' }), { op: 'create', ref: 't1', kind: 'task', title: 'Finish it', basis: 'fact', evidence: ev(Q) }, fact('f2', { key: 'other.key', title: 'Confirmed fact' })]);
  assert.equal(run(['confirm', 'FCT-0002', '--owner', 'yes']).code, 0);
  const r = submit2(run, [
    { op: 'create', ref: 'n1', kind: 'fact', title: 'Gateway port 9443', key: 'gw.port', basis: 'fact', evidence: ev('runs on port 9443 since Monday') },
    { op: 'supersede', id: 'FCT-0001', by: 'n1', evidence: ev('runs on port 9443') },
    { op: 'update', id: 'TSK-0001', set: { status: 'done' }, evidence: ev('Task finished.') },
    { op: 'update', id: 'FCT-0002', set: { title: 'Changed' }, evidence: ev('Task finished.') },
    { op: 'update', id: 'TSK-0001', set: { basis: 'opinion' }, evidence: ev('Task finished.') },
  ]);
  assert.deepEqual(classes(r), ['auto', 'auto', 'auto', 'pending', 'pending']);
  const c = run(['commit', 'ITEM-0002', '--json']).json();
  assert.equal(c.status, 'pending');
  const idx = index(dir);
  assert.equal(idx['FCT-0001'].status, 'superseded');
  assert.equal(idx['FCT-0001'].superseded_by, 'FCT-0003');
  assert.equal(idx['TSK-0001'].status, 'done');
  assert.equal(idx['FCT-0002'].title, 'Confirmed fact', 'confirmed record untouched');
  assert.ok(existsSync(join(dir, 'inbox', 'ITEM-0002')), 'raw kept while decisions are pending');
});

test('key collision with an unconfirmed fact: created disputed, linked, and queued for the owner', () => {
  const { run, dir } = withRecords([fact('f1', { key: 'gw.port' })]);
  const r = submit2(run, [{ op: 'create', ref: 'n1', kind: 'fact', title: 'Gateway port 9443', key: 'gw.port', basis: 'fact', evidence: ev('runs on port 9443') }]);
  assert.match(r.json().warnings.join(), /already held by FCT-0001/);
  const c = run(['commit', 'ITEM-0002', '--json']).json();
  assert.equal(c.pending[0].type, 'conflict');
  const idx = index(dir);
  assert.equal(idx['FCT-0002'].status, 'disputed');
  assert.deepEqual(idx['FCT-0002'].conflicts_with, ['FCT-0001']);
  assert.match(run(['conflicts']).out, /FCT-0001[\s\S]*FCT-0002|FCT-0002[\s\S]*FCT-0001/);
});

test('conflicts involving decisions are owner-reviewed; conflicts between unconfirmed facts are just recorded', () => {
  const { run } = withRecords([fact('f1'), fact('f2', { title: 'Another' }), { op: 'create', ref: 'd1', kind: 'decision', title: 'Adopt OpenTelemetry', basis: 'proposal', evidence: ev('We decided to adopt OpenTelemetry') }]);
  const r = submit2(run, [{ op: 'conflict', a: 'FCT-0001', b: 'FCT-0002', note: 'they disagree' }, { op: 'conflict', a: 'FCT-0001', b: 'DEC-0001', note: 'decision vs fact' }]);
  assert.deepEqual(r.json().ops.map((o) => o.effects.includes('owner-review')), [false, true]);
  const c = run(['commit', 'ITEM-0002', '--json']).json();
  assert.deepEqual(c.pending.map((x) => x.type), ['conflict']);
});

test('pending: rules, profile changes, external actions, changes outside the store, escalations and their dependents', () => {
  const { run } = project();
  const r = submit(run, [
    { op: 'propose_rule', title: 'Ports', rule: 'Record every port number as a fact with key <service>.port', rationale: 'ports matter' },
    { op: 'profile_update', section: 'Aliases', lines: ['- api gateway: gateway, edge'] },
    { op: 'external_action', action: 'post a comment on issue 12', draft: 'hello' },
    { op: 'change_proposal', target: 'repo/README.md', description: 'document port 8443' },
    fact('f1', { needs_approval: true }),
    { op: 'create', ref: 'f2', kind: 'fact', title: 'Depends on f1', basis: 'fact', evidence: ev(Q), links: { relates: ['f1'] } },
  ]);
  assert.deepEqual(classes(r), ['pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
  const c = run(['commit', 'ITEM-0001', '--json']).json();
  assert.deepEqual(c.pending.map((x) => x.type).sort(), ['approval', 'change', 'external_action', 'profile', 'rule']);
  assert.deepEqual(c.created, []);
});

test('owner approvals apply rules, profile lines and escalated records; raw goes to trash when the queue for the input is empty', () => {
  const { run, dir, home } = project();
  submit(run, [{ op: 'propose_rule', title: 'Ports', applies: 'ports', rule: 'Record every port number as a fact with key <service>.port', rationale: 'ports matter' },
    { op: 'profile_update', section: 'Aliases', lines: ['- api gateway: gateway, edge'] }, fact('f1', { needs_approval: true })]);
  const c = run(['commit', 'ITEM-0001', '--json']).json();
  const [appr, rule, prof] = ['approval', 'rule', 'profile'].map((t) => c.pending.find((x) => x.type === t).id);
  assert.equal(run(['approve', rule, '--owner', 'good rule']).code, 0);
  assert.match(readFileSync(join(dir, 'rules.md'), 'utf8'), /## RULE-012 — Ports[\s\S]*Approved: .*good rule/);
  assert.equal(run(['approve', prof, '--owner', 'yes']).code, 0);
  assert.match(readFileSync(join(dir, 'PROJECT.md'), 'utf8'), /- api gateway: gateway, edge/);
  assert.ok(existsSync(join(dir, 'inbox', 'ITEM-0001')));
  const a = run(['approve', appr, '--owner', 'fine']);
  assert.match(a.out, /applied: FCT-0001[\s\S]*moved to trash/);
  assert.ok(!existsSync(join(dir, 'inbox', 'ITEM-0001')));
  assert.equal(readdirSync(join(home, 'trash', 't')).length, 1);
  assert.equal(index(dir)['FCT-0001'].sources[0], 'SRC-0001');
  assert.match(run(['verify']).out, /^OK/);
});

test('needs_rule: nothing is applied, raw stays; an approved proposed rule makes the item ready to reprocess', () => {
  const { run, dir } = project();
  const c = submit(run, [{ op: 'ask_owner', text: 'Should vendor price lists be recorded?', needs_rule: true, proposed_rule: { title: 'Vendor prices', rule: 'Record vendor prices as facts with key cost.<vendor>', rationale: 'budget' } }, fact('f1')]);
  assert.equal(c.json().needs_rule, true);
  const r = run(['commit', 'ITEM-0001', '--json']).json();
  assert.equal(r.status, 'needs_rule');
  assert.equal(Object.keys(index(dir)).length, 0, 'nothing applied, not even a source record');
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0001', 'meta.json')).status, 'needs_rule');
  const ap = run(['approve', r.pending[0].id, '--owner', 'yes, record them']);
  assert.match(ap.out, /added RULE-012[\s\S]*ready to reprocess/);
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0001', 'meta.json')).status, 'new');
});

test('irrelevant input: no knowledge, a source note, raw to trash; knowledge ops are refused', () => {
  const { run, dir } = project();
  const bad = run(['submit', 'ITEM-0001', '--json'], { input: JSON.stringify({ relevance: 'irrelevant', summary: 'office party newsletter', ops: [fact('f1')] }) });
  assert.match(bad.json().errors.join(), /irrelevant input must not create knowledge/);
  run(['submit', 'ITEM-0001'], { input: JSON.stringify({ relevance: 'irrelevant', summary: 'office party newsletter', ops: [] }) });
  const r = run(['commit', 'ITEM-0001', '--json']).json();
  assert.equal(r.status, 'processed');
  assert.deepEqual(Object.keys(index(dir)), ['SRC-0001']);
});

test('owner commands: confirm accepts, refuses unattended and without the owner\'s words; disputed facts cannot be confirmed', () => {
  const { run, dir } = withRecords([{ op: 'create', ref: 'd1', kind: 'decision', title: 'Adopt OpenTelemetry', basis: 'proposal', evidence: ev('We decided to adopt OpenTelemetry') }, fact('f1', { key: 'gw.port' })]);
  for (const args of [['confirm', 'DEC-0001'], ['retire', 'FCT-0001', '--status', 'retracted'], ['rule', 'add', '--title', 'x', 'y'], ['discard', 'ITEM-0002'], ['trash', 'empty'], ['tools', 'activate', 'x'], ['restore', 'x']]) {
    assert.equal(run([...args, '--owner', 'x'], { env: { PSI_HEADLESS: '1' } }).code, 4, `${args[0]} refused unattended`);
  }
  assert.equal(run(['confirm', 'DEC-0001']).code, 2, 'needs --owner');
  assert.match(run(['confirm', 'DEC-0001', '--owner', 'adopt it']).out, /DEC-0001 confirmed \(accepted\)/);
  const d = readFileSync(join(dir, index(dir)['DEC-0001'].file), 'utf8');
  assert.match(d, /confirmed: "\d{4}-\d{2}-\d{2} owner: adopt it"/);
  submit2(run, [{ op: 'create', ref: 'n1', kind: 'fact', title: 'Gateway port 9443', key: 'gw.port', basis: 'fact', evidence: ev('runs on port 9443') }]);
  run(['commit', 'ITEM-0002']);
  assert.match(run(['confirm', 'FCT-0002', '--owner', 'yes it is right']).err, /disputed/);
});
