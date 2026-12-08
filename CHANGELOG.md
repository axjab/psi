# Changelog

## 3.0.0 — 2026-12-08 (first release of Psi, working name)

Psi replaces `x-ops-replication` 2.0.0, which is still available unchanged as a separate archive. The product's purpose changed from building and auditing X-Ops repositories to project intelligence: raw project material in, structured traceable knowledge out, and questions answered from that knowledge. See docs/SPEC.md.

- **Engine (`psi`, Node.js ≥ 20, zero dependencies):**
  - storage: crash-safe journaled commits with recovery, locking, record format, IDs, index, log;
  - intake: adapters for VTT/SRT, ChatGPT and Claude exports, e-mail, HTML, JSON, code and config, text, and agent-read for binaries; secret masking; exact and near-duplicate detection;
  - changesets: validation and automatic/pending/rejected classification; decisions and requirements stay proposed until the owner confirms them;
  - owner commands: refused in unattended runs, recorded with the owner's words;
  - retrieval: overview, trace, impact, conflicts, changes, views; saved answers that go stale when their records change;
  - data management: trash, backup and restore, schema migration;
  - tools: hash-pinned project tools, deterministic processors, `improve` analysis, 60/30/10 `stats`, promotion to the engine;
  - automation: unattended runner (`process`, with batch size and cost cap), drop-folder `watch`, token-protected `serve`, integrations configured by environment-variable name.
- **Skill** `psi` (76 lines) with references for processing, answering and improving.
- **Tests:** 56 deterministic tests, including the Harbor end-to-end scenario. An agent eval (`npm run eval`) checks processing quality, retrieval quality and efficiency with real Claude runs.
