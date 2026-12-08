// ci-status — project processor: a CI status JSON becomes one fact per job result, superseding the previous
// result for the same job. Deterministic: no inference is needed for these inputs.
export const meta = {
  name: 'ci-status', version: '1', type: 'processor', generic: false,
  description: 'CI status JSON (kind: ci_status) → fact "CI <job>: <status> (metrics)" keyed ci.<job>.result',
  input: 'JSON {kind: "ci_status", pipeline, job, status, finished_at, metrics, commit}',
  output: 'changeset: create the result fact; supersede the previous result for the job; relate failures to the replanning requirement',
  limitations: 'renders metrics as key=value; no trend analysis',
};
const parse = (ctx) => { try { const j = JSON.parse(ctx.text ?? ''); return j?.kind === 'ci_status' && j.job && j.status ? j : null; } catch { return null; } };
export const detect = (ctx) => (parse(ctx) ? 0.99 : 0);
export function run(ctx, api) {
  const j = parse(ctx);
  const key = `ci.${String(j.job).toLowerCase().replace(/[^a-z0-9]+/g, '-')}.result`;
  const metrics = Object.entries(j.metrics ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
  const evidence = [{ quote: `"job": "${j.job}"` }, { quote: `"status": "${j.status}"` }];
  const create = { op: 'create', ref: 'r1', kind: 'fact', title: `CI ${j.job}: ${j.status}${metrics ? ` (${metrics})` : ''}`.slice(0, 160), key, basis: 'fact', confidence: 'high', body: `Pipeline ${j.pipeline ?? '?'}, commit ${j.commit ?? '?'}, finished ${j.finished_at ?? '?'}.`, tags: ['ci'], evidence };
  const ops = [create];
  for (const prev of api.byKey(key)) ops.push({ op: 'supersede', id: prev.id, by: 'r1', evidence });
  const req = api.byKey('scheduler.replan.latency')[0];
  if (j.status === 'failed' && req && /optimi[sz]er/.test(j.job)) create.links = { relates: [req.id] };
  return { relevance: 'relevant', summary: `CI result for ${j.job}: ${j.status}${metrics ? ` (${metrics})` : ''}.`, rules_applied: [], ops, manual_steps: [] };
}
