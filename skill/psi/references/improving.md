# Improving Psi: tools, rules, promotion

Psi should need less inference over time, the way an experienced engineer automates what they keep doing by hand. Improvements are proposed by you and approved by the owner. Nothing changes silently.

## Where proposals come from

`psi improve` analyses the log and the store:

- **new-tool:** the same manual step (`manual_steps` signature) recorded 2+ times.
- **tool-not-used:** a manual step recorded after a tool covering it was activated (the tool's `detect` is too strict).
- **processor:** a structured format processed by the agent 3+ times. If its records are predictable, a processor removes inference completely.
- **rule:** recurring `needs_rule` questions.
- **rediscovery** and **duplicates:** collisions or similar records that `related`/`find` should have caught. Usually the fix is aliases in PROJECT.md (`profile_update`), sometimes a merge.
- **failure:** failed items or processors.
- **retire-tool** and **retire-rule:** tools or rules unused for a long time.
- **promote:** generic project tools proven in use.
- **cost:** inference cost per input of a format that is not falling.

Present the useful ones at a natural pause, each with rationale and expected effect.

## Creating or extending a tool

1. **Prefer extending** a tool that is close (`psi tools`), with a version bump, over creating a new one. Never recreate a capability that exists.
2. **Start from the template:** copy `templates/tool.mjs` and `templates/tool.test.mjs` from the engine into `$PSI_HOME/projects/<p>/tools/`.
   - This is the one place where you write files under `$PSI_HOME`, and only into `tools/`.
   - Use Node.js built-ins only. A tool returns data and never writes the store.
   - `adapter`: `detect(ctx)` and `normalize(ctx) → { text, format }`. Keep location markers.
   - `processor`: `detect(ctx, meta)` and `run(ctx, api) → changeset`. `api.byKey(key)` and `api.find(pred)` are read-only. Every op needs evidence quotes present in the normalised text.
   - `meta`: name, version, type, description, input, output, limitations, `handles_signature` (the manual step it replaces), `generic`.
3. **Write meaningful tests:**
   - typical inputs;
   - inputs that must **not** match;
   - malformed input;
   - the real cases that triggered the proposal, rewritten as synthetic fixtures (no raw input is kept).
4. **Run the tests:** `psi tools test <name>`. Iterate until they pass.
5. **Ask the owner to activate it:** `psi tools activate <name> --owner "<their words>"`. Activation runs the tests again and pins the file's hash. Any later edit deactivates the tool until it is re-approved.
6. **Confirm it is used:** the next matching input shows the tool as its adapter (`psi add` output) or commits via `processor:<name>`, and the manual step disappears from `psi improve`.

Do not build tools for subjective or one-off judgement.

## Rules

A rule is policy guidance for judgement ("record vendor prices as facts with key `cost.<vendor>`"). A tool is a deterministic operation. Propose rules with a `propose_rule` op (title, applies, rule, rationale) or, in conversation, draft one for `psi rule add --owner …`. Rules take effect only after approval and are cited in `rules_applied` when used.

## Promotion to the shared engine

A project tool marked `generic: true` that is active, tested and used repeatedly is a promotion candidate. Explain the rationale to the owner; promotion (`psi promote <name> --owner …`) copies it into the engine for every project. Never promote automatically.
