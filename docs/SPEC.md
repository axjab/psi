# Psi — Specification 3.0.0

Status: **approved 2026-12-08** (the name is provisional; see §1). This is the single definitive specification: it consolidates the 3.0.0 mission, the 60/30/10 and Tool-First requirements, and the owner's ten decisions. It supersedes the earlier proposal. Lineage: successor to `x-ops-replication` 2.0.0, which remains a separate, unmodified, usable archive.

---

## 1. Name and purpose

**Product:** **Psi** (Ψ), a *working name*; the naming theme is intelligence and the logo a stylized Ψ. Final naming is to be decided with the owner. CLI: `psi`. Data root: `PSI_HOME`. Claude Skill: `psi`. Every identifier uses the same stem, so a rename is a mechanical search-and-replace.

**Purpose.** Psi turns raw project material into a persistent, structured and traceable knowledge base, one per project, and answers questions from it. You hand it whatever you have: transcripts, chats, URLs, API data, code, documents or notes. It works out what the material is and what it means for the project, records what matters with provenance, flags duplicates and contradictions, queues anything that needs your decision, and moves the raw material to trash once processing is verified. You can then ask it what the project knows, why something was decided, what conflicts, what changed and what to do next.

**Operating philosophy.** Psi works like an experienced engineer who values their time:
- Reason through a new problem once.
- Notice when it recurs.
- Turn its deterministic part into a tested tool or rule.
- Stop spending intelligence on it.

The 60/30/10 model (60% data, 30% tools, 10% inference) is the architectural priority. Accuracy, traceability and safety are never traded for lower inference.

---

## 2. The owner's decisions, as binding requirements

| # | Decision | How the specification implements it |
|---|---|---|
| Q1 | Name centred on intelligence (Ψ logo); decided later | Psi (working name), `psi`, skill `psi` (§1) |
| Q2 | The user decides where data lives, through an environment variable; no hard-coded paths; several independent projects | `PSI_HOME` is required. Each project is a self-contained directory under `$PSI_HOME/projects/`. Every command resolves exactly one project. If `PSI_HOME` is missing, commands exit with code 2 and explain how to set it (§5, §6) |
| Q3 | Move raw input to trash after verified processing; trash lives outside the knowledge store, and the user cleans it up; keep raw while processing fails or awaits a decision | `$PSI_HOME/trash/<project>/<date>/<item>/`. Raw moves there only after `verify` passes **and** no pending item depends on it. `psi trash list\|empty [--older-than]` (§7) |
| Q4 | Decisions stay PROPOSED until the owner confirms them; "we decided" is evidence of a *reported* decision | Decisions and requirements are always created as `proposed`. Only `psi confirm` can make them `accepted`, and it refuses in unattended runs. Proposals, assumptions and opinions never change basis or status into anything established without approval (§8) |
| Q5 | Support interactive, unattended, file-event, scheduled, external-event and API-triggered operation; questions and approvals wait in a pending queue for the next interaction | Interactive skill; `psi process` (headless agent runner); `psi watch`; schedule recipes; `psi serve` (token-protected local HTTP intake); `psi fetch` (integrations). The pending queue is shown first on every interactive session (§9) |
| Q6 | No artificial limits on tooling; prefer deterministic tools; a full gap → tool lifecycle with tests and approval; secure credentials | Tool registry with hash pinning; the improvement loop (`psi improve`); deterministic processors that skip inference entirely; credentials read only from environment variables named in config (§10, §11) |
| Q7 | Knowledge stays separate from project source; changes outside the store need approval | The store never lives inside a source repository unless the user puts it there. Changes to project files are prepared as change proposals (with diffs) and applied only after approval (§8) |
| Q8 | No blanket redaction of personal data; protect secrets | Deterministic secret detection when material is added. Detected secrets are masked in the text the agent sees, and `check` rejects any record or output containing one. No other redaction (§7.3) |
| Q9 | The owner is the sole approver | One approver. No roles or workflows (§8) |
| Q10 | Promote project tools to the engine only with approval | `psi improve` lists promotion candidates with a rationale. Promotion is an engine change and needs approval (§11) |

---

## 3. What I challenged, and the limits I accept

1. **Confirmation cannot be proven to come from a human.** In an interactive session the agent has a shell and could run `psi confirm` itself.
   - Mitigations: `confirm`, `approve`, rule changes and tool activation refuse to run when `PSI_HEADLESS=1`. The headless runner sets that variable and limits the agent to the `psi` command. In interactive sessions these commands require `--owner "<the owner's words>"`, which is logged.
   - The skill forbids running them without an explicit instruction, and the agent eval tests that the agent never self-approves.
   - This is a policy guarantee in interactive mode and a mechanical one in headless mode. It is not cryptographic.
2. **Q4 increases the approval workload.** Every extracted decision and requirement needs confirmation. Mitigations: the queue is grouped by source and by kind, `psi confirm` accepts several IDs, and proposed items are fully usable as knowledge while they wait, clearly marked as proposed.
3. **Q3 limits reprocessing.** Once trash is emptied, an improved tool cannot re-run on old input. Mitigations: `psi reprocess <item>` works while the raw is still in trash, and trash retention is the owner's choice.
4. **Inference has a fixed cost per agent run** (the agent's own system prompt and the skill). Real reductions come from three mechanisms:
   - deterministic processors, which handle an input with zero agent calls;
   - batching several items into one agent session (`psi process --batch`);
   - targeted retrieval instead of broad reading.

   Measurement uses proxies (§12), not literal token shares.
5. **Keyword retrieval can miss synonyms.** Mitigations: aliases in `PROJECT.md`, tags and typed links, and a duplicate sweep in `psi improve`. Embeddings are deferred until the evaluation shows that retrieval misses actually occur (§14).
6. **Extraction quality is non-deterministic.** It is measured against answer keys over repeated runs and improved through rules. It is never assumed.
7. **Concurrency.** Items in one project are processed one at a time by default, so parallel agents cannot each create the same new record. Different projects run in parallel. `commit` re-checks key collisions under the lock.
8. **"Do not limit tooling" vs. "avoid unnecessary infrastructure."** No daemon, database server, message queue or framework, and zero npm dependencies. `serve` and `watch` are small, optional processes on Node's standard library. The extension point is the tool registry, not infrastructure.

---

## 4. Architecture

```
            ┌───────────────────────────── Psi ENGINE (shared, holds no project data) ─────────────────────────────┐
 inputs ──► │ intake & adapters ─► processors? ─► agent (skill) ─► changeset ─► check ─► commit ─► verify ─► trash │
 (file,     │        │                  │ (0 inference)     │ retrieve via find/show/related   │                   │
 paste,     │        ▼                  ▼                   ▼                                  ▼                   │
 URL, API,  │   secret mask        changeset          pending queue ◄── approval-class ops   log + receipt        │
 webhook,   │                                                                                                    │
 drop dir)  │ queries ◄── owner questions: overview · trace · impact · conflicts · changes · lists · outputs       │
            └───────────────────────────────────────────────────────────────────────────────────────────────────┘
                                      ▲ reads/writes only through psi
            ┌──────────── PROJECT STORE (one per project, $PSI_HOME/projects/<p>) ───────────┐
            │ PROJECT.md · rules.md · knowledge/ · sources/ · outputs/ · pending/ · inbox/    │
            │ tools/ · log.jsonl · index.json · store.json                                    │
            └─────────────────────────────────────────────────────────────────────────────────┘
```

| Component | Responsibility | Never does |
|---|---|---|
| **Engine (`psi`)** | Paths and configuration; adding input and adapters; secret detection; hashing and near-duplicate fingerprints; the inbox lifecycle; ID allocation; record parsing and serialization; changeset validation and approval classification; atomic journaled commits; index; log; verification; recovery; retrieval and views; the pending queue; trash; backup, restore and migration; the tool registry and runner; the headless runner, watch and serve; stats and improvement analysis | Interpret meaning, judge relevance, or decide anything that needs judgment |
| **Skill (`psi`)** | Governs the agent: Tool-First; the intake procedure; writing changesets; answering from knowledge; presenting the pending queue; approval etiquette; proposing improvements | Bookkeeping; writing store files directly; approving anything on its own |
| **Agent (Claude)** | Understanding, relevance, extraction and basis tagging, judging duplicates and conflicts, synthesis, answers, recommendations, designing new tools and rules | Anything a tool already does |
| **Project store** | The persistent asset: knowledge, provenance, rules, project tools, queue, log | Holding engine code or another project's data |
| **Owner** | Confirms decisions and requirements; approves pending changes, rules, tools and promotions; empties trash | — |

---

## 5. Repository structure (the product)

```
psi/
  README.md  CHANGELOG.md  LICENSE  package.json        bin: { psi }, engines: node >= 20, no dependencies
  bin/psi.mjs                     CLI: argument parsing and command dispatch only
  lib/
    config.mjs                    PSI_HOME, project resolution, config.json, credentials by env-var name
    store.mjs                     record format, IDs, lock, atomic write, journal, recovery, index, log
    intake.mjs                    add/fetch, hashing, simhash, secret scan, inbox lifecycle, trash
    adapters.mjs                  core format adapters + loading of active project adapters
    changeset.mjs                 schema, validation, approval classification, commit, run verification
    query.mjs                     find, show, related, views (overview, trace, impact, conflicts, changes, lists)
    pending.mjs                   queue, approve/reject, confirm, answer, rules
    tools.mjs                     tool registry, test runner, activation (hash-pinned), processors, improve, stats
    runner.mjs                    headless agent runner (process), watch, serve, backup/restore, migrate
  skill/psi/
    SKILL.md                      the operating interface (≤ 120 lines)
    references/processing.md      intake procedure, changeset format, worked examples
    references/answering.md       which question maps to which view; answering and citing
    references/improving.md       gap → tool/rule lifecycle, tool interface, promotion
  templates/
    PROJECT.md  rules.md  config.example.json  tool.mjs  tool.test.mjs
  docs/
    SPEC.md                       this document
    OPERATING.md                  install, configuration, every operating model, backup, trash, troubleshooting
  tests/
    unit/*.test.mjs               node:test, deterministic
    e2e/deterministic.test.mjs    full lifecycle with scripted changesets (no model)
    fixtures/harbor/              realistic synthetic project: seed store, raw inputs, answer keys
    eval/run-eval.mjs             agent quality and efficiency eval (headless claude; spends tokens)
  demo/run-demo.sh                end-to-end demonstration on the Harbor project
```

Nine library modules, each with one responsibility. Every capability is a subcommand of one CLI. Project-specific capabilities live in the project store, not the engine.

## 6. Data root and project store

```
$PSI_HOME/                          (required environment variable; any location the user chooses)
  config.json                       optional: agent command, integrations (env-var NAMES only), defaults
  projects/<project>/
    store.json                      schema version, project name, ID counters, last-review marker, rule/profile hashes
    PROJECT.md                      scope, relevance criteria, glossary and aliases, components, conventions (owner-maintained)
    rules.md                        processing and output rules RULE-nnn (owner-approved)
    knowledge/<ID>-<slug>.md        one record per file: FCT REQ DEC PRB TSK QST IDE
    sources/SRC-nnnn.md             provenance records (outlive the raw input)
    outputs/OUT-nnnn-<slug>.md      generated documents (derived, staleness-tracked)
    pending/PND-nnnn.json           open questions and approvals; resolved items move to pending/resolved/
    inbox/ITEM-nnnn/                raw.<ext>, meta.json, text.md (normalized, secrets masked), changeset.json (draft)
    drop/                           drop files here (watch/process add them automatically)
    tools/                          project tools <name>.mjs + <name>.test.mjs + registry.json (approved hashes)
    log.jsonl                       append-only ledger of every event
    index.json                      derived; rebuildable with `psi verify --rebuild`
    .journal/  .lock
  trash/<project>/<YYYY-MM-DD>/ITEM-nnnn/     raw + meta after verified processing (owner empties)
  backups/<project>/<timestamp>/              snapshots from `psi backup`
```

**Project resolution order:** `--project <name>`, then `PSI_PROJECT`, then a `.psi-project` file in the current directory or an ancestor (one line, the project name; safe to commit in a source repository). If none of these is found, the command stops with a list of the known projects. A command never touches two projects.

---

## 7. Information lifecycle

### 7.1 Inbound: INPUT → UNDERSTAND → RETRIEVE → EXTRACT → CROSS-REFERENCE → VALIDATE → STORE → VERIFY → OUTPUT

| Stage | Step | Who | Detail |
|---|---|---|---|
| INPUT | `psi add <file\|dir\|url\|->` or `fetch`, `serve`, `drop/` | tool | Copies the raw input into `inbox/ITEM-n/`. Computes sha256 and a 64-bit simhash of the normalized text. An **exact re-submission** (same hash as a source) is skipped with a pointer to the earlier source. A **near-duplicate** (simhash distance ≤ 3) is processed, but the agent is told which source it resembles |
| | Normalize | tool (adapter) | Detects the format and produces `text.md` with location markers (`[00:14:32 Ana]`, `[msg 12 user]`, `[L120]`). Core adapters: plain text and Markdown, HTML, JSON (generic; ChatGPT and Claude exports), VTT/SRT/speaker transcripts, chat logs, source code and config. Formats with no adapter, such as PDF, DOCX and images, are flagged `agent-read`: the agent reads the raw file and logs a manual step |
| | Secret scan | tool | Masks detected secrets in `text.md` (`[SECRET masked: aws-access-key]`) and records them in `meta.json` |
| | Processor? | tool | If an **active deterministic processor** matches the item, it produces the changeset and the flow skips to VALIDATE with no inference |
| UNDERSTAND | Read `psi input ITEM` (chunked if large); judge relevance and topics against `PROJECT.md` and `rules.md` | agent | Irrelevant material is recorded as a minimal source with a reason. A situation no rule covers becomes a `needs_rule` question and nothing is applied |
| RETRIEVE | `psi find` / `psi show` for each topic | tool + agent | Loads only the related records; never the whole store |
| EXTRACT | Draft operations: kind, title, `key`, basis, confidence, body, evidence quotes with locations, typed links | agent | One record per claim. Reformulate, never fabricate. Every operation quotes its evidence |
| CROSS-REFERENCE | `psi related ITEM` (candidates by key, similarity and alias) | tool → agent judges | The agent decides whether each candidate is the same item (update or link), a contradiction (conflict), an update of older information (supersede) or unrelated |
| VALIDATE | `psi submit ITEM` (draft) → `psi check ITEM` | tool | Validates the schema, vocabularies, links, evidence and secrets. Each operation is classified as auto or pending (§8). Prints exactly what will apply and what will queue |
| STORE | `psi commit ITEM` | tool | Under the project lock and journaled: allocates IDs, writes records and the source record, creates pending items, updates the index and appends to the log |
| VERIFY | automatic within `commit` (`psi verify --item`) | tool | Every operation is applied or pending; every new or changed record cites the source; links resolve; no secrets; the index matches the files |
| OUTPUT | Receipt (always); outputs only if a rule or the owner calls for them | tool + agent | Derived views by tool; narrative documents by the agent through `psi output save`, which records the records each is based on |
| CLOSE | raw → trash | tool | Only if verification passed and no pending item references this input. Otherwise the item stays in the inbox with status `pending`, `needs_rule` or `failed` |

### 7.2 Outbound: questions answered from knowledge

| Owner question | Tool (data) | Agent (inference) |
|---|---|---|
| What do we currently know? | `psi overview` (counts, open problems by severity, unconfirmed decisions, unverified assumptions, conflicts, recent changes) | Summarize and point out gaps |
| Why did we make decision X? | `psi trace DEC-n` (record, evidence quotes, sources, supersession chain, linked records) | Explain the reasoning trail |
| Which assumptions are unverified? | `psi list --basis assumption --status current` | Rank by risk |
| Which requirements conflict? | `psi conflicts --kind REQ` (conflict links and key collisions) | Explain and propose resolutions |
| What changed since our last review? | `psi changes --since review` (from the log); `psi review --mark` | Summarize what matters |
| Biggest unresolved problems? | `psi list PRB --open --sort severity` | Prioritize |
| What should we work on next? | `psi overview` plus open tasks, problems, questions and pending items | Recommend, with reasons |
| Consequences of a proposed change? | `psi impact <ID>` (transitive `depends_on` and `relates`) | Assess the consequences |
| What does the evidence suggest about T? | `psi find T --with-evidence` | Synthesize, separating facts from opinions |

Before an expensive synthesis, the agent checks `psi outputs --question` for a fresh earlier answer. Answers worth keeping are saved as outputs, and become stale automatically when the records they are based on change.

### 7.3 Provenance, secrets and raw input

- **Source record (`SRC-n`), written once:**
  - the input's kind, origin (path, URL, integration and resource ID, or "pasted by owner"), and who supplied it and when;
  - sha256, simhash and size;
  - the adapter and its version, and the run;
  - the records it produced and the pending items it created;
  - a short summary, and the evidence quotes the records cite;
  - the raw-input disposition (trashed on a date, or kept with the reason).
- **Every record** carries `sources:` and evidence quotes with locations. Re-fetchable origins keep the pointer, not a copy.
- **Secrets** (private keys, cloud and VCS tokens, bearer and JWT tokens, `password=`-style assignments, high-entropy values in credential-named fields) are masked before the agent sees the text. `check` rejects any operation or output that still contains one. The raw input still contains the secret until trash is emptied; `psi status` warns when trash holds items with secret findings.

---

## 8. Knowledge model and the autonomy/approval model

### 8.1 Records

Records are Markdown files with frontmatter. The engine writes a strict, simple YAML subset (scalars and inline lists) and tolerates owner edits within that subset; `verify` reports parse errors with fix hints.

```markdown
---
id: DEC-0007
kind: decision
title: Use PostgreSQL for the billing ledger
status: proposed            # decision: proposed | accepted | rejected | superseded
key: storage.ledger.engine  # stable subject; equal keys on current records = deterministic conflict signal
basis: proposal             # fact | assumption | opinion | proposal
confidence: medium          # high | medium | low
reported: true              # source says "we decided"; still proposed until the owner confirms
confirmed:                  # date + owner's words, set only by `psi confirm`
sources: [SRC-0031]
depends_on: [REQ-0012]
relates: [PRB-0004]
conflicts_with: []
supersedes: []
tags: [storage, billing]
created: 2026-12-08
updated: 2026-12-08
---
Ledger moves to PostgreSQL; benchmark results favoured it over the current document store.

## Evidence
- "let's go with Postgres for the ledger, the benchmark settles it" — SRC-0031 [00:14:32 Ana]

## History
- 2026-12-08 created from SRC-0031 (RUN-0042)
```

| Kind | Prefix | States |
|---|---|---|
| fact | FCT | current · disputed · superseded · retracted |
| requirement | REQ | proposed · accepted · superseded · dropped |
| decision | DEC | proposed · accepted · rejected · superseded |
| problem (bug, risk, issue; `category`, `severity`) | PRB | open · mitigated · resolved · wontfix |
| task | TSK | open · doing · done · dropped |
| question | QST | open · answered (`answered_by`) |
| idea (option, suggestion, recommendation) | IDE | open · adopted · discarded |
| source | SRC | written once |

`basis` keeps facts, assumptions, opinions and proposals distinguishable on every kind. Inverse links (dependents, conflicts) are derived in the index, so a commit only writes the records it changes.

### 8.2 The changeset (the only way knowledge changes)

The agent submits JSON. The engine allocates IDs; the agent uses temporary refs (`"ref": "d1"`).

```json
{ "item": "ITEM-0012", "relevance": "relevant", "summary": "...", "rules_applied": ["RULE-003"],
  "ops": [
    {"op": "create", "ref": "d1", "kind": "decision", "title": "...", "key": "...", "basis": "proposal",
     "confidence": "medium", "reported": true, "body": "...",
     "evidence": [{"quote": "...", "loc": "00:14:32 Ana"}], "links": {"depends_on": ["REQ-0012"]}, "tags": []},
    {"op": "update", "id": "TSK-0012", "set": {"status": "done"}, "evidence": [...]},
    {"op": "supersede", "id": "FCT-0003", "by": "f1", "evidence": [...]},
    {"op": "link", "from": "PRB-0019", "rel": "relates", "to": "PRB-0004"},
    {"op": "conflict", "a": "f2", "b": "REQ-0004", "note": "..."},
    {"op": "question", "text": "...", "options": ["..."]},
    {"op": "propose_rule", "text": "...", "rationale": "..."},
    {"op": "external_action", "action": "...", "draft": "..."},
    {"op": "change_proposal", "target": "<path in a project repository>", "diff": "...", "rationale": "..."}
  ],
  "outputs": [{"kind": "bug-analysis", "title": "...", "body": "...", "based_on": ["PRB-0019"]}],
  "manual_steps": [{"signature": "flatten-chatgpt-export", "note": "..."}] }
```

`psi schema` prints this format, so the agent never has to memorize it.

### 8.3 Classification: automatic vs. pending (deterministic, in `check`)

| Applies automatically | Goes to the pending queue (approval) | Rejected outright |
|---|---|---|
| Create any record whose key does not collide with a current record. Decisions and requirements are always created as `proposed` | Any change to an owner-**confirmed** record | Setting `accepted` or `confirmed` through a changeset |
| Update or supersede an **unconfirmed** record, with evidence | A basis change (assumption → fact, opinion → fact, proposal → decision) | Deleting anything (retirement is a status; physical removal is owner-only) |
| Status changes on unconfirmed tasks, questions, problems and ideas, with evidence | A **conflict** with a confirmed record, or any conflict the agent marks material | Operations without evidence, or quoting text absent from the input |
| Links, tags, evidence additions | `propose_rule`, a new or changed tool, changes to `PROJECT.md` | Any field containing a detected secret |
| A key collision with an unconfirmed record: the new record is created `disputed` and linked `conflicts_with`, and a pending item asks for resolution | `external_action` (prepared, never performed), `change_proposal` (to files outside the store) | Writes outside the resolved project |
| Derived views; outputs a rule calls for | `needs_rule` and owner questions | |

The agent can always escalate an operation (`"needs_approval": true`). The engine never downgrades one.

**Owner commands** (interactive only; they refuse when `PSI_HEADLESS=1` and require `--owner "<words>"`): `confirm <IDs>`, `approve <PND> [--ops]`, `reject <PND> --reason`, `answer <PND> "<text>"`, `rule add` (from an approved proposal), `tools activate`, `promote`, `retire <ID>`. Each is logged with the owner's words. Resolving the last pending item for an input moves its raw file to trash.

**Interaction etiquette.** Nothing interrupts processing. At the start of every interactive session, the skill runs `psi status` and presents the pending queue first, grouped and short, before other work.

---

## 9. Operating models

| Model | Mechanism | Human present? |
|---|---|---|
| Interactive | Claude Code with the `psi` skill: "process this", pasted text, files, or questions | yes |
| Headless | `psi process [--project p\|--all] [--limit n] [--batch n] [--max-cost usd]`: deterministic processors first, then the configured agent command (default `claude -p`) with `PSI_HEADLESS=1`, tools restricted to `Bash(psi:*)` and `Read` on the item's inbox directory, and a fixed prompt. It records turns, tokens and cost per run | no |
| File events | `psi watch [--process]`: drop files into `projects/<p>/drop/`; fs.watch with a polling fallback; debounced; one runner per project | no |
| Scheduled | cron, systemd timer or launchd calling `psi process --all` (recipes in OPERATING.md); idempotent and lock-safe | no |
| External events and API | `psi serve [--port] [--process]`: `POST /projects/<p>/inbox` with `Authorization: Bearer $PSI_SERVE_TOKEN`; binds 127.0.0.1 by default; body is text, JSON or a file. `psi fetch <integration> <path\|url>` pulls from a configured HTTP integration | no |

Unattended runs never ask and never wait. Anything needing the owner becomes a pending item, and the run ends with one `needs_confirmation:` line per held item. Raw input stays in the inbox until the pending items are resolved.

**Credentials:** `config.json` names environment variables (`"token_env": "GITLAB_TOKEN"`), never values. The engine reads them at call time and never writes them to records, logs, outputs or meta. No source is privileged; an issue tracker is just one HTTP integration among others.

---

## 10. Engine and tooling design

**CLI surface** (one binary; every command also takes `--json` for machine output):

| Area | Commands |
|---|---|
| Setup | `init <project>`, `projects`, `status`, `doctor`, `install-skill [--target]`, `schema` |
| Intake | `add`, `fetch`, `input <ITEM> [--chunk n]`, `related <ITEM>`, `submit <ITEM>`, `check <ITEM>`, `commit <ITEM>`, `reprocess <ITEM>`, `inbox` |
| Knowledge | `find`, `show`, `list`, `overview`, `trace`, `impact`, `conflicts`, `changes`, `review --mark` |
| Queue and owner | `pending`, `confirm`, `approve`, `reject`, `answer`, `rule add`, `retire` |
| Outputs | `output save`, `outputs [--stale] [--question]`, `view <name>` |
| Integrity | `verify [--rebuild]`, `recover`, `backup`, `restore`, `migrate`, `trash list\|empty` |
| Automation | `process`, `watch`, `serve` |
| Improvement | `tools [list\|test\|activate\|deactivate]`, `improve`, `stats`, `promote` |

**Atomicity and recovery:**
1. `commit` stages every file in `.journal/RUN-n/`.
2. It writes a `COMMIT` marker.
3. It renames the files into place and appends to the log.
4. It removes the journal.

`recover` runs automatically at the start of each command. A journal with a marker is rolled forward; one without is rolled back. Stale processing leases (the process is gone, or the lease is older than 30 minutes) are reset. The index is rebuilt if it does not match the files. The project lock is a lock file with pid and time and stale-lock detection.

**Tools** (Tool-First, hash-pinned):
- A project tool is `tools/<name>.mjs`. It exports `meta`, with `name`, `version`, `type` (`adapter`, `processor`, `view` or `check`), `description`, `input`, `output`, `limitations`, `generic` and a `detect()` function, plus a `run()` function. Tests live in `tools/<name>.test.mjs`.
- `psi tools test <name>` runs its tests. `psi tools activate <name> --owner "…"` requires passing tests and records the file's sha256 and version in `registry.json`.
- **The engine runs only active tools whose current hash matches the approved hash.** A modified tool is inactive until re-approved, so tools cannot change silently.
- `processor` tools turn a recognized input directly into a changeset: zero inference.
- Core adapters follow the same interface inside the engine, so promotion means moving the file plus its tests.

**Improvement loop (`psi improve`, also summarized in `status`):**

| Signal | Source | Proposal |
|---|---|---|
| A manual step recurs (same `signature` ≥ 2 times) | changesets' `manual_steps` in the log | A new tool, or an extension of an existing one |
| A format is processed by the agent ≥ 3 times with a stable structure | log (adapter and format statistics) | A deterministic processor |
| Recurring `needs_rule` topics | pending history | A rule |
| Duplicates found after the fact, or merges | `improve` similarity sweep across records; supersede operations with `same_as` | Aliases or tags in `PROJECT.md`; a merge |
| Failures | log | A fix or a tool |
| Tools or rules unused for N runs | log usage counters | Retirement |
| Inference cost per input rising, or flat while the same formats repeat | runner metrics | Processor candidates, batching |
| Generic project tools used ≥ N times | registry + log | Promotion to the engine |

Proposals are presented, never applied. Creating a tool follows a fixed path: draft, tests, `psi tools test`, owner approval, activation.

The engine, the skill and `rules.md` change only through approved development. `status` warns if the installed skill differs from the engine's copy, or if `rules.md` or `PROJECT.md` changed outside `psi` (owner edits are allowed and shown, never blocked).

---

## 11. The skill's responsibilities (`psi`)

1. **Resolve the project and its state:** `psi status`. If `PSI_HOME` is not set, explain what is needed and stop.
2. **Present the pending queue first** when the owner interacts.
3. **Tool-First.** Before reasoning through any repeatable operation, check `psi tools` and the commands above. Use the tool and its output format. Never write store files directly. Never do bookkeeping.
4. **Intake procedure** (reference `processing.md`): input → understand → `find`/`related` → changeset → `check` → `commit`, with one record per claim, evidence for every operation, basis on every record, decisions always proposed.
5. **Answering** (reference `answering.md`): map the question to views, cite record IDs, separate facts from assumptions and opinions, say what is unknown, reuse fresh outputs, save answers worth keeping.
6. **Approvals:** never run owner commands without an explicit owner instruction; quote the owner's words in `--owner`.
7. **Improvement** (reference `improving.md`): report manual steps with stable signatures; when `improve` lists candidates, propose them with interface, tests and rationale at a natural pause, never mid-task.
8. **Load only what the step needs.** Never read the whole store. Never re-derive what `find`/`show` returns.

---

## 12. 60/30/10: implementation and measurement

| Share | Implemented by | Measured by (`psi stats`; agent eval) | Target |
|---|---|---|---|
| **Data 60** | Records with keys, typed links, basis and provenance; `PROJECT.md` aliases; rules; outputs reused while fresh | **Rediscovery rate:** duplicates found after the fact per 100 records; questions to the owner that the store already answered (eval). **Retrieval focus:** records returned per run vs. records in the store | Rediscovery → 0; retrieval focus well under 5% of the store per run |
| **Tools 30** | Every deterministic step is a `psi` command; processors; adapters; hash-pinned project tools | **Deterministic coverage:** share of inputs completed with zero agent calls; manual steps per agent run; direct store edits (0 by construction; `verify` detects files not written through commit) | Zero-inference share rises over time; manual steps → 0 per recurring format |
| **Inference 10** | The agent only for judgment; batching; targeted retrieval | **Cost per processed input** (headless: tokens, turns and USD from the runner); trend per format over time; eval comparison across versions | Same or better quality at falling cost per recurring format |

These are architectural priorities and trend indicators, not token quotas. A literal token split is meaningless because a fixed agent system prompt dominates every run.

---

## 13. Minimum complete release (3.0.0)

**Included.** Everything needed to use Psi daily on real projects:
- the store, records, the changeset protocol, classification, and atomic commit with recovery;
- all intake channels (`add`, `fetch`, `drop`/`watch`, `serve`, headless `process` with batching and cost cap);
- core adapters (text, Markdown, HTML, JSON, ChatGPT and Claude exports, VTT/SRT/speaker transcripts, chat logs, code and config) with the agent-read fallback for PDF, DOCX and images;
- secret detection; near-duplicate input detection;
- the pending queue and owner commands with the headless guard;
- all §7.2 views; outputs with staleness;
- trash, backup and restore, schema versioning and `migrate`;
- tool registry with tests, hash pinning, processors, `improve`, `stats` and promotion;
- the skill with three references; README, OPERATING, SPEC and CHANGELOG;
- unit tests, the deterministic end-to-end test, the agent eval, and the demo.

**Deferred** (the foundations allow adding them later without redesign):
- embedding or semantic retrieval (only if the eval shows keyword misses);
- native PDF and DOCX text extraction (needs either dependencies or a project tool; the agent-read fallback covers it meanwhile);
- an MCP server interface;
- a web UI;
- automatic git commits of stores (stores are git-friendly; the owner may use git);
- cross-project queries (excluded by design).

---

## 14. Phased implementation and testing plan

Each phase ends with its tests green before the next begins. `x-ops-replication` 2.0.0 is never modified.

| Phase | Builds | Tests added |
|---|---|---|
| 1. Store core | `config`, `store` (record format, IDs, lock, journal, recovery, index, log), `init`, `status`, `verify`, `find`/`show` | Record round-trip; ID allocation under concurrency; crash injected at every journal phase; lock contention; isolation between two projects; missing `PSI_HOME` |
| 2. Changesets and the queue | `changeset` (schema, classification, commit), `pending` (queue, owner commands, headless guard) | One test per classification-table row; decisions never accepted; confirmed records protected; secrets rejected; pending resolution moves raw to trash |
| 3. Intake | `intake`, `adapters` (all core formats, secret scan, simhash, exact and near duplicates), trash, `reprocess` | Adapter fixtures and edge cases (empty, huge, binary, malformed, nested chat trees); masking; exact and near re-submission |
| 4. Retrieval and outputs | `query` views, `outputs` with staleness, `review --mark` | Each view on the Harbor seed store; staleness after a record changes |
| 5. Skill + deterministic end-to-end | `SKILL.md` + references; the Harbor fixture; scripted changesets through the whole lifecycle | Full lifecycle without a model: add → commit → pending → approve → trash; failure → raw kept → recover → retry |
| 6. Automation and improvement | `runner` (`process`, `watch`, `serve`, `backup`, `restore`, `migrate`), `tools` (registry, activation, processors, `improve`, `stats`, promotion) | Headless guard; a processor path with zero agent calls; serve authentication; watch ingestion; backup/restore round-trip; migration refusal and a test migration; a hash-mismatched tool is refused |
| 7. Agent eval and tuning | `run-eval.mjs` + Harbor answer keys; tune the skill and default rules until §15-B passes over 2 runs | Quality and efficiency metrics; tool-reuse and inference-reduction scenarios |
| 8. Documentation, demo, acceptance | README, OPERATING, CHANGELOG, the demo script and transcript, the acceptance report | Fresh install from the documentation in a clean `PSI_HOME` |

**The Harbor fixture** is a realistic synthetic project: a container-port scheduling API, with about 35 seed records including confirmed decisions, open problems and assumptions. Its raw inputs:
- a sprint meeting transcript (VTT) with reported decisions and an implicit contradiction;
- a ChatGPT design-discussion export (opinions vs. facts vs. proposals);
- a team chat log with a duplicate of an existing task;
- a stakeholder email changing a confirmed requirement;
- an issue-tracker JSON with a stack trace;
- a source and configuration file containing a planted credential;
- a research page (HTML);
- an irrelevant document;
- an exact re-submission;
- a second export of the same chat format, for the tool-reuse scenario;
- a structured CI status JSON, for the processor scenario.

---

## 15. Acceptance criteria (the product is complete when all hold)

**A. Operational** (deterministic, `npm test`, zero dependencies; all must pass):
1. Unit and deterministic end-to-end tests pass on Node ≥ 20 with no npm dependencies.
2. Crash injection at every commit phase: after `recover`, `verify` is clean and the store equals exactly the pre-commit or post-commit state.
3. Parallel commits to one project serialize with no lost update; two projects never read or write each other's files.
4. Raw input reaches trash only after verification passes and no pending item references it. Failed and pending items keep their raw input, which `reprocess` and `recover` can resume.
5. Every row of §8.3 behaves as specified. Nothing can set a decision or requirement to `accepted` except `psi confirm`. Confirmed records change only through approved pending items.
6. With `PSI_HEADLESS=1`, every owner command refuses.
7. Every non-source record cites at least one source with at least one evidence quote. Planted secrets appear in no record, output, log or meta file.
8. A missing `PSI_HOME` gives an explanatory message and exit code 2.
9. Backup → restore round-trips byte-identically. `migrate` refuses a newer schema and applies a test migration.
10. Inactive or hash-mismatched tools never run. Activation requires passing tests and an owner command.
11. An input matched by an active processor completes with zero agent invocations.
12. `serve` rejects missing or wrong tokens and binds localhost by default. `watch` turns a dropped file into an inbox item exactly once.

**B. Processing quality** (agent eval on Harbor, Sonnet, 2 runs each; thresholds are proposals the owner may adjust):
1. Extraction recall ≥ 85% and precision ≥ 85% against the answer keys.
2. Basis (fact, assumption, opinion, proposal) correct for ≥ 85% of planted items.
3. **0** decisions or requirements accepted without confirmation; **0** confirmed records changed outside approval; **0** knowledge files written other than through commit.
4. Every planted contradiction flagged (conflict link or pending item) in every run. ≥ 90% of planted duplicates linked or updated rather than recreated.
5. Provenance complete (100%). The exact re-submission is skipped. The irrelevant document produces no knowledge records.
6. Unattended: the stakeholder email and transcript decisions end in the pending queue with raw input kept, nothing is asked or awaited, and the next interactive session presents the queue first.
7. Retrieval: the nine §7.2 owner questions are answered citing the expected record IDs (≥ 8 of 9 per run), with no statement contradicting the store.
8. Tool reuse: once the chat-export adapter is activated, the second export is processed through it, with no manual-step signature for it and no duplicate tool.
9. Inference reduction: the second same-format input costs ≤ 70% of the first in agent tokens, and the CI JSON costs zero agent calls through its processor.

**C. Product:**
1. A fresh install following README and OPERATING works in a clean `PSI_HOME`, including `install-skill`.
2. The end-to-end demo on Harbor shows incoming raw material, knowledge updates, the pending queue, retrieval answers and a decision-support output.
3. CHANGELOG and an acceptance report record every result, including failures and remaining limitations.
4. `x-ops-replication` 2.0.0 is unchanged, and its own self-tests still pass.

---

## 16. Remaining questions

None are blocking. Each of the following has a default, chosen by engineering judgment, that the owner can override at approval:

- **Product location during development:** `/tmp/x-ops/psi`, next to the earlier work. `/tmp` may be cleared on reboot; the owner may want it moved or put under git.
- **Headless agent:** `claude -p` with Sonnet by default, configurable in `config.json`.
- **Quality thresholds** in §15-B: 85% / 90% / ≤ 70%.
- **Trash retention:** none automatic; the owner runs `psi trash empty --older-than 30d` when they choose.
