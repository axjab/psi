# Intake: from raw material to knowledge

Read this before your first intake in a session. The engine validates everything you submit; this page covers what it cannot judge for you.

## 1. Understand the input

- `psi input ITEM` shows a header (format, origin, adapter, notes) and the normalised text with location markers: `[00:14:32 Ana]`, `[msg 3 assistant]`, `[L42]`, `[09:12 mira]`. Use them as `loc`.
- **Long inputs:** read every chunk (`--chunk n`), then submit one changeset (or `psi submit --append` per chunk).
- **`NOTE: nearly identical to SRC-…`:** `psi show` that source first. Record only what is new.
- **`NOTE: binary input`:** read the raw file at the path in the header. Add a manual step `read-<format>` so Psi can propose an adapter.
- **Judge relevance** against `psi profile` (scope) and `psi rules`:
  - `irrelevant`: no operations, just a summary (the raw input goes to trash with a source note).
  - `partial`: extract only the relevant part.
  - A new category of material that no rule settles: `ask_owner` with `needs_rule: true` and a `proposed_rule`. Nothing is applied and the item waits.

## 2. Retrieve before extracting

- `psi related ITEM` lists existing records sharing the input's key terms. After a draft submit, it also lists the closest records per planned create, with SAME KEY marked.
- Use `psi find <words> [--kind k]` for anything else you suspect exists. Aliases from the profile are expanded automatically.
- `psi show <IDs>` only for the records you may touch. Never browse the whole store.

## 3. Extract: one record per claim

| Material says | Record |
|---|---|
| Something observed, measured, established | `fact`, basis `fact` |
| A premise not yet verified ("probably", "we assume", an AI assistant's claim) | `fact`, basis `assumption` |
| Someone's judgement ("I think", "in my opinion") | `fact` or `idea`, basis `opinion` |
| A suggestion, option, plan | `idea`, basis `proposal` (or a `decision` if it was presented as decided) |
| "We decided / agreed / will…" | `decision`, `reported: true`, status stays `proposed` |
| A must / shall / needs to | `requirement`, proposed |
| A defect, risk, blocker | `problem` with `category` (bug, risk, issue) and `severity` |
| An action with an owner or a next step | `task` (assignee and due date in the body) |
| An open question for the project | `question` |

- **Title:** one sentence, under 120 characters. **Body:** 1–3 sentences of faithful reformulation; keep names, numbers and dates.
- **Evidence:** a verbatim quote from the input for every create, update, supersede and conflict. Quotes are checked; join fragments with `...`. Copy exactly. Location markers are optional inside quotes.
- **Keys** (`area.subject.aspect`) for facts, requirements and decisions about a stable subject. Reuse an existing key for the same subject. A different aspect gets a different key (`ingest.eta.interval` vs `ingest.eta.premium-interval`).
- **Links:** `depends_on` (B needs A), `relates` (relevant context), `conflicts_with` (use a `conflict` op instead). Link new records to the existing ones they concern.

## 4. Cross-reference: reuse, update, supersede, conflict

| Situation | Operation |
|---|---|
| The input repeats a known claim | nothing, or add evidence by updating the existing record |
| A known task is done, a problem fixed, a question answered | `update` its status (questions: `answered` + `answered_by`) |
| Newer information replaces an unconfirmed record with evidence (a measurement replaces an assumption) | create the new record + `supersede` the old one |
| The input contradicts a record and the evidence does not settle it | create the new claim + `conflict` (`needs_approval: true` when material) |
| The input changes or replaces a **confirmed** record | propose it (`supersede`/`update`); the engine queues it for the owner. Never work around it |
| An opinion about a confirmed requirement ("we should relax it") | an `idea` with basis `opinion` linked to it; the requirement stays unchanged |

The engine also detects key collisions itself. A collision you did not declare counts as rediscovery in `psi stats`, so check `related` first.

## 5. Owner-bound operations

- `ask_owner`: a question only the owner can answer. Add `options` when there are clear choices.
- `propose_rule`: a reusable processing rule (title, applies, rule, rationale).
- `profile_update`: new aliases, components or scope lines for PROJECT.md (`section`, `lines`).
- `external_action`: a reply, comment, message or deployment, with the full `draft`. It is never performed by you.
- `change_proposal`: a change to project files outside the store (`target`, `description`, optional `diff`).

## 6. Outputs only when useful

Follow the output rule in `psi rules` (RULE-008 by default). A defect with evidence gets a `bug-analysis`; research with several findings gets a `research-summary`; otherwise the receipt is enough. Put outputs in the changeset (`outputs`, with `based_on` naming the records). Never write a document just because an input arrived.

## 7. Submit, fix, commit

```bash
psi submit ITEM-0007 <<'EOF'
{ "relevance": "relevant", "summary": "…", "rules_applied": ["RULE-002"], "ops": [ … ], "outputs": [ … ], "manual_steps": [ … ] }
EOF
psi commit ITEM-0007
```

- **REJECTED:** fix the reason given (missing evidence, quote not found, an accepted status, a credential, an unknown ID) and resubmit.
- **pending:** expected for confirmed records, basis changes, rules, external actions and escalations. Mention them in your report.
- **The receipt:** lists created and updated IDs, pending items and outputs. The raw input goes to trash only after the engine verifies the commit and nothing is pending.

## Worked example (meeting transcript)

Input lines: `[00:00:28 Jonas] So we decided to switch the optimizer to a rolling horizon…` and `[00:00:39 Alex] I think the 60 second requirement is too strict.` REQ-0001 (60 s, confirmed) exists.

```json
{"relevance":"relevant","summary":"Sprint review: rolling-horizon decision reported; Alex questions the 60 s requirement.",
 "rules_applied":["RULE-002","RULE-003"],
 "ops":[
  {"op":"create","ref":"d1","kind":"decision","title":"Switch the optimizer to a rolling horizon","key":"scheduler.replan.strategy","basis":"proposal","reported":true,
   "body":"Reported by Jonas.","links":{"relates":["PRB-0003"]},"evidence":[{"quote":"we decided to switch the optimizer to a rolling horizon","loc":"00:00:28 Jonas"}]},
  {"op":"create","ref":"i1","kind":"idea","title":"Relax the replanning requirement to 120 seconds","basis":"opinion",
   "links":{"relates":["REQ-0001"]},"evidence":[{"quote":"I think the 60 second requirement is too strict","loc":"00:00:39 Alex"}]}
 ]}
```

REQ-0001 is not touched. The decision is proposed and reported. The owner sees both in `psi overview`.
