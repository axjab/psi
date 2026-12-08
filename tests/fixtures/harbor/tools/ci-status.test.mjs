import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detect, run } from './ci-status.mjs';

const text = JSON.stringify({ kind: 'ci_status', pipeline: 'p#1', job: 'optimizer-loadtest', status: 'failed', metrics: { vessels: 40, replan_seconds: 71 }, commit: 'abc' });
const api = (byKey = {}) => ({ byKey: (k) => byKey[k] ?? [] });

test('detects only ci_status JSON', () => {
  assert.ok(detect({ text }) > 0.9);
  assert.equal(detect({ text: '{"kind":"other"}' }), 0);
  assert.equal(detect({ text: 'nope' }), 0);
});
test('creates a keyed fact with evidence', () => {
  const cs = run({ text }, api());
  assert.equal(cs.ops[0].key, 'ci.optimizer-loadtest.result');
  assert.match(cs.ops[0].title, /failed \(vessels=40, replan_seconds=71\)/);
  assert.equal(cs.ops.length, 1);
});
test('supersedes the previous result and relates failures to the replanning requirement', () => {
  const cs = run({ text }, api({ 'ci.optimizer-loadtest.result': [{ id: 'FCT-0009' }], 'scheduler.replan.latency': [{ id: 'REQ-0001' }] }));
  assert.deepEqual(cs.ops[1], { op: 'supersede', id: 'FCT-0009', by: 'r1', evidence: cs.ops[0].evidence });
  assert.deepEqual(cs.ops[0].links, { relates: ['REQ-0001'] });
});
