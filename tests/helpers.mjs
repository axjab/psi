// Shared test helpers: isolated PSI_HOME per test, CLI runner, small changeset builders.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..');
export const PSI = join(ROOT, 'bin', 'psi.mjs');
export const HARBOR = join(ROOT, 'tests', 'fixtures', 'harbor');

export function tmpHome() { return mkdtempSync(join(tmpdir(), 'psi-test-')); }

export function cli(home, args, { input, env = {}, project = 't', cwd } = {}) {
  const r = spawnSync(process.execPath, [PSI, ...args], {
    input, cwd, encoding: 'utf8', env: { ...process.env, PSI_HOME: home, PSI_PROJECT: project, PSI_HEADLESS: '', PSI_CRASH_AT: '', ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}

export function cliAsync(home, args, { input, env = {}, project = 't' } = {}) {
  return new Promise((res) => {
    const c = spawn(process.execPath, [PSI, ...args], { env: { ...process.env, PSI_HOME: home, PSI_PROJECT: project, PSI_HEADLESS: '', ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (b) => { out += b; }); c.stderr.on('data', (b) => { err += b; });
    if (input) c.stdin.end(input); else c.stdin.end();
    c.on('close', (code) => res({ code, out, err }));
  });
}

/** A project with one text input added (ITEM-0001). Returns { home, run }. */
export function project(name = 't', text = 'The API gateway runs on port 8443. We decided to adopt OpenTelemetry. Ana thinks the cache is too small.') {
  const home = tmpHome();
  const run = (args, o = {}) => cli(home, args, { project: name, ...o });
  if (run(['init', name]).code !== 0) throw new Error('init failed');
  if (text !== null) {
    const f = join(home, 'note.md'); writeFileSync(f, text);
    const r = run(['add', f, '--no-process']);
    if (r.code !== 0) throw new Error(r.err);
  }
  return { home, run, dir: join(home, 'projects', name) };
}

export const ev = (quote, loc) => [{ quote, ...(loc ? { loc } : {}) }];
export const cs = (ops, extra = {}) => JSON.stringify({ relevance: 'relevant', summary: 'test input summary text', ops, ...extra });
export const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));
export const index = (dir) => readJson(join(dir, 'index.json')).records;
