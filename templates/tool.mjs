// <name> — <one line: what this tool does deterministically>.
// Project tool for Psi. Copy to $PSI_HOME/projects/<project>/tools/<name>.mjs, write <name>.test.mjs next to it,
// run `psi tools test <name>`, then ask the owner to activate it (`psi tools activate <name> --owner "..."`).
// An active tool runs only while its file is byte-identical to the approved version.
// Use only the Node.js standard library. Never read or write the store directly: return data, the engine applies it.

export const meta = {
  name: '<name>',                 // = file name without .mjs
  version: '1',                   // bump on every behaviour change (re-approval required anyway)
  type: 'adapter',                // adapter: raw input → text | processor: input → changeset (zero inference)
  generic: false,                 // true when useful beyond this project (promotion candidate)
  description: '<what it does>',
  input: '<what it accepts>',
  output: '<what it returns>',
  limitations: '<what it does not handle>',
  handles_signature: '<manual-step signature this tool replaces, if any>',
};

// ctx = { filename, ext, bytes (Buffer), text (string | null for binary), size } (+ normalized, for processors)
export function detect(ctx) {
  return 0; // 0..1: how sure you are that this input is yours. Be strict: other inputs must score 0.
}

// adapters: return { text, format }. Keep location markers (e.g. [L12], [00:14:32 Ana], [msg 3 user]) for evidence.
export function normalize(ctx) {
  return { text: ctx.text, format: '<format>' };
}

// processors: return a changeset (psi schema). api = { meta, index, byKey(key), find(pred) } (read-only).
// export function run(ctx, api) {
//   return { relevance: 'relevant', summary: '...', ops: [...], manual_steps: [] };
// }
