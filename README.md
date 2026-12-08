# Ψ Psi: project intelligence (working name)

Psi turns raw project material into a persistent, structured, traceable knowledge base, one per project, and answers questions from it. It is a **system**, not just a prompt:
- a reusable processing engine (`psi`, Node.js, zero dependencies);
- a Claude skill that operates it;
- independent project stores;
- deterministic tools and adapters;
- rules and tests that let it improve.

**It does:**
- **Intake.** Hand it whatever you have: transcripts, chat logs, ChatGPT and Claude exports, e-mails, web pages, issue and API JSON, code and config, documents. It works out what the material is and what matters for the project.
- **Knowledge.** It records facts, requirements, decisions, problems, tasks, questions and ideas. Each one carries its evidence and source, and is marked as fact, assumption, opinion or proposal.
- **Protection.** It flags duplicates and contradictions, and it never changes your confirmed decisions or performs external actions without you.
- **Questions.** It answers what we know, why something was decided, what is unverified, what conflicts, what changed, what to do next, and what a change would affect.
- **Improvement.** It notices work it keeps doing by hand and proposes tested tools and rules, so the same problem stops costing intelligence: 60% data, 30% tools, 10% inference.

**It will not:**
- accept a decision or requirement you have not confirmed;
- send, post, deploy, pay or sign anything;
- keep raw inputs after verified processing (they go to a trash you control);
- reproduce credentials;
- mix one project's information with another's.

## Quick start

```bash
node bin/psi.mjs install && export PSI_HOME="$HOME/psi-data"
psi init myproject && psi profile --project myproject        # describe scope and aliases in PROJECT.md
psi add meeting.vtt --project myproject                      # or just ask Claude: "process this transcript"
psi status · psi overview · psi pending · psi changes --since review
```

In Claude Code, simply talk: the `psi` skill runs the intake, presents the pending queue first, and answers with record IDs.

## Documentation

- [docs/SPEC.md](docs/SPEC.md): the approved specification (architecture, lifecycle, approval model, 60/30/10, acceptance criteria).
- [docs/OPERATING.md](docs/OPERATING.md): install, projects, interactive and unattended use, trash, backup, recovery, improvement, troubleshooting.
- [skill/psi/SKILL.md](skill/psi/SKILL.md): how the agent operates Psi.
- [CHANGELOG.md](CHANGELOG.md).

## Tests

- `npm test`: unit tests and the deterministic Harbor end-to-end test.
- `npm run eval -- --rounds 2`: agent evaluation with real Claude runs. It spends tokens (about $3–4 per round).
