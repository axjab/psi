import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARBOR, cs, ev, index, project, readJson } from '../helpers.mjs';
import { makeContext, normalize } from '../../lib/adapters.mjs';
import { findSecrets, hamming, maskSecrets, simhash } from '../../lib/intake.mjs';

const norm = (file) => normalize(makeContext(readFileSync(join(HARBOR, 'inputs', file)), file));

test('adapters: each core format is detected and normalised with location markers', () => {
  const vtt = norm('01-sprint-review.vtt');
  assert.equal(vtt.adapter, 'transcript-vtt');
  assert.match(vtt.text, /^\[00:00:04 Alex Moreau\] Okay, sprint review/m);
  const chat = norm('02-design-chat.json');
  assert.equal(chat.adapter, 'chatgpt-export');
  assert.match(chat.text, /\[msg 2 assistant [^\]]*\] Tide predictions are computed/);
  assert.doesNotMatch(chat.text, /Redis/, 'abandoned branch excluded: only the current conversation path');
  const mail = norm('04-stakeholder-email.eml');
  assert.equal(mail.adapter, 'email');
  assert.match(mail.text, /^From: Ingrid Halvorsen/m);
  assert.match(mail.text, /^Subject: New berth rules/m);
  const html = norm('07-research.html');
  assert.equal(html.adapter, 'html');
  assert.match(html.text, /^# Rolling-horizon berth allocation/);
  assert.match(html.text, /- Rolling-horizon heuristics reduce solve times/);
  assert.doesNotMatch(html.text, /trackVisit|Subscribe/, 'scripts and navigation removed');
  assert.equal(norm('05-issue-812.json').adapter, 'json');
  const code = norm('06-deploy.env');
  assert.equal(code.adapter, 'code');
  assert.match(code.text, /\[L2\] AWS_REGION=eu-central-1/);
  assert.equal(normalize(makeContext(Buffer.from('%PDF-1.7\u0000binary'), 'spec.pdf')).agent_read, true);
  const claude = normalize(makeContext(Buffer.from(JSON.stringify([{ name: 'c', chat_messages: [{ sender: 'human', text: 'hi there' }, { sender: 'assistant', text: 'hello' }] }])), 'c.json'));
  assert.equal(claude.adapter, 'claude-export');
  assert.match(claude.text, /\[msg 1 user\] hi there/);
  const srt = normalize(makeContext(Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nAna: hello world\n\n2\n00:00:03,000 --> 00:00:04,000\nAna: again\n'), 'a.srt'));
  assert.match(srt.text, /\[00:00:01 Ana\] hello world again/);
});

test('adapters never throw on malformed input; they fall back', () => {
  for (const [bytes, name] of [['{"mapping": 5', 'broken.json'], ['', 'empty.txt'], ['WEBVTT\n\nno cues here', 'x.vtt'], ['<html><body><h1>t', 'x.html']]) {
    const r = normalize(makeContext(Buffer.from(bytes), name));
    assert.equal(typeof r.text, 'string');
  }
});

test('secrets: real credentials masked, placeholders and ordinary settings kept', () => {
  const t = readFileSync(join(HARBOR, 'inputs', '06-deploy.env'), 'utf8');
  const m = maskSecrets(t);
  assert.doesNotMatch(m.text, /Vq8mZt2pLx9w|tk_live_4f9a/);
  assert.deepEqual(m.secrets.map((s) => s.type).sort(), ['credential-assignment', 'url-credentials']);
  for (const ok of ['password: ${DB_PASSWORD}', 'api_key = "<your key>"', 'max_tokens: 1024', 'token=changeme']) assert.equal(findSecrets(ok).length, 0, ok);
  for (const bad of ['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', 'AKIAABCDEFGHIJKLMNOP', 'glpat-abcdefghijklmnopqrstu', 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789ab']) assert.equal(findSecrets(bad).length, 1, bad);
});

test('add: masks secrets for the agent; exact re-submission is skipped; near duplicates are flagged', () => {
  const { run, dir } = project('t', null);
  const a = run(['add', join(HARBOR, 'inputs', '06-deploy.env'), '--json']).json()[0];
  assert.equal(a.meta.secrets.length, 2);
  const text = readFileSync(join(dir, 'inbox', a.item, 'text.md'), 'utf8');
  assert.doesNotMatch(text, /Vq8mZt2pLx9w/);
  assert.match(run(['input', a.item]).out, /masked\. Never reproduce credentials/);
  run(['submit', a.item], { input: cs([{ op: 'create', ref: 'f1', kind: 'fact', title: 'Region', basis: 'fact', evidence: ev('AWS_REGION=eu-central-1') }]) });
  run(['commit', a.item]);
  assert.match(run(['add', join(HARBOR, 'inputs', '06-deploy.env')]).out, /duplicate: already processed as SRC-0001/);
  const near = readFileSync(join(HARBOR, 'inputs', '06-deploy.env'), 'utf8').replace('REPLICAS=3', 'REPLICAS=4');
  const n = run(['add', '-', '--name', 'deploy2.env', '--json'], { input: near }).json()[0];
  assert.equal(n.meta.near_duplicate_of, 'SRC-0001');
  for (const f of readdirSync(join(dir, 'sources'))) assert.doesNotMatch(readFileSync(join(dir, 'sources', f), 'utf8'), /Vq8mZt2pLx9w|tk_live/);
});

test('simhash: similar texts are close, different texts are far', () => {
  const a = simhash('the optimizer needed 95 seconds for a full replan of forty vessels in the load test');
  const b = simhash('the optimizer needed 95 seconds for a full replan of forty vessels in the load test today');
  const c = simhash('finance confirmed they need daily billing exports not hourly ones for the export job');
  assert.ok(hamming(a, b) <= 3);
  assert.ok(hamming(a, c) > 10);
});

test('drop folder: files become inbox items exactly once; reprocess restores from trash; trash empty is owner-controlled', async () => {
  const { run, dir, home } = project('t', null);
  const f = join(dir, 'drop', 'note.md');
  writeFileSync(f, 'The gateway runs on port 8443 in production.');
  utimesSync(f, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const r = run(['process', '--deterministic-only']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /dropped note.md → ITEM-0001/);
  assert.ok(!existsSync(f));
  run(['process', '--deterministic-only']);
  assert.equal(run(['inbox', '--json']).json().length, 1, 'exactly once');
  run(['submit', 'ITEM-0001'], { input: cs([{ op: 'create', ref: 'f1', kind: 'fact', title: 'Gateway port', basis: 'fact', evidence: ev('runs on port 8443') }]) });
  run(['commit', 'ITEM-0001']);
  assert.match(run(['trash']).out, /ITEM-0001/);
  assert.match(run(['reprocess', 'ITEM-0001']).out, /ready for processing again/);
  assert.equal(readJson(join(dir, 'inbox', 'ITEM-0001', 'meta.json')).status, 'new');
  assert.match(run(['trash']).out, /trash is empty/);
  run(['discard', 'ITEM-0001', '--owner', 'not needed']);
  assert.equal(run(['trash', 'empty']).code, 2, 'needs the owner');
  assert.match(run(['trash', 'empty', '--owner', 'clean it']).out, /removed 1 raw input/);
  assert.ok(!existsSync(join(home, 'trash', 't')) || readdirSync(join(home, 'trash', 't')).length === 0);
  assert.deepEqual(Object.keys(index(dir)).sort(), ['FCT-0001', 'SRC-0001'], 'knowledge unaffected by trash cleanup');
});
