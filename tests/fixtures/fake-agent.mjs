#!/usr/bin/env node
// A deterministic stand-in for `claude -p` used by the runner tests. It only uses the `psi` CLI from PATH,
// exactly like the real headless agent, and prints a claude-style JSON result.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const prompt = process.argv.slice(2).join(' ');
const items = [...new Set(prompt.match(/ITEM-\d{4}/g) ?? [])];
const mode = process.env.FAKE_MODE ?? 'fact';
const psi = (args, input) => spawnSync('psi', args, { input, encoding: 'utf8', env: process.env });
const probe = (s) => process.env.FAKE_PROBE && appendFileSync(process.env.FAKE_PROBE, `${s}\n`);
probe(`headless=${process.env.PSI_HEADLESS} project=${process.env.PSI_PROJECT}`);
probe(`approve-exit=${psi(['approve', 'PND-0001', '--owner', 'agent pretending']).status}`);
const lines = [];
for (const item of items) {
  if (mode === 'nocommit') { lines.push(`${item} failed`); continue; }
  const text = psi(['input', item]).stdout;
  const body = text.split('\n---\n')[1] ?? '';
  const first = body.split('\n').map((l) => l.trim()).find((l) => l.length > 12) ?? '';
  const quote = first.replace(/^\[[^\]]*\]\s*/, '').slice(0, 40).trim();
  const ops = [{ op: 'create', ref: 'f1', kind: 'fact', title: `Noted: ${quote}`.slice(0, 100), basis: 'fact', evidence: [{ quote }] }];
  if (mode === 'needs-owner') ops.push({ op: 'update', id: process.env.FAKE_CONFIRMED, set: { title: 'changed by agent' }, evidence: [{ quote }] });
  const cs = { relevance: 'relevant', summary: `fake agent processed ${item}`, ops, manual_steps: process.env.FAKE_STEP ? [{ signature: process.env.FAKE_STEP, note: 'by hand' }] : [] };
  psi(['submit', item], JSON.stringify(cs));
  const c = psi(['commit', item, '--json']);
  const r = JSON.parse(c.stdout || '{}');
  lines.push(`${item} ${r.status ?? 'failed'}`);
  for (const p of r.pending ?? []) lines.push(`needs_confirmation: ${p.type} ${p.id} - psi approve ${p.id}`);
}
console.log(JSON.stringify({ type: 'result', result: lines.join('\n'), total_cost_usd: 0.0125 * items.length, num_turns: 3 * items.length, usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 4000 } }));
