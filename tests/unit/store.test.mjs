import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, cliAsync, cs, ev, index, project, tmpHome } from '../helpers.mjs';
import { parseRecord, serializeRecord } from '../../lib/store.mjs';

test('record format round-trips special characters and lists', () => {
  const r = { id: 'FCT-0001', kind: 'fact', title: 'Uses: "quotes", commas, [brackets] # and hashes', status: 'current', key: 'a.b', basis: 'fact', confidence: 'high', reported: true,
    sources: ['SRC-0001'], depends_on: [], relates: ['REQ-0001'], conflicts_with: [], supersedes: [], tags: ['x, y', 'z'], created: '2026-01-01', updated: '2026-01-02',
    text: 'Body line 1\nline 2', evidence: [{ quote: 'he said "go" [now]', source: 'SRC-0001', loc: '00:01:02 Ana' }], history: ['2026-01-01 created'] };
  const back = parseRecord(serializeRecord(r));
  assert.deepEqual(back, r);
});

test('malformed frontmatter is reported with the file name', () => {
  assert.throws(() => parseRecord('no frontmatter', 'knowledge/x.md'), /knowledge\/x.md: no frontmatter/);
  assert.throws(() => parseRecord('---\nthis is not a pair\n---\n', 'k.md'), /k.md: frontmatter line 2/);
});

test('missing PSI_HOME explains itself and exits 2', () => {
  const r = cli(undefined, ['status'], { env: { PSI_HOME: '' } });
  assert.equal(r.code, 2);
  assert.match(r.err, /PSI_HOME is not set/);
  assert.match(r.err, /export PSI_HOME=/);
});

test('no project selected lists the known projects; projects are isolated', () => {
  const { home, run } = project('alpha');
  assert.equal(cli(home, ['init', 'beta'], { project: '' }).code, 0);
  const none = cli(home, ['status'], { project: '' });
  assert.equal(none.code, 2);
  assert.match(none.err, /Known projects: alpha, beta/);
  assert.match(run(['inbox']).out, /ITEM-0001/);
  assert.match(cli(home, ['inbox'], { project: 'beta' }).out, /inbox: empty/);
  // .psi-project file resolution
  mkdirSync(join(home, 'repo', 'src'), { recursive: true });
  writeFileSync(join(home, 'repo', '.psi-project'), 'beta\n');
  const viaFile = cli(home, ['inbox', '--json'], { project: '', cwd: join(home, 'repo', 'src') });
  assert.equal(viaFile.code, 0, viaFile.err);
  assert.deepEqual(viaFile.json(), [], 'resolved beta from the .psi-project file in an ancestor directory');
  assert.match(cli(home, ['inbox'], { project: 'alpha', cwd: join(home, 'repo') }).out, /ITEM-0001/, 'PSI_PROJECT overrides the file');
});

test('commit is atomic: a crash at any phase leaves either the old or the new state', async (t) => {
  for (const point of ['staged', 'marked', 'applied:0', 'applied:2', 'logged']) {
    await t.test(point, () => {
      const { run, dir } = project();
      const ops = [1, 2, 3].map((n) => ({ op: 'create', ref: `f${n}`, kind: 'fact', title: `Fact ${n}`, key: `k.f${n}`, basis: 'fact', evidence: ev('The API gateway runs on port 8443') }));
      assert.equal(run(['submit', 'ITEM-0001'], { input: cs(ops) }).code, 0);
      const crash = run(['commit', 'ITEM-0001'], { env: { PSI_CRASH_AT: point } });
      assert.equal(crash.code, 99, `crash at ${point}`);
      run(['recover']);
      const v = run(['verify']);
      assert.equal(v.code, 0, v.out + v.err);
      assert.match(v.out, /^OK/);
      const facts = Object.keys(index(dir)).filter((x) => x.startsWith('FCT'));
      if (['staged'].includes(point)) {
        assert.equal(facts.length, 0, 'rolled back');
        assert.equal(run(['commit', 'ITEM-0001']).code, 0, 'can commit again after rollback');
      } else {
        assert.equal(facts.length, 3, 'rolled forward');
        assert.ok(!existsSync(join(dir, 'inbox', 'ITEM-0001')), 'recovery finished verification and moved the raw input to trash');
        const log = readFileSync(join(dir, 'log.jsonl'), 'utf8');
        assert.equal(log.split('"type":"commit"').length - 1, 1, 'commit logged exactly once');
      }
      assert.equal(Object.keys(index(dir)).filter((x) => x.startsWith('FCT')).length, 3);
      assert.ok(!existsSync(join(dir, '.journal')) || readdirSync(join(dir, '.journal')).length === 0);
    });
  }
});

test('parallel adds get unique IDs; parallel commits serialize without lost updates', async () => {
  const home = tmpHome();
  cli(home, ['init', 't']);
  const adds = await Promise.all([...Array(8).keys()].map((n) => cliAsync(home, ['add', '-', '--name', `n${n}.md`, '--no-process'], { input: `Note ${n}: the service ${n} uses port ${8000 + n}.` })));
  for (const a of adds) assert.equal(a.code, 0, a.err);
  const items = cli(home, ['inbox', '--json']).json().map((m) => m.item).sort();
  assert.equal(items.length, 8);
  assert.equal(new Set(items).size, 8);
  for (const [i, it] of items.entries()) {
    const n = Number(cli(home, ['input', it]).out.match(/Note (\d+)/)[1]);
    const r = cli(home, ['submit', it], { input: cs([{ op: 'create', ref: 'f', kind: 'fact', title: `Service ${n} port`, key: `svc.s${n}.port`, basis: 'fact', evidence: ev(`the service ${n} uses port ${8000 + n}`) }]) });
    assert.equal(r.code, 0, `${i} ${r.out}${r.err}`);
  }
  const commits = await Promise.all(items.map((it) => cliAsync(home, ['commit', it])));
  for (const c of commits) assert.equal(c.code, 0, c.err);
  const dir = join(home, 'projects', 't');
  const facts = Object.keys(index(dir)).filter((x) => x.startsWith('FCT')).sort();
  assert.deepEqual(facts, [...Array(8).keys()].map((n) => `FCT-${String(n + 1).padStart(4, '0')}`));
  assert.match(cli(home, ['verify']).out, /^OK: 16 records/);
});
