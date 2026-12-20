# external-advisor

A Claude Code plugin that gets a second opinion from another AI model, such as GPT, Gemini, Grok or Composer, or from a stronger Claude.
For most people Claude Code alone is enough (see [Install](#install)). The [Cursor](https://cursor.com/docs/cli/overview), [Antigravity](https://antigravity.google/docs/cli) and [Codex](https://github.com/openai/codex) CLIs are optional.

**Why:** there are two reasons to ask.

- **A different model.** Claude reviewing Claude's work shares Claude's blind spots. Another company's model has different ones.
- **A stronger model.** For example, Fable can check work that Opus did.

Either way, the advisor never saw Claude's private reasoning, so it has no reason to be convinced by it.

https://github.com/user-attachments/assets/174b0963-3ea3-4bc3-879c-5e68ace08b8b

## What it does

Four modes. Claude picks one from how you ask.

| Mode | What you get | What the advisor sees |
|---|---|---|
| `advise` | A critique of the work Claude just did | Your current session |
| `review` | A fresh-eyes review of a diff, branch or GitHub PR | The diff and the repo, not your chat |
| `consult` | An answer to a question | Your question, plus the repo |
| `research` | Findings with sources and exact quotes | The web, or files in the repo |

Each mode can use its own provider and model.

## Install

You need:

- [Claude Code](https://claude.com/claude-code), signed in. It can be the advisor too, so most people need nothing else. Two setups can't use Claude as the advisor, and need one of the CLIs below:
  - your sign-in is kept in Claude Code's settings file (`apiKeyHelper`, or a token under `env`). The advisor ignores settings files on purpose.
  - your account's model ids don't start with `claude-`, as on Amazon Bedrock.
- Node, any recent version
- Optional, for models from other companies, any of these:
  - [Cursor CLI](https://cursor.com/docs/cli/overview), with a Cursor subscription
  - [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`), with a Google sign-in
  - [Codex CLI](https://github.com/openai/codex) (`codex`), with an OpenAI or ChatGPT sign-in
- `gh` (the GitHub CLI), only for reviewing PRs

Then:

1. Add the plugin. In Claude Code, run:

   ```
   /plugin marketplace add alphainfinitus/claude-code-external-advisor
   /plugin install external-advisor@alphainfinitus
   ```

2. Optional: install another provider CLI and sign in. Another company's model gives a more independent review.

   ```bash
   # Cursor
   curl https://cursor.com/install -fsS | bash
   cursor-agent login

   # Antigravity: install from https://antigravity.google/docs/cli, then run this to sign in
   agy

   # Codex
   brew install codex          # or: npm install -g @openai/codex
   codex login
   ```

3. In Claude Code, say:

   ```
   set up the external advisor
   ```

   It checks your install, asks you to pick a model for each mode, and saves your choices.

## Use it

Ask in plain words. Claude picks the mode.

```
review PR 1234 with the external advisor
sanity-check my approach, use external-advisor
what would GPT say about this design?
ask Fable to check my plan, use external-advisor
review this diff using grok
research what changed in the Antigravity CLI this month
```

- Name a model in your request to use it for that one run.
- Say `change the external advisor models` to change the defaults.

**Automatic mode** is off by default. With it on, Claude asks the advisor by itself at key moments of longer tasks.
Each run takes minutes, uses quota, and sends a short version of your chat to your chosen provider without asking each time.
Say `turn on automatic mode for the external advisor` to start it, and `turn off automatic mode for the external advisor` to stop it.

## Limits

- The advisor runs read-only, using its own CLI's guard. That is not a security boundary.
- Some advisors can use the web. Text hidden in code someone else wrote could trick one into sending project content to a website. A Claude advisor can use the web only for `research`, so there the risk is a `research` run that reads your project, and its follow-ups. Adding `--scratch` avoids it, because the advisor then sees no project. Other providers have their own web access, which this plugin does not limit.
- A Claude advisor can't change files or run commands, and it reads only your project (or the PR's copy) and its own run folders. If you start in a subfolder:
  - `review`, `advise` and `consult` can read the whole repository, unless its top is your home folder or a folder above it.
  - `research` reads only that subfolder, because it also has the web. Follow-ups that can use the web stay in that subfolder too. Start it at the top of the repository to cover everything.
- A Claude advisor refuses `research` in your home folder or a folder above it. Start it in your project's folder, or add `--scratch`.
- The plugin checks your repo before and after each run. If any file changed, the run fails, even if you made the change.
- Runs usually take 2 to 10 minutes.
- Usage bills your own account. Claude runs count against your Claude plan, and on some plans Fable bills usage credits without asking first.
- The cost is mostly the advisor's own back-and-forth: every model call re-sends everything it has read so far. On Claude, Cursor and Antigravity each run is capped at a number of model calls (12 for a review), then asked for its answer. Codex has no cap yet.
- Claude runs do not load your plugins, hooks, MCP servers or `CLAUDE.md`. One exception: hooks set by a company admin ("managed" settings) still run.
- On macOS, Cursor and Antigravity run in their own home folder by default, so your own skills, plugins, hooks, rules and MCP servers are not loaded there. `"isolateProviderHome": false` in the config turns that off. If the isolated home can't be set up, or sign-in fails there, the run uses your normal setup and says so in `warnings`.

## License

MIT.
