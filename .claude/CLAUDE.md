# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Claude Code plugin (this repository) that shells out to a second coding-agent CLI to get a second opinion
from a non-Claude model. Three are supported: the Cursor CLI (`cursor-agent`, `--mode ask`), the
Google Antigravity CLI (`agy`, `--mode plan`) and the OpenAI Codex CLI (`codex`, `-s read-only`).
Each job (`review`, `advise`, `consult`, `research`) picks its own provider and model.
`README.md` covers the user-facing story (modes, install, example prompts, limits);
`SKILL.md` is the runtime instruction doc Claude follows when the skill is invoked. Don't
duplicate either here.

## Commands

No build, no lint, no dependencies. The runner is stdlib-only Node (ESM, `.mjs`).

```bash
node --test run.test.mjs                                         # full suite (~60s, 103 tests)
node --test --test-name-pattern "write guard" run.test.mjs       # one describe/it by name
node run.mjs doctor                                              # health check: binary, auth, live model list, resolved paths
claude plugin validate . --strict                                # manifest check
```

The tests stub `gh`, `cursor-agent`, `agy` and `codex` as shell scripts on PATH and point
`EXTERNAL_ADVISOR_HOME` at a temp dir, so they need no network and no account with any vendor.
New tests must follow that pattern (`stubBin` / `runCli` / `writeConfig` helpers). Any test that
runs `doctor` must stub **every** provider binary — all three of `cursor-agent`, `agy` and `codex`
today: doctor probes all of `PROVIDERS`, so an unstubbed one reaches a real CLI on the developer's
machine. Each existing test pins a specific defect found by running the skill on itself; keep that
one-guard-per-test shape.

## Architecture

Four artifacts must stay in sync when behaviour changes:

- `SKILL.md` documents the verbs, flags, JSON envelope fields, and the terminal status-line
  format Claude is told to use. It's what the model reads at runtime, so a flag or envelope key
  that exists in the code but not here is effectively invisible.
- `run.mjs` implements them. Single file, no modules: `main()` dispatches on the verb
  (`review`, `consult`, `advise`, `research`, `resume`, `doctor`, `sync-labels`, `models`), builds a
  packet, and calls `invoke()`.
- `prompts/<verb>.md` are loaded by name via `readPrompt(verb)` and prepended to the packet.
  Renaming a verb means renaming its prompt file.
- `references/*.md` hold procedure too long to keep resident. `setup.md` is the seven-step
  first-run and model-change flow, moved out because it runs once but was loading on every run.
  Nothing in the code reads these: unlike `prompts/`, they arrive only if the model follows the
  pointer in SKILL.md, so anything that must hold on every run stays in SKILL.md itself. That is
  why the lineage rule and the `claude-fable-*` exclusion sit next to the pointer rather than
  inside `setup.md`, and why `advise`'s privacy note is stated in SKILL.md and not just linked.

**The repository is the plugin.** `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`
sit at the root, and the marketplace entry is `"source": "./"`, so everything tracked here is
copied into a user's plugin cache on install. The plugin name must stay `external-advisor`,
matching the `name:` in `SKILL.md`'s frontmatter: when they match the short `/external-advisor`
command resolves, and when they differ only `/external-advisor:external-advisor` does. Validate
with `claude plugin validate . --strict`. This file lives in `.claude/` rather than the repo root
because the validator warns about a `CLAUDE.md` at the plugin root (it isn't loaded as plugin
context), and `--strict` fails on that warning. Claude Code still loads `.claude/CLAUDE.md` as
project instructions.

**`invoke()` is the shared core.** Every model-facing verb goes through it: write `packet.md` into
a fresh run directory, fingerprint the tree, spawn the provider with a one-line prompt pointing at
the packet (nothing else goes on the command line), fingerprint again, parse the JSON result, and
prune old runs. Note the `repo` vs `workspace` distinction: `repo` is the durable identity used for
run history and the write guard; `workspace` is what the agent actually reads. For `review --pr`
that's a throwaway worktree under the system temp dir (`preparePr`), fingerprinted separately and
removed on every exit path including failure and SIGINT.

**Read-only is layered, not guaranteed, and the layers differ per provider.** `readOnlyStrength`
records which:

- cursor's `--mode ask` refuses writes at tool dispatch. Under the isolated provider home (fresh
  `cli-config.json`), measured 2026-11-28: asked to write with its file tool and with `touch`, the
  model called neither and nothing was written. The dispatch refusal itself was not re-exercised there.
- agy's `--mode plan` only instructs the model. It does not survive a resume, so it is sent on
  every call.
- codex's `-s read-only` is the strongest. Two write routes were tried and each was blocked by a
  different layer: the patch tool at the tool router, a shell redirect at the OS sandbox
  (Seatbelt). Measured on codex-cli 0.153.4 on 2026-09-06. No single write was seen blocked by
  both.

Codex's resume path is the one mechanic worth knowing: `codex exec resume` accepts no `-s`, so the
sandbox rides on `-c sandbox_mode="read-only"` there. That is re-sent even though the guard was
measured to survive a resume on its own.

On top of all that sit the `sandbox` config flag (cursor only; agy's `--sandbox` restricts nothing
relevant, and codex needs no config flag because `-s read-only` is already its sandbox) and the
before/after `treeFingerprint` (status list + tracked diff + size/mtime of untracked files). A
fingerprint mismatch marks the run failed even if the model answered. Re-verify what each mode
blocks after a CLI upgrade.

**State lives in the plugin's data directory**: `config.json` and
`runs/<repo-slug>/<runId>-<verb>/`, under `${CLAUDE_PLUGIN_DATA}`, which `SKILL.md` and
`references/setup.md` pass in as `EXTERNAL_ADVISOR_HOME`. `run.mjs` cannot read
`CLAUDE_PLUGIN_DATA` itself — Claude Code substitutes it into skill text rather than exporting it,
measured unset in a Bash subprocess even when that plugin's own skill made the call — so never add
an env fallback for it. That directory is outside every repository, which is what keeps run
artifacts out of `git status --exclude-standard` and unable to trip the write guard. The
`/config.json` and `/runs/` entries in `.gitignore` cover only the fallback case, where `run.mjs`
is invoked bare from this checkout. `sync-labels` is the only verb that writes config; it must
never run concurrently with a run.
`models.<job>` is `"<provider>/<model>"`, and an unknown top-level key is rejected rather than
half-read. `modelLabels` is keyed by provider, then model id.

**`PROVIDERS` is the extension point.** It is the only place that knows a CLI's flags or output
format. Each entry carries `bin`, `installHint`, `loginHint`, `readOnly` (the flag that makes the
run read-only), `readOnlyStrength` (`"dispatch"` when the CLI refuses the tool call, `"prompt"`
when the model is merely told), `buildArgs`, `listModels` (which doubles as the auth probe unless
the entry defines `auth`), and
`parse`, plus `webAccess` (`full` or `restricted`) and `webNote`, the measured web reach that only
`doctorReport` surfaces, for `references/setup.md` step 5 to read when a model is picked. No run path
checks them, so a one-off `research --model cursor/<id>` gets no `restricted` warning anywhere.
Eight are optional:

- `watch(event, state)` — reads one line of a streaming output format and returns `{sessionId,
  toolCall, modelCallId, usage, text, keep}`. `state` is a scratch object that lives for one run.
  A provider with it gets the model-call budget, the packet's budget note, the soft deadline and
  the salvage turn in `invoke()`. cursor and agy have it (both `--output-format stream-json`).
  codex's item names were not checked, so codex runs unbounded. agy needs `state`: its tool steps
  don't name the response that issued them, and its answer arrives in fragments. agy's `result`
  usage is cumulative across a resumed conversation, so only per-step usage is summed. Measured on
  agy 1.5.19 on 2026-11-29. `keep` decides what reaches `response.json`: tool results carry whole
  files, so they are dropped.
- `env` — extra environment for runs. cursor sets the undocumented `CURSOR_EMIT_MODEL_CALL_USAGE=1`,
  which emits `usage/model_call` per model call (measured to sum exactly to `result` usage), so a
  stopped run's spend is counted instead of lost.
- `selfTimeout(timeoutSeconds)` — the CLI's own deadline, so `invoke()` reads a failure at or past
  it as a timeout (`doNotRerun`). agy has it; its `--print-timeout` sits after the soft deadline
  and before the hard kill. Measured on agy 1.5.19: when it fires, agy exits 3 with an empty
  answer, not a partial one.
- `homeIsolation` — `{platforms, links}`. `providerHome()` runs the CLI with `HOME` set to
  `<ROOT>/provider-home/<bin>`, holding only symlinks to `links`. cursor-agent reads Claude Code
  skills, plugins, hooks and settings, plus its own rules and MCP config, relative to HOME, with
  no flag to turn that off; measured 2026-11-28, it cut the first message from ~43K to ~21K chars
  on a small repo and dropped the hooks output entirely. Its sign-in is in the macOS keychain, so
  `Library/Keychains` is the one link. agy reads its plugins, skills, MCP servers and `GEMINI.md`
  from `~/.gemini`; measured 2026-11-29, isolation halved a small run's first call (20,271 to
  10,261 input tokens). agy signed in through the keychain on 1.5.19 but through
  `.gemini/antigravity-cli/antigravity-oauth-token` on 1.5.20, so it links both, plus
  `.gemini/antigravity-cli/settings.json`. The settings link is load-bearing: without it the default
  `toolPermission` let a headless run call no tools and still report SUCCESS. A resumed run
  reuses the home recorded in its meta.json.
- `validateModel(model)` — an error string for a model id this CLI cannot run, or null. Checked by
  `configErrors()` and again by `invoke()` before the run directory exists.
- `auth(run)` — `{ok, raw}` from a cheap sign-in probe, for a CLI whose `listModels` is expensive.
  `invoke()` prefers it; a provider without one is probed with `listModels`.
- `verifySession(requested, returned)`
- `warnings(run)`

`parse` returns the normalized `{ok, text, sessionId, usage, error}` or `null`,
and `invoke()` reads nothing else, so adding a CLI (gemini, say) touches no run, guard or
persistence logic. `buildArgs` must produce a read-only invocation. codex was added exactly that
way: its whole diff is one `PROVIDERS` entry plus two optional hooks. The `:<effort>` suffix a
codex model id may carry is parsed by `splitCodexEffort()`, the one helper behind both codex's
`validateModel` and its `buildArgs` — `splitModel()` still passes a colon straight through, and
`configErrors()` reaches the suffix only through `validateModel`.

**`advise` locates the transcript itself** via `CLAUDE_CODE_SESSION_ID` and
`~/.claude/projects/<repo-path-slug>/<sid>.jsonl`, then distils it (`distillTranscript`). It cannot
tell when it is running inside a subagent, which is why SKILL.md insists on `--context <file>` there.

## Constraints to preserve

- Default and offered models are non-Claude on purpose, on all three providers. agy's catalogue
  includes `claude-sonnet-4-6` and `claude-opus-4-6-thinking`, so the lineage rule (avoid `claude-*`
  for `review` and `consult`) applies there too. codex's catalogue carried no `claude-*` model when
  it was checked on 2026-09-06, so the rule had nothing to bite on there; that is one snapshot, not
  a guarantee. Never offer `claude-fable-*` (Cursor flags it NO ZDR); that note is Cursor-only.
- Nothing but the packet path goes on the provider command line. Diffs, questions, and transcripts
  go into `packet.md`. The salvage turn's wrap-up message goes in `wrap-up.md` the same way.
- Truncation (diff or transcript over the configured byte cap) is always reported in the packet,
  never silent.
- The lineage rule (avoid `claude-*`) stops at `research`, which judges nothing Claude wrote. The
  `claude-fable-*` exclusion does not stop there: it is about prompt retention, not lineage.
- `webAccess` and `webNote` on a `PROVIDERS` entry are measurements, not policy. `research` runs on
  whatever provider its job names; a `restricted` rating narrows what it can do, never whether it
  runs. Re-measure after a CLI upgrade.
- The budget unit is the model call, not the tool call: one turn can issue many parallel tool
  calls, and a review's should-fix findings outside the diff were first opened at tool calls 19
  and 44 but model calls 9 and 10. A stop is followed by one wrap-up turn in the same session,
  inside the same `timeoutSeconds`, and is marked `doNotRerun`. There is no wrap-up when the
  answer already arrived before the stop landed, or when the run outlived the whole timeout. Only turns that call
  tools count: the answering turn has a model-call id and usage event of its own, and counting it
  stopped runs mid-answer. Measured 2026-11-28: a resume keeps every finished turn but not the one
  in flight when SIGINT landed, and streamed usage likewise never covers that in-flight call, so a
  stopped run's `usage` is a floor.
- Lock files, snapshots and other generated files are left out of a review diff (`generatedFiles`)
  and named in the packet with their size, never dropped silently.
- `research --scratch` builds its workspace under the system temp dir, `git init` plus one empty
  commit so the fingerprint guard has a HEAD to compare against, and removes it on every exit path
  including signals. Never put it inside the repo.
