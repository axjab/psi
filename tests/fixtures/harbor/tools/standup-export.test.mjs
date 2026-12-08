import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detect, meta, normalize } from './standup-export.mjs';

const ctx = (obj) => ({ text: typeof obj === 'string' ? obj : JSON.stringify(obj), filename: 'x.json', ext: 'json' });
const sample = { standupbot_export: 1, team: 'harbor', users: { U01: 'mira' }, entries: [{ user: 'U01', ts: 1764579600, yesterday: 'a', today: 'b', blockers: 'none' }, { user: 'U09', ts: 1764579660, yesterday: 'c', today: 'd', blockers: 'x' }] };

test('meta is complete', () => { for (const k of ['name', 'version', 'type', 'description', 'input', 'output', 'limitations']) assert.ok(meta[k], k); });
test('detects standupbot exports only', () => {
  assert.ok(detect(ctx(sample)) > 0.9);
  assert.equal(detect(ctx({ entries: [] })), 0);
  assert.equal(detect(ctx('not json')), 0);
  assert.equal(detect({ text: null }), 0);
});
test('resolves user ids to names and keeps unknown ids', () => {
  const { text, format } = normalize(ctx(sample));
  assert.equal(format, 'standup');
  assert.match(text, /\[2025-12-01 09:00 mira\] yesterday: a \| today: b \| blockers: none/);
  assert.match(text, /\[2025-12-01 09:01 U09\]/);
});
