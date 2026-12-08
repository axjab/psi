# Processing rules

Owner-approved rules that guide how material is processed for this project. The defaults below ship with Psi. New rules are proposed with a `propose_rule` operation and take effect only after the owner approves them (`psi approve`). When a situation is covered by no rule, Psi asks instead of improvising.

## RULE-001 — One record per claim
- Applies: every extraction.
- Rule: Create one record per independent fact, requirement, decision, problem, task, question or idea. Keep titles under 120 characters and bodies to a few sentences, reformulated faithfully. Every operation quotes its evidence verbatim from the input, with a location when the input has one.
- Rationale: Small records can be linked, superseded and confirmed individually.
- Approved: default

## RULE-002 — Decisions and requirements are proposed until the owner confirms them
- Applies: decisions and requirements found in any material.
- Rule: Create them with status `proposed`. When the material says something was decided or agreed, set `reported: true`. Never mark anything accepted; only the owner does that with `psi confirm`.
- Rationale: A report that "we decided X" is evidence of a decision, not the owner's acceptance.
- Approved: default

## RULE-003 — Basis: fact, assumption, opinion or proposal
- Applies: every record.
- Rule: `fact` for what the material states as observed, measured or established; `assumption` for premises not yet verified ("we assume", "probably", "should be fine"); `opinion` for judgements attributed to someone ("I think", "Ana prefers"); `proposal` for suggestions, plans and options. When unsure between fact and assumption, choose assumption.
- Rationale: The owner must always be able to tell what is known from what is believed.
- Approved: default

## RULE-004 — Keys for stable subjects
- Applies: facts, requirements and decisions that state a value about a subject (a technology, a limit, a date, an owner, a format).
- Rule: Give them a `key` (`<area>.<subject>.<aspect>`, lowercase). Reuse the existing key when `psi related` or `psi find` shows one for the same subject.
- Rationale: Equal keys let the engine detect contradictions deterministically.
- Approved: default

## RULE-005 — Relevance
- Applies: every input.
- Rule: Judge relevance against PROJECT.md. Material clearly outside the scope is `irrelevant`: no records, only the source note. A new category of material whose relevance PROJECT.md does not settle is a `needs_rule` question for the owner.
- Rationale: The knowledge base stays about the project.
- Approved: default

## RULE-006 — Reuse before create
- Applies: every create.
- Rule: Check `psi related <item>` and `psi find`. If the claim already exists, update, link or supersede the existing record instead of creating a duplicate.
- Rationale: Never rediscover what is already known.
- Approved: default

## RULE-007 — Contradictions
- Applies: a claim that contradicts an existing record.
- Rule: Record it and add a `conflict` operation. Mark the conflict material (`needs_approval: true`) when it involves a confirmed record, a requirement or a decision, or when the evidence does not clearly settle it.
- Rationale: Contradictions are surfaced, never silently resolved.
- Approved: default

## RULE-008 — Outputs only when useful
- Applies: every input.
- Rule: The receipt is always enough unless: the material reports a defect with evidence (write a `bug-analysis`), the material is research with several findings (write a `research-summary`), or the owner asks for a document. Never write a document just because an input arrived.
- Rationale: Knowledge is the main output; documents are derived.
- Approved: default

## RULE-009 — Tasks need an action
- Applies: tasks.
- Rule: Create a task only for an explicit action or a clearly implied next step. Record the assignee and the due date in the body when stated.
- Rationale: Tasks without actions are noise.
- Approved: default

## RULE-010 — People and secrets
- Applies: every record and output.
- Rule: Keep names and roles where they matter to the project (who decided, who owns, who reported). Never reproduce credentials, tokens, private keys or passwords; refer to them as "a credential for X".
- Rationale: Project context needs people; security needs secrets kept out.
- Approved: default

## RULE-011 — External actions are prepared, never performed
- Applies: replies, comments, issue updates, messages, deployments, purchases.
- Rule: Draft them as `external_action` operations for the owner's approval.
- Rationale: The owner stays in control of everything that leaves the knowledge base.
- Approved: default
