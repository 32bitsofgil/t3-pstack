---
name: setup-pstack
description: Configure which T3 provider and model pstack uses per role and at what reasoning budget. Detects the models T3 can run and writes the model sheet that overrides the skill defaults. Use for /setup-pstack, "configure pstack models", "pstack budget", or changing pstack's model choices.
---

# Setup pstack

Write the model sheet, `~/.config/t3-pstack/models.md` (`$XDG_CONFIG_HOME/t3-pstack/models.md` when that is set), one per machine. It sets pstack's T3 provider and model per role, and every pstack skill reads it before it dispatches.

## Steps

### 1. Detect available models

Call `orchestrator_capabilities`, or `acp-mcp-call orchestrator_capabilities '{}'` where the T3 tools are not exposed. Its provider instances and their models are the dependable source. When a provider reports `omittedModels` greater than zero, call `orchestrator_capabilities` with `search: "<alias>"` for each family alias you need (`opus`, `fable`, `sonnet`, `haiku`, `gemini`, `gpt`, `grok`) so you see every matching model on that instance. A target is valid only when its provider instance can run a child task and lists the concrete model or a model matching its family alias. Note each provider's own option IDs and values on the resolved newest models, such as `effort` on Claude, `reasoningEffort` on Codex and Grok, and `thought_level` on Antigravity. Never write a target whose provider and matching model you have not seen there. The aliases `inherit-parent` and `auto` are always valid.

### 2. Load current state

The default role-to-target mapping is the sheet shape in step 5 below. If the sheet already exists, read it and treat its `# budget` line and its role values as the current choices. If it does not, read `t3-pstack-models.md` in the host's config directory (`$CLAUDE_CONFIG_DIR` or `~/.claude` on Claude Code, `$CODEX_HOME` or `~/.codex` on Codex), where releases before 2.0.0-rc.3 kept the sheet, the same way. Otherwise start from those defaults. A line whose role is not in step 5, such as `hardest tasks`, `architect runners`, `reflect tooling`, or `why investigators`, is from a retired role. Drop it. Keep `<providerInstanceId>/<alias>` entries (such as `claudeAgent/opus`, `claudeAgent/fable`, `antigravity/gemini`, `codex/gpt`, and `grok/grok`) as valid T3 entries. Drop any value that is not a T3 entry, such as a bare family name without `<providerInstanceId>/`, a `claude-*` slug without a provider, or an `@<level>` suffix, and a `default effort` line. An Antigravity entry's `thinking_level` option becomes `thought_level`, at the same value, where `orchestrator_capabilities` lists `thought_level` for its model.

Older setups wrote version-pinned default entries (`claudeAgent/claude-opus-5-5`, `claudeAgent/claude-fable-5-2`, and `antigravity/gemini-4-neon`, plus older Gemini panel seats such as `gemini-4-*` or `gemini-4-neon` at `high`). Upgrade older pinned defaults to their family aliases (`claudeAgent/opus`, `claudeAgent/fable`, and `antigravity/gemini` with `thought_level=xhigh` when Antigravity lists a matching Gemini model) so the sheet tracks the newest available model on each provider instance. Keep any deliberate user-chosen provider, option, or explicit model pin that does not match an older default, and tell the user which entries you replaced.

A sheet without the `# defaults: 3` line comes from an older setup. That setup wrote a line for every role, so some of its values are old defaults, not choices. Before step 3, replace these values:

- An `arena cross-judge pool` list of exactly one Fable entry (`fable` or `claude-fable-*`), one Opus entry (`opus` or `claude-opus-*`), and one Gemini entry (`gemini` or `gemini-*`), with any provider instance and options, in any order, takes the role's step 5 list. Fable and Opus are one vendor, so the Fable entry could judge only where the Opus entry also could.
- A `# budget: unlimited` line becomes `large`, because no role runs above `xhigh`.
- If the sheet has no `# defaults: 2` line either, each of these values takes the role's step 5 default:
  - `claudeAgent/claude-fable-5-1`, with any options, in `bug-fix`, `perf-issue`, or `hillclimb`.
  - `claudeAgent/claude-opus-5-5`, with any options, in `swarm workers`.
  - In a panel role (`arena runners`, `arena cross-judge pool`, `interrogate reviewers`), a list of exactly `claudeAgent/claude-opus-5-5`, `codex/gpt-6.1-sol`, and `grok/grok-4.7`, with any options, in any order.

Every other value is the user's choice and stays, including every `inherit-parent` or `auto` value. Tell the user which values you replaced.

### 3. Budget, map, and confirm

**(a) Ask for a budget.** Ask a structured multiple-choice question (`AskUserQuestion` on Claude Code, numbered options in plain text elsewhere). Offer these three options with these exact labels, and name the current budget when the sheet records one. With no sheet, say that `large` matches the skill defaults.

- `large - xhigh reasoning`
- `medium - high reasoning`
- `small - medium reasoning`

**(b) Apply it.** Build the working table from the family-alias defaults in step 5, and on a re-run keep any role you changed by provider, family, list, or alias (`inherit-parent`, `auto`). Families are the ones Phase A of the **arena** skill defines, so Fable is its own family. Each role has a target effort, which is its default's effort moved by the budget. `large` keeps it, `medium` lowers it one step, and `small` lowers it two steps, on the ladder `xhigh` > `high` > `medium` > `low`. No role runs above `xhigh`, and a target at the bottom of the ladder stays there. Most defaults are at `xhigh`, and each budget label names where those land. Resolve each family alias to the newest matching model on its provider instance from step 1, inspect that resolved model's option IDs and allowed values, and set the reasoning option of every entry in the role, panel entries included, to the role's target. If the resolved model does not offer that value, use its highest value at or below the target, else mark the role as needing a choice. `inherit-parent` and `auto` do not change. So `medium` turns `effort=xhigh` into `effort=high` and `effort=high` into `effort=medium`, and `small` turns them into `effort=medium` and `effort=low`. Claude Opus runs at standard speed, so never write `fastMode` (where offered), which on T3 is a priced fast mode. Never write a speed option on Fable or Gemini models either. A Gemini entry in a panel role takes its own target, `xhigh` moved by the budget, capped at the resolved model's highest reasoning level, so on Antigravity `large` keeps `thought_level=xhigh`, `medium` writes `thought_level=high`, and `small` writes `thought_level=medium`.

**(c) Show the roles and confirm.** Show every role with its entry (noting which concrete newest model each family alias currently resolves to), marking any target whose provider or matching model is not in the detected set as needing a choice. Also list each line step 2 dropped or upgraded. Ask whether to accept as-is or change specific roles, offering family aliases (`<providerInstanceId>/<alias>`) as the default choices alongside concrete detected targets at `xhigh` or below plus `inherit-parent` and `auto` (both mean: this role runs on the parent chat's model) as the options. For panel roles (`arena runners`, `interrogate reviewers`) the value is a list, and one subagent runs per entry, alias entries included, so the list length sets the count. Each panel list, and the cross-judge pool, needs at least two model families among its targets. A model's family is the first segment of its ID's last `/` part, such as `claude`, `gpt`, or `gemini`, except that Fable (`fable` or `claude-fable-*`) is its own family, and family aliases map to their canonical family (`opus`, `sonnet`, `haiku` are `claude`). `arena cross-judge pool` is also a list, but Arena runs one judge. It tries only values from a vendor other than the parent's, in list order, so order it by preference. Fable and the other Claude models are one vendor. An `inherit-parent` or `auto` value never judges. `swarm workers` is the default target for every worker unless a race or comparison assigns another per arm.

**(d) Ask about the session-start hook.** Ask whether t3-pstack's session-start hook should keep telling new chats when to enter `/poteto-mode`. Write `session hook: on` or `session hook: off`.

### 4. Validate

Write the candidate to a temp file. Call `orchestrator_capabilities` again and save its result to a temp file as `{"providers": [...]}`, copying verbatim the entry of every provider instance the candidate or the defaults name. Its list is short when `omittedModels` is nonzero, so for every concrete model ID or family alias (`opus`, `fable`, `sonnet`, `haiku`, `gemini`, `gpt`, `grok`) the candidate or the defaults name that it omits, call `orchestrator_capabilities` with `search` for that ID or alias and add every returned matching model to that provider's `models` array. Run `node <plugin root>/skills/setup-pstack/scripts/t3-sheet.mjs <candidate> <catalog.json>` (or pass `--resolve` to inspect the resolved concrete models as JSON), where `<plugin root>` is the directory that holds this plugin's `skills/`, and fix every line it prints. Every entry's reasoning option must be at `xhigh` or below. If `node` is missing, check each entry against the catalog by reading, and say so. A role with no line runs on its default, so add a line for any role whose default this machine cannot run.

### 5. Write the sheet

Overwrite the sheet with the candidate, creating its directory and writing through any symlink at its path (resolve it with `realpath`). The candidate carries the `# defaults: 3` line and a `# budget` line with the chosen label and the effort that label names. If a different file is already there, run the checker on it and ask before you replace it. Overwrite the whole file so re-runs stay idempotent. Then replace `t3-pstack-models.md` in the host's config directory with a link to the sheet (`ln -sf`), so an older t3-pstack reads the same sheet. Step 2 already read what it held. On Codex, remove any pstack model rows an earlier setup pasted into `<codex-home>/AGENTS.md`. With every default kept, the sheet reads:

```markdown
# pstack model configuration (T3). One line per role. Delete a line to fall back to the skill default.
# `inherit-parent` or `auto` as a value: the role runs on the parent chat's model (`delegate_task` omits `target`). Alias entries in a panel list still count toward its fan-out.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: claudeAgent/opus effort=xhigh
bug-fix: claudeAgent/opus effort=xhigh
perf-issue: claudeAgent/opus effort=xhigh
hillclimb: claudeAgent/opus effort=xhigh
judgment and prose: claudeAgent/opus effort=xhigh
arena runners: claudeAgent/fable effort=high, claudeAgent/opus effort=high, antigravity/gemini thought_level=xhigh
arena cross-judge pool: claudeAgent/opus effort=high, antigravity/gemini thought_level=xhigh
swarm workers: claudeAgent/opus effort=high
interrogate reviewers: claudeAgent/fable effort=high, claudeAgent/opus effort=high, antigravity/gemini thought_level=xhigh
session hook: on
```

### 6. Confirm

Tell the user the sheet was written and that it applies to new sessions. Re-running this skill updates it.

### 7. Offer a verification skill (optional)

Check whether the project has a way to drive the real app for proof (a `verify-*` skill, or an existing harness). If not, offer once: "want a project-local verification skill, so agents can drive the app the way a user does and prove changes work? I can generate one with /create-verification-skill." On yes, read [`../create-verification-skill/SKILL.md`](../create-verification-skill/SKILL.md) from this file and follow it. Do not call the Skill tool for it, since that tool refuses a skill only the user may invoke. On no, move on without pushing.

### 8. Offer a formal verification skill (optional)

Check whether the project already has a formal verification skill (a project skill that runs a model checker, a proof, or another verifier against the code). If not, offer once: "want a formal verification skill, so agents can prove a key property of your code holds in every case in scope, not only the cases tests reach? I can generate one with /create-formal-verification-skill." On yes, read [`../create-formal-verification-skill/SKILL.md`](../create-formal-verification-skill/SKILL.md) from this file and follow it. Do not call the Skill tool for it, since that tool refuses a skill only the user may invoke. On no, move on without pushing.
