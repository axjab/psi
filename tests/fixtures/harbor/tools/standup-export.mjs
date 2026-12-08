// standup-export — project adapter: standupbot JSON export → one line per person with names and times.
// Written after the agent resolved standupbot user IDs by hand (manual step "resolve-standupbot-user-ids").
export const meta = {
  name: 'standup-export', version: '1', type: 'adapter', generic: false,
  description: 'standupbot JSON export → [YYYY-MM-DD HH:MM name] yesterday | today | blockers',
  input: 'JSON with "standupbot_export": 1, a users map and entries', output: 'text, one line per entry, user IDs resolved to names',
  limitations: 'standupbot export version 1 only; unknown user IDs are kept as IDs', handles_signature: 'resolve-standupbot-user-ids',
};
const parse = (ctx) => {
  if (ctx.text === null) return null;
  try { const j = JSON.parse(ctx.text); return j && j.standupbot_export === 1 && Array.isArray(j.entries) ? j : null; } catch { return null; }
};
export const detect = (ctx) => (parse(ctx) ? 0.97 : 0);
export function normalize(ctx) {
  const j = parse(ctx);
  const lines = [`# Standup export: team ${j.team ?? '?'}`, ''];
  for (const e of j.entries) {
    const t = new Date(Number(e.ts) * 1000).toISOString().slice(0, 16).replace('T', ' ');
    lines.push(`[${t} ${j.users?.[e.user] ?? e.user}] yesterday: ${e.yesterday ?? ''} | today: ${e.today ?? ''} | blockers: ${e.blockers ?? ''}`);
  }
  return { text: lines.join('\n'), format: 'standup' };
}
