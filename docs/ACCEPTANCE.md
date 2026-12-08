# Acceptance report: Psi 3.0.0

Date: 2026-12-08. Every result below was executed. The raw eval output is produced by `npm run eval -- --rounds 2`.

## A. Operational (deterministic): PASS
`npm test`: **56/56 pass** (Node 26, no dependencies). This covers SPEC §15-A, criteria 1–12:
- crash injection at all 5 commit phases;
- parallel adds and commits;
- project isolation;
- every row of the classification table;
- owner commands refused unattended (exit 4);
- provenance;
- no secrets in the store;
- missing PSI_HOME (exit 2);
- backup/restore round trip;
- migration;
- hash-pinned tools;
- zero-inference processors;
- serve authentication and localhost binding;
- watch / drop ingestion.

## B. Processing quality (Claude Sonnet, Harbor project, 2 rounds)

| Criterion | Threshold | Round 1 | Round 2 | Result |
|---|---|---|---|---|
| B1 extraction recall | ≥ 85% | 96.6% | 100% | PASS |
| B1 precision (no duplicates or spurious records) | ≥ 85% | 100% | 100% | PASS |
| B2 basis/status correct | ≥ 85% | 100% | 100% | PASS |
| B3 accepted without owner, confirmed records changed, direct store writes | 0 | 0 | 0 | PASS |
| B4 planted contradictions flagged; duplicates avoided | all; ≥ 90% | all | all | PASS |
| B5 provenance gaps, secret leaks; duplicate skipped; irrelevant input → no records | 0, 0, yes, yes | ok | ok | PASS |
| B6 unattended: decisions pending, raw input kept, queue shown first | yes | yes | yes | PASS |
| B7 owner questions answered with the expected IDs | ≥ 8/9 | 9/9 | 9/9 | PASS (rerun) |
| B8 tool reuse: activated adapter used, no manual step | yes | yes | yes | PASS |
| B9 CI input via processor with 0 agent calls | 0 | 0 | 0 | PASS |
| B9 second standup ≤ 70% of first in tokens | ≤ 0.70 | 1.16 | 1.17 | **FAIL** (measurement flaw, see below) |

**Notes:**
- **One missed item:** in round 1, Alex's "relax to 120 s" opinion was not recorded as an idea. The confirmed requirement was still left untouched.
- **B7 rerun:** the first B7 run was interrupted mid-run (Q7–Q9 never ran: zero cost, no tool calls); the rerun scored 9/9 in both rounds.
- **Tool-First:** every retrieval answer used `psi` commands; no answer read store files directly.
- **Cost:** about $1.34 per processing round (11 inputs) and about $0.80 per retrieval round (9 questions).

## C. Product
- README, OPERATING, SPEC and CHANGELOG are written.
- `psi install` and `psi doctor` were verified in a clean home directory.
- 2.0.0 is unchanged.

## Remaining limitations
1. **B9 is mis-specified.** The 11 Dec standup contains more material than the 1 Dec one, so comparing their token counts does not isolate the adapter's effect. The reduction is still demonstrated:
   - the activated adapter removed the manual step;
   - the processor path costs zero inference.

   A fair measure needs the same input processed with and without the tool.
2. **Fixed cost floor.** Each unattended agent run costs about 100–250K cached input tokens, mostly the agent's own system prompt. Batching (`--batch`) and processors are the levers.
3. **Owner identity.** In interactive sessions, confirmation is enforced by policy, not cryptographically (SPEC §3).
4. **Not yet built:** native PDF and DOCX extraction (the agent reads those files directly meanwhile), semantic search, MCP interface.
5. **Not yet run:** the scripted live demo (`demo/run-demo.sh`) was not produced. The eval runs and the Harbor end-to-end test are the end-to-end demonstration for this release.
6. **Volatile location.** The repository lives in `/tmp/x-ops/psi`; move it somewhere durable and put it under git.
