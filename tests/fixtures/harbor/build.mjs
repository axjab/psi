// Build the Harbor project in a PSI_HOME through the CLI (the engine builds its own fixture).
//   node tests/fixtures/harbor/build.mjs <PSI_HOME> [--tools]
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HARBOR = dirname(fileURLToPath(import.meta.url));
export const PSI = resolve(HARBOR, '../../../bin/psi.mjs');
export const CONFIRMED = ['FCT-0001', 'FCT-0005', 'REQ-0001', 'REQ-0002', 'REQ-0003', 'DEC-0001', 'DEC-0002'];

export function psi(home, args, { input, env = {}, project = 'harbor' } = {}) {
  const r = spawnSync(process.execPath, [PSI, ...args], { input, encoding: 'utf8', env: { ...process.env, PSI_HOME: home, PSI_PROJECT: project, PSI_HEADLESS: '', ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const must = (r, what) => { if (r.code !== 0) throw new Error(`${what} failed (${r.code}): ${r.err || r.out}`); return r; };

export function buildHarbor(home, { tools = false } = {}) {
  must(psi(home, ['init', 'harbor']), 'init');
  const dir = join(home, 'projects', 'harbor');
  copyFileSync(join(HARBOR, 'PROJECT.md'), join(dir, 'PROJECT.md'));
  must(psi(home, ['verify', '--rebuild']), 'verify');
  must(psi(home, ['add', join(HARBOR, 'seed', 'brief.md'), '--no-process', '--origin', 'project brief v3 (owner)']), 'add brief');
  must(psi(home, ['submit', 'ITEM-0001'], { input: readFileSync(join(HARBOR, 'seed', 'changeset.json'), 'utf8') }), 'submit seed');
  must(psi(home, ['commit', 'ITEM-0001']), 'commit seed');
  must(psi(home, ['confirm', ...CONFIRMED, '--owner', 'seed: confirmed in the project brief']), 'confirm');
  must(psi(home, ['review', '--mark']), 'review');
  if (tools) for (const t of ['standup-export', 'ci-status']) installTool(home, t);
  return dir;
}

export function installTool(home, name, { activate = true } = {}) {
  const dir = join(home, 'projects', 'harbor', 'tools');
  for (const f of [`${name}.mjs`, `${name}.test.mjs`]) copyFileSync(join(HARBOR, 'tools', f), join(dir, f));
  if (activate) must(psi(home, ['tools', 'activate', name, '--owner', `activate ${name}`]), `activate ${name}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = process.argv[2];
  if (!home) { console.error('usage: node build.mjs <PSI_HOME> [--tools]'); process.exit(2); }
  console.log(buildHarbor(resolve(home), { tools: process.argv.includes('--tools') }));
}

/** Replay the ideal agent's changesets for every input (state before the owner resolves the queue). */
export function applyScripted(home) {
  const order = [['01-sprint-review.vtt', '01-sprint-review'], ['02-design-chat.json', '02-design-chat'], ['03-team-chat.txt', '03-team-chat'],
    ['04-stakeholder-email.eml', '04-stakeholder-email'], ['05-issue-812.json', '05-issue-812'], ['06-deploy.env', '06-deploy'],
    ['07-research.html', '07-research'], ['08-newsletter.md', '08-newsletter'], ['09-sprint-review-copy.vtt', null],
    ['10-standup-2026-12-01.json', '10-standup'], ['tool:standup-export'], ['11-standup-2026-12-08.json', '11-standup'], ['tool:ci-status'], ['12-ci-status.json', null]];
  for (const [file, script] of order) {
    if (file.startsWith('tool:')) { installTool(home, file.slice(5)); continue; }
    const added = JSON.parse(must(psi(home, ['add', join(HARBOR, 'inputs', file), '--json']), `add ${file}`).out)[0];
    if (!script || !added.item) continue;
    must(psi(home, ['submit', added.item], { input: readFileSync(join(HARBOR, 'scripted', `${script}.json`), 'utf8') }), `submit ${file}`);
    must(psi(home, ['commit', added.item]), `commit ${file}`);
  }
}
