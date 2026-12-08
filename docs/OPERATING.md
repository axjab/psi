# Operating Psi

## 1. Install

Requires Node.js 20 or newer and git. Unattended processing also needs Claude Code (`claude`). There are no npm dependencies.

```bash
git clone <this repository> ~/psi            # or any location
cd ~/psi && node bin/psi.mjs install         # links ~/.local/bin/psi and ~/.claude/skills/psi
export PSI_HOME="$HOME/psi-data"             # add to your shell profile; any location you choose
psi doctor                                   # checks Node, PSI_HOME, PATH, the skill, claude
```

`psi install --bin-dir <dir> --skill-dir <dir>` installs elsewhere (for example a project's `.claude/skills`).

## 2. Projects

```bash
psi init harbor                  # creates $PSI_HOME/projects/harbor
psi profile --project harbor     # then edit PROJECT.md there: purpose, scope, components, aliases
```

Select a project with `--project <name>`, `PSI_PROJECT=<name>`, or a `.psi-project` file containing the name, placed in the project's source repository. Every command works on exactly one project; projects never share data, rules or tools.

## 3. Interactive use (Claude Code)

Open Claude Code anywhere and talk normally: "process this transcript", "what changed since our last review?", "why did we choose CP-SAT?". The `psi` skill:
- runs `psi status` first;
- shows the pending queue before anything else;
- processes material through `psi`;
- answers from stored knowledge, citing record IDs.

Your decisions are recorded with your words:
- "confirm DEC-0004" → `psi confirm DEC-0004 --owner "..."`
- "approve PND-0003" → `psi approve PND-0003 --owner "..."`

## 4. Unattended operation

Processing runs the agent headless (`claude -p`) with `PSI_HEADLESS=1`. In this mode:
- the agent may only run `psi`, read its inbox items, and write changeset drafts under `$PSI_HOME/.agent/drafts/`;
- owner commands are refused;
- anything needing you lands in the pending queue, with the raw input kept;
- every run logs turns, tokens and cost (`psi stats`).

| Model | How |
|---|---|
| On demand | `psi process [--project p \| --all] [--limit n] [--batch n] [--max-cost usd]` |
| Deterministic only | `psi process --deterministic-only` (approved processors; zero inference) |
| File drop | put files into `$PSI_HOME/projects/<p>/drop/`; `psi watch [--all] --process` picks them up |
| Scheduled | cron: `*/30 * * * * PSI_HOME=... /path/to/psi process --all --max-cost 2 >> $PSI_HOME/process.log 2>&1` (systemd timers and launchd work the same way) |
| Webhook / API | `PSI_SERVE_TOKEN=$(openssl rand -hex 24) psi serve --process` and then `curl -X POST -H "Authorization: Bearer $PSI_SERVE_TOKEN" -H "X-Filename: deploy.json" --data-binary @deploy.json http://127.0.0.1:8787/projects/harbor/inbox`. It binds to localhost by default; put a reverse proxy with TLS in front if you expose it |
| Integrations | add to `$PSI_HOME/config.json`: `{"integrations": {"gitlab": {"base_url": "https://gitlab.example/api/v4", "headers": {"PRIVATE-TOKEN": {"env": "GITLAB_TOKEN"}}}}}`, then `psi fetch projects/42/issues/812 --integration gitlab`. Only the environment variable's name is stored |

The agent command, model, turn limit and batch size are set in `$PSI_HOME/config.json` (`agent.command` may contain `{prompt}`, `{model}`, `{max_turns}` and `{allowed_tools...}`).

## 5. Trash, backup and recovery

- **Trash:** raw inputs move to `$PSI_HOME/trash/<project>/<date>/` only after verified processing. List it with `psi trash`; delete with `psi trash empty [--older-than 30] --owner "..."`. Until then, `psi reprocess <ITEM>` can bring an input back.
- **Backup:** `psi backup` makes a hash-manifested snapshot in `$PSI_HOME/backups/<project>/`. `psi restore <snapshot> --owner "..."` verifies the snapshot and moves the current state aside first. A project store is also git-friendly if you prefer git.
- **Recovery:** every command first finishes or rolls back interrupted commits and resets stale leases. `psi recover` does this explicitly. `psi verify [--rebuild]` checks the whole store.
- **Upgrades:** the store's schema is versioned; `psi migrate` backs up and migrates. An engine refuses stores newer than it understands.

## 6. Improving over time

- `psi improve` lists proposals: repeated manual steps (tool candidates), formats worth a processor, rules, duplicates, failures, unused tools and rules, promotions and cost trends.
- `psi stats` shows the 60/30/10 indicators.
- Tools live in `$PSI_HOME/projects/<p>/tools/`, start from `templates/tool.mjs`, and need passing tests and `psi tools activate <name> --owner "..."`. Editing a tool deactivates it until it is re-approved.

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| `PSI_HOME is not set` | export it (section 1) |
| `no project selected` | `--project`, `PSI_PROJECT` or `.psi-project` |
| an item is `failed` | `psi inbox` shows the reason; fix it, then `psi reprocess <ITEM>` |
| `locked by process N` | another psi command is running; stale locks clear automatically |
| `changed outside psi` warning | you edited PROJECT.md or rules.md by hand; fine, `psi verify --rebuild` records it |
| quote not found | evidence must be verbatim from `psi input` |
