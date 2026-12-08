import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARBOR, ROOT, cli, cs, ev, index, tmpHome } from '../helpers.mjs';
import { buildHarbor, installTool } from '../fixtures/harbor/build.mjs';

function harbor() { const home = tmpHome(); buildHarbor(home); return { home, dir: join(home, 'projects', 'harbor'), run: (a, o = {}) => cli(home, a, { project: 'harbor', ...o }) }; }
const input = (f) => join(HARBOR, 'inputs', f);

test('draft tools are listed but never run; activation needs passing tests and the owner', () => {
  const { home, dir, run } = harbor();
  installTool(home, 'standup-export', { activate: false });
  assert.match(run(['tools']).out, /standup-export \[project adapter v1\] draft/);
  assert.match(run(['add', input('10-standup-2026-12-01.json'), '--json']).out, /"adapter": "json"/, 'draft adapter not used');
  writeFileSync(join(dir, 'tools', 'standup-export.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert'; test('x', () => assert.equal(1, 2));");
  const bad = run(['tools', 'activate', 'standup-export', '--owner', 'activate']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /tests of standup-export fail/);
  copyFileSync(join(HARBOR, 'tools', 'standup-export.test.mjs'), join(dir, 'tools', 'standup-export.test.mjs'));
  assert.equal(run(['tools', 'activate', 'standup-export', '--owner', 'activate']).code, 0);
  assert.match(run(['add', input('11-standup-2026-12-08.json'), '--json']).out, /"adapter": "standup-export"/);
});

test('an active tool stops running when its file changes (hash pinning)', () => {
  const { home, dir, run } = harbor();
  installTool(home, 'standup-export');
  writeFileSync(join(dir, 'tools', 'standup-export.mjs'), `${readFileSync(join(dir, 'tools', 'standup-export.mjs'), 'utf8')}\n// edited\n`);
  assert.match(run(['tools']).out, /standup-export .*modified \(inactive until re-approved\)/);
  assert.match(run(['add', input('10-standup-2026-12-01.json'), '--json']).out, /"adapter": "json"/);
});

test('a processor handles its inputs with zero inference and keeps knowledge current', () => {
  const { home, dir, run } = harbor();
  installTool(home, 'ci-status');
  const r = run(['add', input('12-ci-status.json')]);
  assert.match(r.out, /added and processed deterministically[\s\S]*via processor:ci-status[\s\S]*FCT-0006 "CI optimizer-loadtest: failed \(vessels=40, replan_seconds=71\)"/);
  run(['add', '-', '--name', 'ci2.json'], { input: JSON.stringify({ kind: 'ci_status', pipeline: 'harbor/main#4420', job: 'optimizer-loadtest', status: 'passed', metrics: { vessels: 40, replan_seconds: 14 }, commit: 'f00' }) });
  const idx = index(dir);
  assert.equal(idx['FCT-0006'].status, 'superseded');
  assert.equal(idx['FCT-0007'].status, 'current');
  assert.deepEqual(idx['FCT-0006'].relates, ['REQ-0001']);
  const s = run(['stats', '--json']).json();
  assert.equal(s.tools.by_processor, 2);
  assert.equal(s.inference.agent_runs, 0);
  assert.equal(s.tools.zero_inference_share, '67%');
});

test('improve: a repeated manual step becomes a tool proposal; after activation it is no longer proposed', () => {
  const { home, run } = harbor();
  for (const f of ['10-standup-2026-12-01.json', '11-standup-2026-12-08.json']) {
    const it = run(['add', input(f), '--json']).json()[0].item;
    const q = /"today": "([^"]+)"/.exec(run(['input', it]).out)[1];
    run(['submit', it], { input: cs([{ op: 'create', ref: 'f1', kind: 'fact', title: `Standup: ${q}`, basis: 'fact', evidence: ev(q) }], { manual_steps: [{ signature: 'resolve-standupbot-user-ids', note: 'mapped U01-U03 by hand' }] }) });
    assert.equal(run(['commit', it]).code, 0);
  }
  const p1 = run(['improve', '--json']).json();
  assert.ok(p1.some((x) => x.category === 'new-tool' && /resolve-standupbot-user-ids/.test(x.title)), JSON.stringify(p1));
  installTool(home, 'standup-export');
  const p2 = run(['improve', '--json']).json();
  assert.ok(!p2.some((x) => /resolve-standupbot-user-ids/.test(x.title)), 'covered by an active tool, no step since activation');
});

test('promotion is owner-approved and limited to generic, active, tested tools', () => {
  const { home, dir, run } = harbor();
  installTool(home, 'standup-export');
  assert.match(run(['promote', 'standup-export', '--owner', 'promote']).err, /not marked generic/);
  const src = readFileSync(join(dir, 'tools', 'standup-export.mjs'), 'utf8').replace("generic: false", "generic: true").replace("name: 'standup-export'", "name: 'standupbot-generic'");
  writeFileSync(join(dir, 'tools', 'standupbot-generic.mjs'), src);
  writeFileSync(join(dir, 'tools', 'standupbot-generic.test.mjs'), readFileSync(join(dir, 'tools', 'standup-export.test.mjs'), 'utf8').replace('./standup-export.mjs', './standupbot-generic.mjs'));
  assert.equal(run(['tools', 'activate', 'standupbot-generic', '--owner', 'ok']).code, 0);
  assert.equal(run(['promote', 'standupbot-generic'], { env: { PSI_HEADLESS: '1' } }).code, 4);
  const engineFile = join(ROOT, 'tools', 'standupbot-generic.mjs');
  try {
    const r = run(['promote', 'standupbot-generic', '--owner', 'promote it']);
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(engineFile));
    assert.match(run(['tools']).out, /standupbot-generic \[engine adapter v1\] active/);
  } finally { rmSync(engineFile, { force: true }); rmSync(engineFile.replace('.mjs', '.test.mjs'), { force: true }); }
});
