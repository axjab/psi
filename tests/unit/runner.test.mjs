import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, cs, ev, index, project, readJson } from '../helpers.mjs';

const FAKE = join(ROOT, 'tests', 'fixtures', 'fake-agent.mjs');
const useFake = (home) => writeFileSync(join(home, 'config.json'), JSON.stringify({ agent: { command: [process.execPath, FAKE, '{prompt}'] } }));

test('headless processing: agent runs unattended, cannot approve, commits; cost and turns are logged', () => {
  const { run, home, dir } = project();
  useFake(home);
  const probe = join(home, 'probe.txt');
  const r = run(['process'], { env: { FAKE_PROBE: probe } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ITEM-0001 processed \(agent\)/);
  assert.match(readFileSync(probe, 'utf8'), /headless=1 project=t\napprove-exit=4/);
  assert.equal(Object.keys(index(dir)).filter((x) => x.startsWith('FCT')).length, 1);
  const s = run(['stats', '--json']).json();
  assert.equal(s.inference.agent_runs, 1);
  assert.equal(s.inference.cost_usd, 0.0125);
});

test('unattended run with a decision for the owner: pending queue filled, raw kept, shown first next session', () => {
  const { run, home, dir } = project();
  run(['submit', 'ITEM-0001'], { input: cs([{ op: 'create', ref: 'f1', kind: 'fact', title: 'Gateway port', key: 'gw.port', basis: 'fact', evidence: ev('The API gateway runs on port 8443') }]) });
  run(['commit', 'ITEM-0001']);
  run(['confirm', 'FCT-0001', '--owner', 'correct']);
  run(['add', '-', '--name', 'n2.md', '--no-process'], { input: 'The API gateway now runs on port 9443 after the migration.' });
  useFake(home);
  const r = run(['process'], { env: { FAKE_MODE: 'needs-owner', FAKE_CONFIRMED: 'FCT-0001' } });
  assert.match(r.err, /needs_confirmation: approval PND-0001/);
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0002', 'meta.json')).status, 'pending');
  assert.equal(index(dir)['FCT-0001'].title, 'Gateway port', 'confirmed record untouched');
  const st = run(['status']).out;
  assert.ok(st.indexOf('pending queue: 1') < st.indexOf('inbox:'), 'pending queue presented first');
});

test('an agent that does not commit leaves the item failed with its raw input; batching and cost caps apply', () => {
  const { run, home, dir } = project();
  run(['add', '-', '--name', 'b.md', '--no-process'], { input: 'Second note: the scheduler runs every five minutes.' });
  run(['add', '-', '--name', 'c.md', '--no-process'], { input: 'Third note: the exporter writes CSV files nightly.' });
  useFake(home);
  const r = run(['process', '--batch', '2', '--max-cost', '0.01'], { env: { FAKE_MODE: 'nocommit' } });
  assert.match(r.out, /ITEM-0001 failed[\s\S]*ITEM-0002 failed/);
  assert.match(r.err, /cost cap reached/);
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0001', 'meta.json')).status, 'failed');
  assert.ok(existsSync(join(dir, 'inbox', 'ITEM-0001', 'raw.md')));
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0003', 'meta.json')).status, 'new', 'left for the next run');
  assert.match(run(['improve']).out, /failed inbox items/);
});

test('serve: token required, wrong token refused, valid POST queues an item; localhost by default', async () => {
  const { home } = project('t', null);
  const { serve } = await import('../../lib/runner.mjs');
  process.env.PSI_HOME = home;
  delete process.env.PSI_SERVE_TOKEN;
  assert.throws(() => serve({ port: 0 }), /PSI_SERVE_TOKEN/);
  process.env.PSI_SERVE_TOKEN = 'a-very-long-test-token-123';
  const server = await serve({ port: 0 });
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const url = `http://127.0.0.1:${port}/projects/t/inbox`;
  assert.equal((await fetch(url, { method: 'POST', body: 'x' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', body: 'x', headers: { authorization: 'Bearer wrong-token-wrong-token-1' } })).status, 401);
  const ok = await fetch(url, { method: 'POST', body: 'Webhook: deploy 812 finished on eu-central-1.', headers: { authorization: 'Bearer a-very-long-test-token-123', 'x-filename': 'deploy.txt' } });
  assert.equal(ok.status, 201);
  assert.deepEqual(await ok.json(), { item: 'ITEM-0001', status: 'queued' });
  assert.equal((await fetch(`http://127.0.0.1:${port}/projects/nope/inbox`, { method: 'POST', body: 'x', headers: { authorization: 'Bearer a-very-long-test-token-123' } })).status, 404);
  server.close();
});

test('backup → restore round-trips byte-identically; damaged backups are refused', () => {
  const { run, dir, home } = project();
  run(['submit', 'ITEM-0001'], { input: cs([{ op: 'create', ref: 'f1', kind: 'fact', title: 'Gateway port', basis: 'fact', evidence: ev('runs on port 8443') }]) });
  run(['commit', 'ITEM-0001']);
  const b = run(['backup', '--json']).json();
  const before = readFileSync(join(dir, 'knowledge', readdirSyncSafe(join(dir, 'knowledge'))[0]));
  run(['add', '-', '--name', 'x.md', '--no-process'], { input: 'An extra note that will disappear on restore.' });
  const snap = b.dest.split('/').pop();
  const r = run(['restore', snap, '--owner', 'restore it']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /verify: OK/);
  assert.deepEqual(readFileSync(join(dir, 'knowledge', readdirSyncSafe(join(dir, 'knowledge'))[0])), before);
  assert.equal(run(['inbox', '--json']).json().length, 0);
  writeFileSync(join(home, 'backups', 't', snap, 'index.json'), 'tampered');
  assert.match(run(['restore', snap, '--owner', 'again']).err, /damaged/);
});

test('migrate: refuses a newer store schema; applies registered migrations in order with a backup', async () => {
  const { run, dir, home } = project();
  const s = readJson(join(dir, 'store.json'));
  writeFileSync(join(dir, 'store.json'), JSON.stringify({ ...s, schema: 99 }));
  assert.equal(run(['status']).code, 2);
  assert.match(run(['migrate']).err, /newer than this engine/);
  writeFileSync(join(dir, 'store.json'), JSON.stringify({ ...s, schema: 0 }));
  assert.match(run(['status']).err, /psi migrate/);
  process.env.PSI_HOME = home;
  const { migrate } = await import('../../lib/runner.mjs');
  const { projectPaths } = await import('../../lib/config.mjs');
  const calls = [];
  const r = migrate(projectPaths('t'), { migrations: { 0: () => calls.push('0→1') }, target: 1 });
  assert.deepEqual(r.applied, ['0→1']);
  assert.deepEqual(calls, ['0→1']);
  assert.ok(existsSync(r.backup));
  assert.equal(run(['status']).code, 0);
});

function readdirSyncSafe(d) { return existsSync(d) ? requireFs().readdirSync(d).sort() : []; }
function requireFs() { return { readdirSync: (d) => readdirSyncImpl(d) }; }
import { readdirSync as readdirSyncImpl } from 'node:fs';
