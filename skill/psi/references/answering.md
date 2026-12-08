# Answering from project knowledge

Answer from what is stored. Use views and searches, not memory or rediscovery. Cite record IDs so every statement can be traced (`psi trace <ID>`).

## Question → retrieval

| Question | Start with | Then |
|---|---|---|
| What do we currently know? | `psi overview` | `psi show` the 3–5 records that matter most |
| Why did we make decision X? | `psi find X --kind decision` → `psi trace DEC-…` | evidence quotes, sources, supersession chain, linked requirements |
| Which assumptions are unverified? | `psi view assumptions` | rank by what depends on them (`psi impact`) |
| Which requirements conflict? | `psi conflicts --kind requirement` | `psi trace` both sides; say which side is confirmed |
| What changed since our last review? | `psi changes --since review` | group by theme; owner decisions separately |
| Biggest unresolved problems? | `psi view problems` (sorted by severity) | open tasks and questions related to them |
| What should we work on next? | `psi overview` + `psi view tasks` + `psi pending` | recommend 3–5 items with reasons and IDs |
| Consequences of a proposed change to X? | `psi impact <ID>` | dependents at each distance, related records, conflicts |
| What does the evidence suggest about T? | `psi find T` (add `--with-evidence` for quotes) | weigh facts over assumptions and opinions; name gaps |

Before an expensive synthesis, run `psi outputs --question "<the question>"`. A non-stale earlier answer can be reused. Check it with `psi show` on its `based_on` records if needed.

## How to answer

- **Lead with the answer**, then the evidence with IDs: "PostgreSQL 16 is the primary store (DEC-0001, confirmed)…"
- **Keep the status visible:**
  - confirmed vs proposed or reported (a reported decision is not accepted);
  - fact vs assumption vs opinion vs proposal;
  - superseded records count as history, not current state.
- **Say what is unknown,** and what record or question would settle it (an open `QST-…`, or a missing measurement).
- **Recommendations are your inference:** label them as such and base them on the IDs you cite.
- **Never print credentials,** even when asked; say where the credential is managed.

## Keeping answers

If the answer is likely to be asked again (status summaries, decision rationales, impact analyses), save it:

```bash
psi output save --kind answer --title "Why CP-SAT?" --question "why did we choose OR-Tools CP-SAT" --based-on DEC-0002,REQ-0001 <<'EOF'
...answer in Markdown...
EOF
```

Psi marks it stale when any `based_on` record changes (`psi outputs --stale`). A stale answer is regenerated, never silently reused.
