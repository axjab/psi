// config.mjs — environment, data root, project resolution, configuration, credentials.
// Every path is derived from PSI_HOME. Nothing is hard-coded to a user location.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NAME = 'psi';
export const ENV = { HOME: 'PSI_HOME', PROJECT: 'PSI_PROJECT', HEADLESS: 'PSI_HEADLESS' };
export const PROJECT_FILE = '.psi-project';
export const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINE_VERSION = JSON.parse(readFileSync(join(ENGINE_ROOT, 'package.json'), 'utf8')).version;
export const SCHEMA = 1; // project-store schema understood by this engine

export class PsiError extends Error {
  constructor(message, code = 1, hint) { super(message); this.code = code; this.hint = hint; }
}

export function home() {
  const h = process.env[ENV.HOME];
  if (!h) {
    throw new PsiError(`${ENV.HOME} is not set.`, 2,
      `Psi keeps every project's knowledge under one data root that you choose, for example:\n  export ${ENV.HOME}="$HOME/psi-data"\nAdd that line to your shell profile, then run: psi init <project>`);
  }
  return resolve(h);
}

export const isHeadless = () => ['1', 'true', 'yes'].includes(String(process.env[ENV.HEADLESS] ?? '').toLowerCase());

const DEFAULT_CONFIG = {
  agent: { command: ['claude', '-p'], model: 'sonnet', max_turns: 60 },
  processing: { batch: 1, chunk_chars: 12000, lease_minutes: 30 },
  integrations: {},
};

export function config() {
  const f = join(home(), 'config.json');
  let user = {};
  if (existsSync(f)) {
    try { user = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new PsiError(`config.json is not valid JSON: ${e.message}`, 2); }
  }
  return {
    ...DEFAULT_CONFIG, ...user,
    agent: { ...DEFAULT_CONFIG.agent, ...(user.agent ?? {}) },
    processing: { ...DEFAULT_CONFIG.processing, ...(user.processing ?? {}) },
    integrations: { ...(user.integrations ?? {}) },
  };
}

/** Read a credential named in config (an environment variable NAME). Values are never stored by Psi. */
export function credential(envName) {
  const v = process.env[envName];
  if (!v) throw new PsiError(`credential ${envName} is not set in the environment`, 2, `export ${envName}=... (Psi stores only the variable name, never the value)`);
  return v;
}

export const validProjectName = (n) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(n ?? '');

export function projectPaths(name) {
  const h = home();
  return {
    name, home: h,
    dir: join(h, 'projects', name),
    trash: join(h, 'trash', name),
    backups: join(h, 'backups', name),
  };
}

export function listProjects() {
  const d = join(home(), 'projects');
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((n) => existsSync(join(d, n, 'store.json'))).sort();
}

function projectFileFrom(start) {
  for (let d = resolve(start); ; d = dirname(d)) {
    const f = join(d, PROJECT_FILE);
    if (existsSync(f)) return readFileSync(f, 'utf8').trim().split('\n')[0].trim();
    if (dirname(d) === d) return null;
  }
}

/** Resolve exactly one project: --project, then PSI_PROJECT, then a .psi-project file in cwd or an ancestor. */
export function resolveProject(explicit, { mustExist = true } = {}) {
  const name = explicit || process.env[ENV.PROJECT] || projectFileFrom(process.cwd());
  if (!name) {
    const known = listProjects();
    throw new PsiError('no project selected', 2,
      `Choose one with --project <name>, ${ENV.PROJECT}=<name>, or a ${PROJECT_FILE} file. Known projects: ${known.join(', ') || '(none yet: psi init <name>)'}`);
  }
  if (!validProjectName(name)) throw new PsiError(`invalid project name "${name}" (lowercase letters, digits, - and _)`, 2);
  const p = projectPaths(name);
  if (mustExist && !existsSync(join(p.dir, 'store.json'))) {
    throw new PsiError(`project "${name}" does not exist under ${p.home}`, 2, `psi init ${name}`);
  }
  return p;
}
