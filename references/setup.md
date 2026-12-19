# setup — first run, and changing models

The procedure `SKILL.md` sends you here for. Follow it in order; don't improvise from memory.

Commands below need two real paths filled in:

`EXTERNAL_ADVISOR_HOME="<state dir>" node "<plugin dir>/run.mjs" <verb>`

**Take both from `SKILL.md`'s "Where the runner lives" section, which you have already read.**
They are not filled in here. Claude Code substitutes `${CLAUDE_PLUGIN_ROOT}` and
`${CLAUDE_PLUGIN_DATA}` into skill text, but this file reaches you through the Read tool, which
returns it byte for byte — measured, not assumed. A placeholder written here would arrive
literally and expand to an empty string.

Keep the double quotes: either path can contain a space.

Run this before the first use, and whenever the user wants a different model:

```bash
EXTERNAL_ADVISOR_HOME="<state dir>" node "<plugin dir>/run.mjs" doctor
```

It returns JSON with `stateRoot`, `configPath`, `configExists`, `config`, `configErrors`, and a
`providers` map. Every provider entry has `bin`, `authenticated`, `readOnly`, `readOnlyStrength`,
`webAccess`, `webNote`, `modelCount`, `models`, `modelLabels` and `warnings`. Drive the rest
interactively rather than making the user edit JSON:

1. **Read `configErrors` first.** A non-empty list means the config on disk is stale or wrong.
   Each string says what to fix. Rewrite the config from the picks below rather than patching it.
2. **Binary missing** — the provider entry carries `installHint`. Cursor's hint is a single curl
   command, so offer to run it. Codex's hint holds two commands: a `brew` one, and an `npm`
   alternative in brackets — offer the first only, since the whole string fails as a command.
   Antigravity's hint is a docs page, not a command at all, so the user installs it themselves.
   Claude Code's hint is a single `npm` command. One working provider is enough, so don't push the
   user to install the others.
3. **Not signed in** — the entry carries `thenRun`. Every login opens a browser, so they have
   to be the user's to run. Tell them to type `! cursor-agent login`, `! agy`, `! codex login` or
   `! claude auth login` in the session. The `!` prefix runs a shell command there.
   - On `claude`, a sign-in kept in Claude Code's settings file (`apiKeyHelper`, or a token under
     `env`) is not supported. The advisor ignores settings files on purpose, so it shows as not
     signed in. The user can sign in with `claude auth login`, or pick another provider.
   - **An `error` with no `thenRun` and no `installHint` is not about signing in.** Relay it as given,
     don't send the user to sign in, and don't offer that provider below. `claude` has three: its
     sign-in could not be checked, its model list could not be read, or the account's model ids are
     not supported, as on Amazon Bedrock.
4. **Show every `warnings` string verbatim.** Do not paraphrase. `agy` warns when its global
   `toolPermission` setting is `always-proceed`, which means it auto-approves tool calls in
   headless runs, leaving plan mode as the only guard.
   When the setting cannot be read at all the warning is
   `could not read agy toolPermission; check ~/.gemini/antigravity-cli/settings.json`.
   Treat that as unknown, not as safe.
5. **Pick a provider and a model, per job.** Ask through the question UI: `review`, then `advise`,
   then `consult`, then `research`.
   - **Look for picks from the old skill install first.** Before this plugin, the tool was a skill
     that kept `config.json` next to its own files, where this plugin never reads it. Look for one
     in `~/.claude/skills/external-advisor/`, and in `.agents/skills/external-advisor/` or
     `.claude/skills/external-advisor/` under the repository root (in a git worktree, check the
     main checkout's copies too). The old shape has a top-level `provider` key and bare model ids.
     Convert it:
     - each `models.<job>` with no `/` becomes `"<provider>/<id>"`, taking the old `provider`
       value, or `cursor` when the file has none;
     - `sandbox: "enabled"` becomes `true` and `"disabled"` becomes `false`; a boolean stays;
     - `timeoutSeconds`, `keepRuns`, `maxDiffBytes` and `maxAdviseBytes` copy over unchanged;
     - `provider`, `modelLabels` and any other key are dropped. Step 7's `sync-labels` rebuilds
       the labels.

     Keep a converted pick only when its provider is installed and signed in, and the model is
     still in that provider's live `models` list from `doctor`. Offer the kept picks in one
     question, as the recommended option, naming each one. Ask the jobs that are left the usual
     way below: `research` always, since the old skill had no such job, plus any job whose pick
     was not kept or that the user wants to change. If two old configs disagree, show both and
     let the user choose.
   - If more than one provider is installed and authenticated, ask **which provider first**, then
     the model. If only one is, go straight to the model.
   - **`claude` alone is enough for all four jobs**, when `doctor` shows no `error` for it. If it is
     the only one, say once that another company's model gives a more independent review, then move on.
   - **Recommend a non-Claude model for `review`, `consult` and `advise`** when one is available.
     On any provider, `claude-*` models share Claude's blind spots. A Claude pick is still fine if
     the user wants it.
   - **For `advise`, when a non-Claude provider is signed in, skip the provider question.** Ask one
     question with these options:
     - the newest non-Claude model of each signed-in non-Claude provider, one per provider;
     - the newest Fable on `claude`, if `claude` is signed in and its live list has one. Its draw is
       strength: it can check work a smaller Claude model did.

     If there is room left, add from the usual mix below, up to four options. Recommend the newest
     non-Claude model of the provider that `review` uses. If that provider is `claude`, or is not
     signed in, use the first signed-in one of `codex`, `cursor`, `agy` instead.
   - **Before the user picks Fable for any job, say two things.** On some plans it bills usage
     credits, and these runs do not ask first. Anthropic keeps Fable prompts for 30 days. Say them
     before the first question that offers Fable, or inside it, and never after the answer.
   - **Never offer `claude-fable-*` on `cursor` or `agy`**, for any job. Cursor flags it NO ZDR,
     meaning prompts are retained.
   - 200+ model ids is not a menu. Offer 3-4 curated options per job.
   - **Recommend the newest model at `high` effort, not its highest tier.** The tiers above
     `high` (`max`, `xhigh`, `ultra`) cost much more per run, for small or mixed gains, and they
     make runs slower and more likely to hit the timeout. Offer one of them only when the user
     asks for the strongest setting. Newest means the highest version number in the live list. Ignore tier names: a 3.8 Flash beats a 3.1 Pro, and Sol
     5.6 beats Codex 5.3. A name like "Pro" or "Codex" says nothing about quality.
     Claude is the exception, because its families differ in strength: Fable, then Opus, then
     Sonnet, then Haiku. Compare Claude version numbers inside one family only.
   - **When the pick is on `claude`, the job decides which model to recommend:**
     - **`advise`: the newest Fable, at `high`.** Offer the newest Opus as the cheaper option. Most people
       already work in Opus, so an Opus advisor is the same model checking itself. This is for when no
       non-Claude provider is signed in, or the user asked for Claude. Otherwise the `advise` rule
       above decides, and Fable is only offered.
     - **`review`, `consult` and `research`: the newest Opus, at `high`.** Offer the newest Fable as
       the stronger option, because it may cost extra.
     - **No Fable in the live list:** recommend the newest Opus for `advise` too.
   - **On `codex` the offered ids usually end in `:<effort>`**, like `gpt-5.6-terra:xhigh`. That
     suffix is the reasoning effort, and `doctor` lists one entry per model-and-effort pair. A
     model that offers no efforts is listed bare, with no suffix; that id is fine as-is and runs
     at codex's default effort. The rule above then means picking `high`, or the nearest tier
     below the top one when the live list has no `high` for that model. The tiers are not the same on every model: as of 2026-09-06
     `gpt-5.6-terra` listed an `ultra` tier the others did not. Read the live list, not this
     sentence.
   - **On `claude` the ids end in `:<effort>` too**, like `claude-fable-5-2:high`. Copy them from the
     live list. Only full ids work; a short name like `fable` is refused.
   - **On `agy` the effort is part of the model id**, like `gemini-4-neon-high`. Pick the id with
     the effort you want. agy's `--effort` flag is not needed, and it is refused next to an id
     that already carries an effort (measured on agy 1.5.19, 2026-11-29).
   - **Sort the options newest first.** After the recommended one, offer one cheaper or faster
     option and one from a different lineage, when there is one.
   - **The question text explains what that job does**, in plain words. Most people do not
     remember the difference between advise and consult.
   - **Every option names its provider and says why you would pick it**: how new it is, lineage
     (is it unlike Claude?), speed, context size, track record on this repo. "agy /
     gemini-3.8-flash-high — newest Gemini, large context, different lineage from Claude" beats
     a bare model id every time.
   - Offer "same as advise" as a `consult` option; they are usually the same job. That does not
     change which model is recommended for `consult`. Mark the current value so a no-op answer is
     easy.
   - For `research`, show the provider's `webAccess` and `webNote` from `doctor` in the option
     text. `restricted` means that provider's web reach was measured to be limited, so treat web
     lookups there as unreliable; the limit differs per provider, and its `webNote` is the record
     of what was measured. Any provider can still digest a codebase. Nobody can guess that from a
     model id.
   - The lineage rule does not apply to `research`: it is not a judgement of Claude's work, so
     `claude-*` models are a legitimate pick there. The Fable ban on `cursor` and `agy` still
     applies to `research`, because it is about prompt retention, not lineage.
   - Say once, in plain words, how the four read-only guards differ: **on codex two write routes
     were tried and each was blocked, the patch tool by the CLI and a shell write by the
     operating-system sandbox; Cursor refuses a write at the tool level; claude is given no write or
     shell tool at all; agy is only told not to write, and the fingerprint guard catches it if it
     does.**
   - If this session has a built-in `advisor` tool, suggest `/advisor off`. Otherwise "ask the
     advisor" keeps meaning that one, and the user may pay for two advisors.
6. **Tell them what `advise` sends**, before their first use. This is not optional for someone who
   didn't build the tool. `advise` auto-forwards a distilled copy of the whole session - including
   tool output that happened to pass through it, such as ticket contents, log queries or internal
   search results - to the model vendor behind the provider you picked. On `cursor` that is
   Cursor's model providers. On `agy` that is Google, and agy also keeps a full copy of every
   conversation under `~/.gemini/antigravity-cli/`, outside this plugin's control. On `codex` that
   is OpenAI, and codex likewise keeps a full copy of every session under `~/.codex/sessions/`.
   The runner also passes `--ignore-user-config` there, so the user's own codex MCP servers do not
   spawn during a run; that is not a full seal, because global skills under `~/.agents` and
   `~/.codex/plugins` are still read. On `claude` that is Anthropic, and Claude Code keeps a local
   copy under `~/.claude/projects/`.
   A copy is kept under the plugin's own `runs/` directory too. It triggers on phrases as ordinary
   as "am I missing something". Say it plainly once. `review`, `consult` and `research` forward no
   transcript, only the packet, so those are the modes for when session contents matter - but note
   every mode gives the model the repository as its workspace by default, so it reads repository
   files in all of them. `research --scratch` is the one exception, and so the most private of the
   four: it hands over an empty throwaway directory instead of the repository. Not nothing, though:
   the model is still handed the run directory, whose path sits under the plugin's state
   directory, inside the user's home, so it carries their username as well as the repository's
   name - and on `agy` and `codex` the workspace is only the process working directory, so nothing
   stops a read outside it. On `claude`, a `research` run reads only the folder it starts in and the
   session's own run folders. The other jobs also read the rest of the repository, unless its top is
   the user's home folder or above it.
7. Write their picks into the config (`doctor` reports its exact path as `configPath`) as
   `"models": {"review": "<provider>/<model>", ...}`, then run
   `EXTERNAL_ADVISOR_HOME="<state dir>" node "<plugin dir>/run.mjs" sync-labels`,
   then one small `review --base HEAD~1` so they see it working
   (a bare `review` on a clean tree has no diff and errors out).
   If step 5 found an old config, offer to delete the old `config.json` and `runs/` now that the
   new config is written, and ask before deleting anything. If that folder still holds a
   `SKILL.md`, the old skill is still installed there. A same-named skill under `~/.claude/skills/`
   stops this plugin's skill from loading, so recommend removing it. Inside a repository that is a
   change to tracked files, so tell the user rather than deleting it.
8. **Ask about automatic mode**, in two cases only:
   - this is a first setup, meaning `configExists` was false in the `doctor` output you started from;
   - the user asked to turn automatic mode on.

   In any other case, such as a model change, skip this step. The user may have said No before. If
   `claude plugin list` already shows `external-advisor-auto` as enabled, say it is on and don't ask.

   **Say these first**, the ones that apply:
   - What is sent includes tool output that passed through the chat. Step 6 is the full version.
   - If `advise` is set to Fable: on some plans it bills usage credits, and these runs do not ask
     first. Anthropic keeps Fable prompts for 30 days.
   - If this session has a built-in `advisor` tool: automatic mode leaves the work to that one until
     it is off.

   **Then ask** through the question UI: "Should Claude ask the advisor by itself at key moments?"
   - The question text says what Yes means. On longer tasks, Claude runs `advise` by itself. Each run
     takes minutes, uses quota, and sends the short version of the chat to the provider picked for
     `advise`, without asking each time.
   - **No is the first option and the default.** Never recommend Yes.

   **Then act on the answer:**
   - **Yes:** run `claude plugin install external-advisor-auto@alphainfinitus`. It works from the next
     session. It is a separate small plugin that only prints a reminder when a session starts, so
     Claude can still forget to ask.
   - **No:** install nothing.
