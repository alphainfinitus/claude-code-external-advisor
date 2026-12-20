#!/usr/bin/env node
/**
 * external-advisor runner.
 *
 * Invokes another coding-agent CLI (cursor-agent, agy, codex or claude) in its read-only mode and
 * returns a normalized JSON envelope on stdout. Provider-specific argv lives in PROVIDERS so another
 * CLI (gemini, say) can be added without touching run/guard/persistence logic.
 *
 * Usage:
 *   node run.mjs review  [--repo P] [--pr N] [--base REF] [--task STR] [--model M] [--timeout S]
 *   node run.mjs consult  --packet FILE [--repo P] [--model M] [--timeout S]
 *   node run.mjs research --question STR | --packet FILE [--repo P] [--scratch] [--model M] [--timeout S]
 *   node run.mjs advise   [--question STR] [--context FILE] [--repo P] [--model M] [--timeout S]
 *   node run.mjs resume   --session ID --message STR [--repo P] [--model M]
 *   node run.mjs sync-labels
 *   node run.mjs doctor
 *   node run.mjs models  [--provider P]
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

// State lives in the plugin's own data directory, handed to us as EXTERNAL_ADVISOR_HOME by
// SKILL.md and references/setup.md, which read it from ${CLAUDE_PLUGIN_DATA}. That directory sits
// outside any repository, so run artifacts never reach `git status --exclude-standard` and cannot
// trip our own write guard. CLAUDE_PLUGIN_DATA is NOT readable here - Claude Code substitutes it
// into skill text, it does not export it - so do not add an env fallback for it. Measured: a Bash
// subprocess sees it unset even when that plugin's own skill triggered the call.
let ROOT;
let RUNS;
let CONFIG_PATH;

function resolveRoots() {
  const given = process.env.EXTERNAL_ADVISOR_HOME;
  // Set but empty is a typo, not a request for the default. SKILL.md passes the data directory
  // through bash, and bash expands an unsubstituted ${CLAUDE_PLUGIN_DATA} to "". Falling back
  // then would write config.json and runs/ into the plugin's install directory, which is
  // version-scoped and replaced wholesale on the next update, so the model picks would vanish
  // with no sign that anything went wrong. Unset is a different case and still falls back: that
  // is what lets `node run.mjs` work from a checkout.
  if (given !== undefined && given.trim() === '') {
    fail(
      'EXTERNAL_ADVISOR_HOME is set but empty. Set it to the plugin data directory, or unset it to use the directory run.mjs lives in.',
    );
  }
  // A relative value resolves beneath the process working directory, so the same command run from
  // two places silently uses two different states and `doctor` reports a stateRoot that cannot be
  // resolved on its own. Calling resolve() here would keep that cwd-dependence and only hide it
  // behind an absolute-looking path, so an ambiguous value is refused instead.
  if (given !== undefined && !isAbsolute(given)) {
    fail(
      `EXTERNAL_ADVISOR_HOME must be an absolute path; got "${given}". A relative path would resolve against whatever directory you happen to run from.`,
    );
  }
  ROOT = given || PLUGIN_DIR;
  RUNS = join(ROOT, 'runs');
  CONFIG_PATH = join(ROOT, 'config.json');
  // Run directories are created with `recursive: true`, but `sync-labels` writes config.json with
  // a bare writeFileSync. On a plugin data directory that has never been written to, that is an
  // ENOENT before anything prints. Cheaper to guarantee the directory than to special-case it.
  // A failure here is swallowed on purpose: this runs before verb dispatch, so throwing took
  // doctor - the verb whose job is to explain a broken setup - down with the setup it was asked
  // about. The verbs that really need to write still fail, from the write itself.
  try {
    mkdirSync(ROOT, { recursive: true });
  } catch {
    // Reported later by whatever tries to write, with the path it was actually writing.
  }
}

const DEFAULT_CONFIG = {
  timeoutSeconds: 900,
  keepRuns: 20,
  sandbox: true,
  maxDiffBytes: 400000,
  maxAdviseBytes: 160000,
  // Model calls a run may make before it is stopped and asked for its answer. Each call re-sends
  // everything read so far, so cost grows with the square of this. Review's 12 kept every
  // should-fix finding in the recorded history (the latest one surfaced at call 10); the others
  // judge a briefing rather than a whole change, so they get less.
  maxModelCalls: { review: 12, consult: 8, advise: 8, research: 15, resume: 8 },
  // Run the provider under a home directory of its own, so it does not load the user's Claude
  // Code skills, plugins, hooks, rules and MCP servers into every model call.
  isolateProviderHome: true,
};

/**
 * The reasoning tiers codex offered on 2026-09-06, as a snapshot. `doctor` reads the live
 * catalogue, so if codex adds a tier, doctor will offer it and this will refuse it - loudly,
 * which is the safe direction. Extend this list when that happens.
 */
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * Splits a codex model id into `{id, effort, error}`. A codex model half may carry a trailing
 * `:<effort>`, e.g. gpt-5.6-terra:xhigh, because codex takes the reasoning level as a config
 * override rather than a flag. Split on the LAST colon so a slug containing one keeps it.
 *
 * An unrecognised suffix comes back as `error` rather than being sent: an unknown value does not
 * fail codex, it warns and answers on a fallback model, which reads as a confident answer from a
 * model nobody picked.
 *
 * One helper, two callers - codex's `validateModel` and its `buildArgs` - so the parsing rule
 * lives in one place. `validateModel` is what runs first; `buildArgs` is defence in depth.
 */
function splitCodexEffort(model) {
  const raw = model || '';
  const cut = raw.lastIndexOf(':');
  // `> 0`, not `>= 0`: an id that is nothing but a suffix (":xhigh") skips the split and reaches
  // codex whole as -m, which fails closed on an error item. `>= 0` would strip it to an empty id,
  // drop -m, and silently answer on codex's own default model.
  if (cut <= 0) return { id: raw, effort: '', error: null };
  const suffix = raw.slice(cut + 1);
  if (!CODEX_EFFORTS.includes(suffix)) {
    return {
      id: raw,
      effort: '',
      error: `unknown codex reasoning effort "${suffix}" in model "${raw}"; valid efforts are ${CODEX_EFFORTS.join(', ')}`,
    };
  }
  return { id: raw.slice(0, cut), effort: suffix, error: null };
}

/** The levels `claude --effort` takes, as `claude --help` lists them on Claude Code 2.1.353. */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Splits a claude model id into `{id, effort, error}`, the same shape as splitCodexEffort:
 * claude-fable-5-2:high, with the effort optional. Only full ids pass. A short name like "fable"
 * moves to a new model on its own, so nobody could tell whether the model that answered is the one
 * that was asked for.
 */
function splitClaudeEffort(model) {
  const raw = model || '';
  const cut = raw.lastIndexOf(':');
  const id = cut < 0 ? raw : raw.slice(0, cut);
  const effort = cut < 0 ? '' : raw.slice(cut + 1);
  let error = null;
  if (!id.startsWith('claude-')) {
    error = `claude models need the full id starting with "claude-", like claude-fable-5-2; got "${raw}"`;
  } else if (cut >= 0 && !CLAUDE_EFFORTS.includes(effort)) {
    error = `unknown claude effort "${effort}" in model "${raw}"; valid efforts are ${CLAUDE_EFFORTS.join(', ')}`;
  }
  return error ? { id: raw, effort: '', error } : { id, effort, error };
}

/**
 * The human sentence inside a codex error. `turn.failed` and the top-level `error` event carry the
 * API's own JSON response as a STRING, so the readable part - "The 'gpt-6-astra' model is not
 * supported when using Codex with a ChatGPT account." - sits two levels in. Reported raw it is a
 * wall of escaped JSON nobody reads. Anything that does not unwrap is passed through unchanged.
 */
function codexErrorText(message) {
  const raw = String(message == null ? '' : message).trim();
  if (!raw) return 'codex reported an error with no message';
  try {
    const o = JSON.parse(raw);
    const inner = o && o.error && o.error.message;
    if (typeof inner === 'string' && inner.trim()) return inner.trim();
    if (typeof o === 'string' && o.trim()) return o.trim();
  } catch {
    // Not JSON. That is the common case and the string is already the message.
  }
  return raw;
}

/**
 * agy's own deadline: a minute under the hard kill, or an eighth under it for short runs. It lands
 * after the soft deadline in invoke() (a quarter, at most two minutes, under the hard kill) for
 * any timeout of 5s or more: agy's deadline returns an empty answer, while the soft deadline gets
 * a wrap-up turn. Below 5s there is no whole second between the two.
 */
function agyPrintTimeout(timeoutSeconds) {
  return Math.max(1, Math.floor(timeoutSeconds - Math.min(60, timeoutSeconds / 8)));
}

/**
 * Provider adapters. This table is the only place that knows a CLI's flags or output format.
 * `buildArgs` must produce a read-only invocation, and it returns the FULL argv including the
 * prompt, because the CLIs disagree about where the prompt goes. `web` is true when the job needs
 * the web. `alsoRead` lists more folders the model may need to read: the top of the repository when
 * wideTop() allows it, and on a resume the session's earlier run folders. Only claude reads
 * these two: the other CLIs get the same argv either way.
 * `readOnlyStrength` says how strong the read-only guard is: "dispatch" means the CLI refuses the
 * tool call or never offers the tool, "prompt" means the model is only told not to write.
 * `webAccess` says how much of the web that CLI reached when it was last tried: "full" means both
 * web search and URL fetch worked, "restricted" means at least one of them is limited or was never
 * proven, and `webNote` carries the detail with the date. Both are measurements of what the CLI did,
 * not vendor policy, so re-measure after a CLI upgrade. claude's note also states which jobs get the
 * web tools, which is this plugin's choice, so change it together with `web`. Both fields are
 * declared per CLI and never inferred, because `research` runs on whichever provider its job is
 * configured with and setup has to say what that CLI can reach before someone picks it.
 * `parse` returns the normalized {ok, text, sessionId, usage, error}, so nothing downstream knows
 * which CLI ran.
 * Five hooks are optional. `validateModel(model)` returns a user-facing error string, or null,
 * for a model id this CLI cannot run; it is checked before any run directory exists.
 * `auth(run)` returns {ok, raw} for CLIs that can answer "signed in?" more cheaply than
 * listModels; a provider without one uses listModels as its probe. Either may add `error` to a
 * failure that signing in would not fix. It then replaces "<bin> is not signed in" and the sign-in
 * hint. listModels adds `signedIn: true` when it knows the user is signed in all the same.
 * `otherModels(requested, answered)` takes the model asked for and the ids `watch` saw writing
 * messages, and returns {asked, others}: the requested id without its effort, and the answered ids
 * that are a different model.
 * `verifySession(requested, returned)` and `warnings(run)` are the other two. `watch(event, state)`,
 * `env`, `selfTimeout` and `homeIsolation` are described where cursor and agy define them.
 * Two optional flags. `resendModelOnResume` makes a resume that names no model ask again for the
 * one the session last ran on. Without it such a resume sends no model and the CLI keeps its own.
 * `confinesReads` says the CLI reads only its workspace and the folders it is given. The start folder
 * then decides what a run with the web can send out, so invoke() refuses the home folder for it, and
 * `resume` keeps a research follow-up in the folder the research read.
 */
const PROVIDERS = {
  cursor: {
    bin: 'cursor-agent',
    installHint: 'curl https://cursor.com/install -fsS | bash',
    loginHint: 'cursor-agent login  (opens a browser; the user must run this themselves)',
    readOnly: '--mode ask',
    readOnlyStrength: 'dispatch',
    webAccess: 'restricted',
    webNote:
      'URL fetch is dispatched then rejected per URL: cursor.com succeeded while example.com, github.com, docs.anthropic.com and raw.githubusercontent.com were all rejected, which looks like a vendor allow-list. Whether a web search tool exists at all was never measured.',
    // `--mode ask` is verified to refuse writes; `-p` alone still carries write and shell tools.
    // `--trust` is required or headless runs block on the workspace-trust prompt.
    buildArgs({ model, workspace, addDir, sandbox, resume, prompt }) {
      // stream-json, not json: json prints only at exit, so a run stopped or killed part-way left
      // no session id and no way to ask it for an answer. Its final `result` line has the same
      // shape as the json one, so parse() reads both.
      const a = ['-p', '--mode', 'ask', '--trust', '--output-format', 'stream-json'];
      if (workspace) a.push('--workspace', workspace);
      a.push('--sandbox', sandbox ? 'enabled' : 'disabled');
      if (model) a.push('--model', model);
      if (addDir) a.push('--add-dir', addDir);
      if (resume) a.push('--resume', resume);
      // cursor-agent takes the prompt as the last positional argument.
      if (prompt) a.push(prompt);
      return a;
    },
    // Also the auth probe: not logged in exits non-zero. Lines read `id - Label (current)`.
    async listModels(run) {
      const res = await run(['--list-models']);
      if (res.code !== 0) return { ok: false, models: [], raw: (res.stderr || res.stdout).trim() };
      const models = res.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.includes(' - '))
        .map((l) => [
          l.split(' - ')[0],
          l
            .split(' - ')
            .slice(1)
            .join(' - ')
            .replace(/\s*\(current\)$/, ''),
        ]);
      return { ok: true, models, raw: res.stdout };
    },
    // Reads one stream-json event for the budget watchdog. Measured on cursor-agent 2026.11.19:
    // every event carries session_id, and each `tool_call started` carries the model_call_id of
    // the model turn that issued it (parallel calls in one turn share it; their call_id is
    // `<index>_tool_<turn uuid>`, the fallback when model_call_id is missing). `keep` drops tool
    // and thinking events from what is stored, because tool results hold whole file contents.
    watch(o) {
      const started = o.type === 'tool_call' && o.subtype === 'started';
      const text =
        o.type === 'assistant' && o.message && Array.isArray(o.message.content)
          ? o.message.content.map((c) => (c && c.text) || '').join('')
          : null;
      // With CURSOR_EMIT_MODEL_CALL_USAGE=1 (see `env` below) every finished model call, including
      // a last one that calls no tools, emits `usage/model_call` with its own token counts; they
      // summed exactly to the run's `result` usage when measured on 2026-11-28.
      const usage = o.type === 'usage' && o.subtype === 'model_call' && o.usage ? o.usage : null;
      return {
        sessionId: o.session_id || null,
        toolCall: started,
        // Only turns that call tools count toward the budget: the last turn, which answers, has an
        // id and a usage event of its own, and counting it would stop a run while it answers.
        modelCallId: started ? o.model_call_id || String(o.call_id || '').replace(/^\d+_/, '') || null : null,
        usage,
        text,
        keep: o.type === 'system' || o.type === 'assistant' || o.type === 'result',
      };
    },
    // Undocumented, read from the 2026.11.19 bundle and measured: without it a stopped run reports
    // no usage for anything before the stop.
    env: { CURSOR_EMIT_MODEL_CALL_USAGE: '1' },
    // Homes resolved relative to HOME: ~/.claude skills and plugins, ~/.cursor rules, hooks and
    // mcp.json, cli-config.json. Off macOS the credential store was never located, so no isolation.
    homeIsolation: { platforms: ['darwin'], links: ['Library/Keychains'] },
    // Success emits one JSON object with type "result". Auth and model failures exit 1 with
    // plain text, so a parse failure is a real failure and the raw text is the only signal.
    parse(stdout) {
      const lines = stdout.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let o;
        try {
          o = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (o && o.type === 'result') {
          return {
            ok: !o.is_error,
            text: o.result,
            sessionId: o.session_id || null,
            usage: o.usage || null,
            error: o.is_error ? String(o.result || 'agent reported an error') : null,
          };
        }
      }
      return null;
    },
  },
  agy: {
    bin: 'agy',
    installHint: 'https://antigravity.google/docs/cli  (install the Antigravity CLI from its docs page)',
    loginHint: 'agy  (run it with no arguments; it opens the sign-in flow, so the user must run this themselves)',
    readOnly: '--mode plan',
    // Plan mode is a slash-command expansion, so it instructs the model rather than refusing a
    // tool call. It also does not survive a resume, which is why it is sent on every call.
    readOnlyStrength: 'prompt',
    webAccess: 'full',
    webNote:
      'search_web and read_url_content are both present and work in plan mode, re-measured on agy 1.1.27 on 2026-09-05. A chrome-devtools MCP browser was listed alongside them on agy 1.1.26 on 2026-09-04 and has not been re-measured since. On agy 1.5.19 on 2026-11-29, search_web worked in both the real and the isolated home; read_url_content was still advertised, but the model never called it: asked by name (once in each home), it fetched the page with curl through run_command instead. So URL fetch now rests on run_command, not on read_url_content.',
    selfTimeout: agyPrintTimeout,
    buildArgs({ model, addDir, timeoutSeconds, resume, prompt }) {
      // `-p` consumes the next token as the prompt, so the prompt must ride on `-p=` and come
      // first. Putting it last, after the other flags, exits 2 with "--mode" read as the prompt.
      // Workspace is the child process cwd; agy has no workspace flag. --print-timeout must come
      // from our timeout or agy's own 5-minute timer fires first. Plan mode does not persist
      // across a resume, so it is sent on every call, including this one.
      // stream-json, not json: json prints only at exit, so a stopped run gave the watchdog
      // nothing to count. Its final `result` event carries the json envelope, so parse() reads both.
      const a = [`-p=${prompt || ''}`, '--mode', 'plan', '--output-format', 'stream-json'];
      if (model) a.push('--model', model);
      // Below the runner's hard kill, so agy ends the run itself instead of being killed. Measured
      // on agy 1.5.19: it exits 3 with status ERROR, finished_reason "print_timeout" and an EMPTY
      // response, not a partial one. The soft deadline lands first so a wrap-up turn can answer;
      // `selfTimeout` below lets invoke() recognise a run that ended here anyway.
      a.push('--print-timeout', `${agyPrintTimeout(timeoutSeconds)}s`);
      if (addDir) a.push('--add-dir', addDir);
      // --continue picks the globally most recent conversation and is unsafe for a runner.
      if (resume) a.push('--conversation', resume);
      return a;
    },
    // `agy models` prints `id<TAB>label` per line. Not signed in: exit 1, empty stdout, the
    // reason on stderr. `-p` must not be used as an auth probe: it blocks on an OAuth prompt.
    async listModels(run) {
      const res = await run(['models']);
      if (res.code !== 0) return { ok: false, models: [], raw: (res.stderr || res.stdout).trim() };
      const models = res.stdout
        .split('\n')
        .map((l) => l.replace(/\r$/, ''))
        .filter((l) => l.trim())
        .map((l) => {
          const i = l.indexOf('\t');
          return i < 0 ? [l.trim(), l.trim()] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
        });
      return { ok: true, models, raw: res.stdout };
    },
    // Reads one stream-json event for the budget watchdog. Measured on agy 1.5.19 on 2026-11-29:
    // `init` and every `step_update` carry conversation_id. Each `agent_response` step that ends
    // (state DONE) is one model call with its own usage, and those summed exactly to the final
    // `result` usage. A `tool` step fires ACTIVE then DONE under one step_index and does not name
    // the response that issued it, so `s` (this run's scratch state) remembers the last response;
    // tool steps after one response share its id, which is how parallel calls count once. The
    // answer arrives as `text_delta` fragments, so they are joined per step. `result` usage is
    // cumulative across a resumed conversation, so only per-step usage is ever summed. `keep`
    // drops tool steps (their output holds whole files) and the delta fragments.
    watch(o, s) {
      const st = o.event === 'step_update' && o.step_update && typeof o.step_update === 'object' ? o.step_update : null;
      const res = o.event === 'result' && o.result && typeof o.result === 'object' ? o.result : null;
      const sessionId = o.conversation_id || (st && st.conversation_id) || (res && res.conversation_id) || null;
      if (!st) return { sessionId, keep: true };
      const idx = st.step_index;
      if (st.step_type === 'tool') {
        s.toolSteps = s.toolSteps || new Set();
        const first = !s.toolSteps.has(idx);
        s.toolSteps.add(idx);
        return {
          sessionId,
          toolCall: first,
          // Only turns that call tools count toward the budget: the answering response is never
          // followed by a tool step, so it never gets an id here.
          modelCallId: `agy-${s.lastResponse ?? 'pre'}`,
          keep: false,
        };
      }
      if (st.step_type === 'agent_response') {
        let text = null;
        if (typeof st.text_delta === 'string') {
          s.text = s.text || {};
          s.text[idx] = (s.text[idx] || '') + st.text_delta;
          text = s.text[idx];
        }
        const done = st.state === 'DONE';
        if (done) s.lastResponse = idx;
        return { sessionId, text, usage: done && st.usage ? st.usage : null, keep: done };
      }
      return { sessionId, keep: st.state === 'DONE' };
    },
    // Success ends with a `result` event; `--output-format json` prints the same envelope as one
    // top-level line, which is still read. Failures set status "ERROR" and an `error` string.
    parse(stdout) {
      const lines = stdout.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let o;
        try {
          o = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (o && o.event === 'result' && o.result && typeof o.result === 'object') o = o.result;
        if (!o || typeof o !== 'object' || !('status' in o)) continue;
        return {
          ok: o.status === 'SUCCESS',
          text: o.response,
          sessionId: o.conversation_id || null,
          usage: o.usage || null,
          error: o.error || null,
        };
      }
      return null;
    },
    // agy reads its plugins, skills, MCP servers and GEMINI.md from ~/.gemini; measured on agy
    // 1.5.19 on 2026-11-29 that was half of the first call (20,271 input tokens down to 10,261 on a
    // small repo). Sign-in moved between releases: 1.5.19 read it from the macOS keychain, and
    // 1.5.20 (an auto-update, same day) keeps it in antigravity-oauth-token, failing to save it back
    // to the keychain from another HOME. Without that link two of three isolated runs on 1.5.20
    // failed sign-in and fell back to the real home; with it alone, sign-in worked. Both are linked,
    // and a link whose target is missing is harmless. The settings.json link is load-bearing too: it
    // carries the user's toolPermission, and without it the default "request-review" made a
    // headless run call no tools at all and still report SUCCESS. A dangling link (no settings
    // file) falls back to the defaults without an error, as the real home would.
    homeIsolation: {
      platforms: ['darwin'],
      links: [
        'Library/Keychains',
        '.gemini/antigravity-cli/antigravity-oauth-token',
        '.gemini/antigravity-cli/settings.json',
      ],
    },
    // An unknown --conversation id prints a warning on stderr and silently starts a NEW
    // conversation with exit 0, so the returned id is the only reliable signal.
    verifySession(requested, returned) {
      return returned === requested;
    },
    // The global toolPermission setting decides whether headless runs auto-approve tools.
    // Readable without an agent turn via the /config slash command. The caller must only run
    // this once listModels reported signed in: on a signed-out agy, `-p` blocks for 60 seconds
    // on the sign-in prompt.
    async warnings(run) {
      // Never return nothing on failure: a silent null is indistinguishable from "the setting is
      // safe", so the first agy release that moves the setting would delete this warning.
      const unreadable = 'could not read agy toolPermission; check ~/.gemini/antigravity-cli/settings.json';
      const res = await run(['-p=/config', '--output-format', 'json']);
      if (res.code !== 0) return unreadable;
      try {
        const lines = res.stdout.trim().split('\n').filter(Boolean);
        // The setting is nested at command.data.config, not command.data.
        const data = JSON.parse(lines[lines.length - 1]).command.data.config;
        if (!data) return unreadable;
        if (data.toolPermission === 'always-proceed') {
          return 'toolPermission is "always-proceed": agy will auto-approve tool calls in headless runs; plan mode is the only guard';
        }
      } catch {
        return unreadable;
      }
      return null;
    },
  },
  codex: {
    bin: 'codex',
    installHint: 'brew install codex   (or: npm install -g @openai/codex)',
    loginHint: 'codex login  (opens a browser; the user must run this themselves)',
    readOnly: '-s read-only',
    // Stronger than cursor's, which only refuses at tool dispatch: on codex-cli 0.153.4, measured
    // 2026-09-06, `-s read-only` is an OS sandbox AND a tool-router refusal. apply_patch came back
    // "patch rejected: writing is blocked by read-only sandbox" and a shell `echo hi > FILE` came
    // back "operation not permitted" from Seatbelt. Neither route created a file. The enum has no
    // value above "dispatch", so that is what this records.
    readOnlyStrength: 'dispatch',
    webAccess: 'full',
    webNote:
      'The native web__run tool is on by default and did both a web search and a fetch of https://example.com under -s read-only, measured on codex-cli 0.153.4 on 2026-09-06. Whether a plain shell curl has network under read-only was not measured.',
    // Refuses a bad reasoning suffix before invoke() writes anything. buildArgs checks it again,
    // but that runs after the packet is on disk.
    validateModel(model) {
      return splitCodexEffort(model).error;
    },
    buildArgs({ model, workspace, resume, prompt }) {
      // Defence in depth: validateModel already refused this, at a point where nothing had been
      // written yet. Reaching fail() here means a caller skipped the pre-flight check.
      const { id, effort, error } = splitCodexEffort(model);
      if (error) fail(error);
      // codex parses a `-c` value as TOML, so the inner double quotes are the string delimiters
      // it strips, not data. Node spawns no shell to add them, so they have to sit inside the
      // single argv element. A future override wanting a number or a bool must go unquoted.
      const reasoning = effort ? ['-c', `model_reasoning_effort="${effort}"`] : [];
      // `exec resume` rejects -s, -C and --add-dir, so the sandbox has to ride on -c there. The
      // flags below are ones it does take - --json, --all, --ignore-user-config and
      // --skip-git-repo-check every time, and -m only when the caller named a model, because a
      // plain resume keeps the session's own. Read `codex exec resume --help` before deleting one.
      // Verified from that --help and empirically on codex-cli 0.153.4, 2026-09-06.
      // Read-only does survive a resume on its own (verified on 0.153.4); this re-sends it anyway.
      // --all is what finds a thread started from a different cwd, and `review --pr` deletes its
      // worktree, so a later resume never runs from the directory the thread began in.
      // --ignore-user-config stops the user's own MCP servers from spawning; it is not accepted by
      // `login status` or `debug models`. --skip-git-repo-check is belt and braces: every
      // workspace here is already a repository - invoke() refuses to run outside one, preparePr()
      // checks out a worktree, `research --scratch` does git init plus one empty commit - but a
      // linked worktree carries `.git` as a FILE rather than a directory, and whether codex's repo
      // check accepts that was never measured.
      const a = resume
        ? ['exec', 'resume', resume, '--all', '--json', '--ignore-user-config', '-c', 'sandbox_mode="read-only"']
        : ['exec', '--json', '-s', 'read-only', '--ignore-user-config'];
      a.push('--skip-git-repo-check');
      // Workspace is codex's cwd anyway; -C states it so a later change of spawn cwd cannot move
      // the run. addDir is deliberately ignored: on codex --add-dir means "additionally WRITABLE",
      // the opposite of what cursor and agy use it for, and it is not needed either, because codex
      // reads outside its cwd freely. The `sandbox` config flag is ignored too, the way agy ignores it.
      if (!resume && workspace) a.push('-C', workspace);
      if (id) a.push('-m', id);
      a.push(...reasoning);
      // codex exec takes the prompt as the last positional argument.
      if (prompt) a.push(prompt);
      return a;
    },
    // `login status` exits 0 signed in, 1 signed out. About a second, no model turn, no catalogue
    // request - which is why codex defines this hook at all: a run only needs the yes/no, and
    // listModels would fetch a quarter of a megabyte to answer it. It matters that the run asks:
    // a signed-out `codex exec` retries 401 against wss://api.openai.com in a loop instead of
    // exiting. Does not accept --ignore-user-config.
    async auth(run) {
      const res = await run(['login', 'status']);
      return { ok: res.code === 0, raw: (res.stdout || res.stderr).trim() };
    },
    // Two calls, because `debug models` cannot be the auth probe: signed out it still exits 0 and
    // returns a different bundled catalogue, so it would report a list of models nobody can run.
    // The probe is the same `auth` hook a run uses, not a second copy of it. `doctor` and the
    // `models` verb call listModels directly and rely on it probing. Neither subcommand accepts
    // --ignore-user-config.
    async listModels(run) {
      const signedIn = await this.auth(run);
      if (!signedIn.ok) return { ok: false, models: [], raw: signedIn.raw };
      const res = await run(['debug', 'models']);
      if (res.code !== 0) return { ok: false, models: [], raw: (res.stdout || res.stderr).trim() };
      let doc;
      try {
        doc = JSON.parse(res.stdout);
      } catch {
        return { ok: false, models: [], raw: res.stdout.trim() };
      }
      const models = [];
      for (const m of (doc && doc.models) || []) {
        if (!m || !m.slug || m.visibility === 'hide') continue;
        const label = m.display_name || m.slug;
        const levels = (m.supported_reasoning_levels || []).map((l) => l && l.effort).filter(Boolean);
        // One id per model x effort, and never the bare slug: a bare id runs at codex's own
        // default effort, so setup could offer "the model you asked for" at a level nobody chose.
        // A model that lists no levels has nothing to choose, so it keeps its bare slug.
        if (!levels.length) models.push([m.slug, label]);
        else for (const e of levels) models.push([`${m.slug}:${e}`, `${label} (${e})`]);
      }
      // `raw` is summarised, not verbatim: each catalogue entry carries the model's full system
      // prompt, so the real stdout is a quarter of a megabyte. cursor and agy print a line
      // per model, and `raw` on success is only ever read by a human, so match them.
      const raw = models.map(([id, label]) => `${id}\t${label}`).join('\n');
      return { ok: true, models, raw };
    },
    // --json prints one JSON event per line. Unparseable lines are skipped, as on every provider.
    parse(stdout) {
      let sawObject = false;
      let sessionId = null;
      let usage = null;
      let error = null;
      let fatal = null;
      const texts = [];
      for (const line of stdout.split('\n')) {
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (!o || typeof o !== 'object') continue;
        sawObject = true;
        if (o.type === 'thread.started' && o.thread_id) sessionId = o.thread_id;
        else if (o.type === 'turn.completed' && o.usage) usage = o.usage;
        // The terminal failure. `turn.failed` and the top-level `error` event carry the reason the
        // turn died - a rejected model id, a quota - while the item-level error above is only the
        // warning that preceded it. The terminal one wins, so it overwrites rather than defers.
        else if (o.type === 'turn.failed' && o.error) fatal = codexErrorText(o.error.message);
        else if (o.type === 'error' && o.message) fatal = fatal || codexErrorText(o.message);
        else if (o.type === 'item.completed' && o.item) {
          // Every agent_message, not the last one: codex emits a short commentary preamble and
          // the real answer as two separate items, and keeping only the last drops the half the
          // final message refers back to. Only messages that carry text count: an empty one is
          // not an answer, and counting it would let a renamed `text` field return ok with an
          // empty result - a silent non-answer, worse than the failure below.
          if (o.item.type === 'agent_message') {
            const text = String(o.item.text || '');
            if (text.trim()) texts.push(text);
          }
          // An unknown model id does not fail codex: it reports it here and answers on a fallback
          // model. That is a silently substituted model wearing a plausible answer, so it fails
          // the run even when an answer did arrive.
          else if (o.item.type === 'error' && !error) error = String(o.item.message || 'codex reported an error');
        }
      }
      if (!sawObject) return null;
      // A failure shape we have not seen would otherwise read as a successful empty answer, so
      // absence of an answer is itself the failure.
      if (fatal) error = fatal;
      else if (!error && !texts.length) error = 'codex produced no agent_message with text; the turn did not answer';
      return { ok: !error, text: texts.join('\n\n'), sessionId, usage, error };
    },
    // An unknown resume id exits 1 today rather than starting a fresh thread, and the returned
    // thread_id equals the requested one. This costs one comparison and is what would catch the
    // release that changes that, which is exactly how agy loses a conversation.
    verifySession(requested, returned) {
      return returned === requested;
    },
  },
  claude: {
    bin: 'claude',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    loginHint: 'claude auth login  (opens a browser; the user must run this themselves)',
    readOnly: '--tools without any write or shell tool',
    // The model is never given a tool that writes or runs a command, so there is no call to refuse.
    readOnlyStrength: 'dispatch',
    webAccess: 'full',
    webNote:
      'Only `research` runs, and follow-ups to them, get the web tools; `review`, `advise` and `consult` cannot look anything up. WebSearch and WebFetch both worked under these flags, measured on Claude Code 2.1.353 on 2026-12-18.',
    // The user's own CLAUDE_CODE_EFFORT_LEVEL beats --effort (measured on 2.1.353 on 2026-12-18),
    // so it would replace the effort the model id asked for. Node leaves an undefined variable out
    // of the child's environment.
    env: { CLAUDE_CODE_EFFORT_LEVEL: undefined },
    // No `homeIsolation`: --safe-mode already keeps the user's plugins, hooks, MCP servers and
    // CLAUDE.md out, and a moved config folder loses the sign-in (measured on 2.1.353).
    validateModel(model) {
      return splitClaudeEffort(model).error;
    },
    // Claude Code keeps the model on a resume, but whether it keeps the effort was never measured.
    // `otherModels` is also only checked on a run that asked for a model.
    resendModelOnResume: true,
    // --restricted does it; see buildArgs.
    confinesReads: true,
    // Claude Code can answer with another model without failing, as when Fable falls back to Opus.
    // A [1m] ending or a date only spells the same model another way. Vertex lists its ids with the
    // date after an @, like claude-haiku-4-5@20251001. Which name it then puts in `message.model`
    // was not measured, so both spellings of the date are stripped.
    otherModels(requested, answered) {
      const base = (id) => id.replace(/\[1m\]$/, '').replace(/[-@]\d{8}$/, '');
      const asked = splitClaudeEffort(requested).id;
      return { asked, others: answered.filter((id) => base(id) !== base(asked)) };
    },
    // Measured on 2.1.353 on 2026-12-18. Either of --safe-mode and --restricted stops a hook
    // planted in the workspace, and with neither it ran. Both are sent: the first also keeps the
    // user's plugin tools out, the second also confines file reads to the workspace and the folders
    // given with --add-dir. Those are the run directory and `alsoRead`.
    // Never use plan mode here: it answered a haiku run with sonnet while `init` still said haiku.
    // Workspace is the child process cwd. The `sandbox` config flag is ignored, as on agy and
    // codex: there is no shell tool for it to restrict.
    //
    // Text hidden in the code it reads could talk an advisor that also has the web into sending
    // project content to a website. So the web tools are off unless the caller asks for them.
    buildArgs({ model, addDir, alsoRead = [], resume, prompt, web = false }) {
      const a = [
        '-p',
        '--safe-mode',
        '--restricted',
        '--strict-mcp-config',
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--output-format',
        'stream-json',
        '--verbose',
        // Assistant events carry partial output counts; the final ones are only in these events.
        '--include-partial-messages',
        '--tools',
        web ? 'Read,Grep,Glob,WebSearch,WebFetch' : 'Read,Grep,Glob',
      ];
      // The web tools need approval, and nobody is there to give it.
      if (web) a.push('--allowedTools', 'WebSearch,WebFetch');
      // A resume may name no model. Otherwise validateModel already refused a bad one, and
      // reaching fail() here means a caller skipped the pre-flight check.
      if (model) {
        const { id, effort, error } = splitClaudeEffort(model);
        if (error) fail(error);
        a.push('--model', id);
        if (effort) a.push('--effort', effort);
      }
      if (addDir) a.push('--add-dir', addDir, ...alsoRead);
      if (resume) a.push('--resume', resume);
      // After `--`, because --tools and --add-dir take several values and would swallow the prompt.
      // Claude Code's Read returns a long file in parts: 1,258 of 1,773 lines of a real advise packet
      // (measured on 2.1.353 on 2026-12-19). The newest turns are at the end of that packet, so a
      // model that stopped after the first part would advise on an old state. The sentence names only
      // "that file", so a wrap-up turn is not told to read anything more than its one-line file.
      if (prompt) {
        a.push(
          '--',
          `${prompt} If that file comes back in parts, keep reading it with \`offset\` until its last line before you answer, because the newest part is at the end.`,
        );
      }
      return a;
    },
    // Exits 0 signed in, 1 signed out, in about 0.04s. Its output holds the user's email and
    // organization, so it is never passed on. On `review --pr` it starts inside someone else's
    // code, so it gets the two flags that ignore project settings. They are an extra layer, not a
    // fix for a known exploit: planted credential helpers and hooks did not run without them
    // either, and the exit codes are the same with them (measured on 2.1.353 on 2026-12-19).
    // The flags also hide a sign-in kept in the user's settings file (`apiKeyHelper`, or a token
    // under `env`). Runs have the same flags, so such a sign-in would not work there either.
    // Exit 1 alone does not mean signed out: a Claude Code that does not know these flags exits 1
    // too. Only its own `loggedIn: false` does.
    async auth(run) {
      const res = await run(['--safe-mode', '--restricted', 'auth', 'status']);
      if (res.code === 0) return { ok: true };
      let status = null;
      try {
        status = JSON.parse(res.stdout);
      } catch {
        // Not JSON, so it did not say. `status` stays null, which is the failure below.
      }
      if (!status || status.loggedIn !== false) {
        return { ok: false, error: 'the claude sign-in could not be checked; updating Claude Code may help' };
      }
      return {
        ok: false,
        raw: "not signed in. A sign-in kept in Claude Code's settings file is not supported here, because the advisor ignores settings files on purpose.",
      };
    },
    // The `initialize` control request lists the models without a model call. Sign-in is asked
    // first because a signed-out CLI still exits 0 here and lists five models (measured on 2.1.353
    // on 2026-12-18). The reply also has an `account` part, so it is never quoted, not even on
    // failure.
    async listModels(run) {
      const signedIn = await this.auth(run);
      if (!signedIn.ok) return { ...signedIn, models: [] };
      const res = await run(
        [
          '-p',
          '--safe-mode',
          '--restricted',
          '--strict-mcp-config',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
        ],
        '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}\n',
      );
      let offered = null;
      for (const line of res.stdout.split('\n')) {
        try {
          const o = JSON.parse(line);
          if (o.type === 'control_response') offered = o.response.response.models;
        } catch {
          // Not JSON, or a reply in another shape. `offered` stays unset, which is the failure below.
        }
      }
      if (res.code !== 0 || !Array.isArray(offered)) {
        return { ok: false, models: [], signedIn: true, error: 'the claude model list could not be read' };
      }
      // Keyed by id, because short names repeat a full id. `default` only repeats another entry,
      // under a label that names no model. An id that validateModel would refuse is left out, because
      // picking it would make the config invalid for every job. Amazon Bedrock's ids are like that:
      // us.anthropic.claude-opus-5-5 (measured on 2.1.353 on 2026-12-19).
      const models = new Map();
      let refused = false;
      for (const m of offered) {
        if (!m || !m.resolvedModel || m.value === 'default') continue;
        const id = m.resolvedModel.replace(/\[1m\]$/, '');
        const label = m.displayName || id;
        const efforts = m.supportedEffortLevels || [];
        // One id per model x effort, and a bare id only for a model with no efforts, as on codex.
        const rows = efforts.length ? efforts.map((e) => [`${id}:${e}`, `${label} (${e})`]) : [[id, label]];
        for (const [key, name] of rows) {
          if (splitClaudeEffort(key).error) refused = true;
          else if (!models.has(key)) models.set(key, name);
        }
      }
      if (refused && !models.size) {
        const error = "this account's model ids, such as Amazon Bedrock's, are not supported";
        return { ok: false, models: [], signedIn: true, error };
      }
      const list = [...models];
      return { ok: true, models: list, raw: list.map(([id, label]) => `${id}\t${label}`).join('\n') };
    },
    // Reads one stream-json event for the budget watchdog. Measured on 2.1.353 on 2026-12-18: one
    // message.id is one model call, and it arrives as one `assistant` event per content block, so
    // parallel tool calls share the id. Each of those events repeats a usage whose output count is
    // partial, so usage comes from `message_delta` alone, which has the final counts once per
    // message. `model` is the model that really wrote the message: `init` was seen naming another.
    // "<synthetic>" marks Claude Code's own error messages. They give no text either: it would
    // replace the last words the model wrote, and the same error is in the `result` line. `keep`
    // drops tool results, which hold whole files, and the partial events.
    watch(o) {
      const message = o.type === 'assistant' && o.message && typeof o.message === 'object' ? o.message : null;
      const byModel = message && message.model !== '<synthetic>';
      const blocks = message && Array.isArray(message.content) ? message.content : [];
      // Only turns that call tools count toward the budget, as on cursor.
      const toolCall = blocks.some((b) => b && b.type === 'tool_use');
      const delta = o.type === 'stream_event' && o.event && o.event.type === 'message_delta' ? o.event : null;
      return {
        sessionId: o.session_id || null,
        toolCall,
        modelCallId: toolCall ? message.id || null : null,
        usage: (delta && delta.usage) || null,
        text: byModel ? blocks.map((b) => (b && b.type === 'text' && b.text) || '').join('') : null,
        model: byModel ? message.model || null : null,
        keep: o.type === 'assistant' || o.type === 'result' || (o.type === 'system' && o.subtype === 'init'),
      };
    },
    // Only `is_error` can be trusted. Measured on 2.1.353 on 2026-12-18: a run stopped by SIGINT
    // exits 0, and a bad model id comes back with subtype "success". A stopped run has no `result`
    // text, only `errors`. A result with no error and no text is a failure too, as on codex:
    // otherwise it would read as a successful empty answer.
    parse(stdout) {
      const lines = stdout.trim().split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        let o;
        try {
          o = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        if (!o || o.type !== 'result') continue;
        const reason = o.result || (Array.isArray(o.errors) && o.errors.join('; ')) || o.subtype;
        let error = null;
        if (o.is_error) error = String(reason || 'Claude Code reported an error');
        else if (!String(o.result || '').trim()) error = 'Claude Code returned no answer text';
        return {
          ok: !error,
          text: o.result,
          sessionId: o.session_id || null,
          // Covers this run only. `modelUsage` adds up across resumes, so it is not read.
          usage: o.usage || null,
          error,
        };
      }
      return null;
    },
    verifySession(requested, returned) {
      return returned === requested;
    },
  },
};

/**
 * Reads the config file and layers it over the defaults. Deliberately does not validate:
 * `doctor` has to be able to load a broken config in order to report what is wrong with it.
 * Validation lives in configErrors().
 */
function loadConfig() {
  let user = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      user = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      fail(`config.json is not valid JSON (${CONFIG_PATH}): ${e.message}`);
    }
  }
  return {
    ...DEFAULT_CONFIG,
    ...user,
    models: { ...(user.models || {}) },
    // Merged per job, so a config that sets only `review` keeps the defaults for the rest.
    maxModelCalls:
      user.maxModelCalls && typeof user.maxModelCalls === 'object' && !Array.isArray(user.maxModelCalls)
        ? { ...DEFAULT_CONFIG.maxModelCalls, ...user.maxModelCalls }
        : (user.maxModelCalls ?? DEFAULT_CONFIG.maxModelCalls),
  };
}

const KNOWN_CONFIG_KEYS = new Set([
  'models',
  'timeoutSeconds',
  'keepRuns',
  'sandbox',
  'maxDiffBytes',
  'maxAdviseBytes',
  'modelLabels',
  'maxModelCalls',
  'isolateProviderHome',
]);

/**
 * Everything wrong with the config on disk, as user-facing sentences. A stale key is an error
 * rather than something to ignore, so a config written by an older version is caught whole
 * instead of half-read.
 */
function configErrors(cfg) {
  const errs = [];
  for (const key of Object.keys(cfg)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) errs.push(`unknown config key "${key}"; run setup`);
  }
  // A leftover "enabled" string is truthy, so cursor would read it as sandbox on and agy as
  // nothing at all. That is the same half-read failure the unknown-key check exists to stop.
  if (typeof cfg.sandbox !== 'boolean') errs.push('sandbox must be true or false; run setup');
  if (typeof cfg.isolateProviderHome !== 'boolean') errs.push('isolateProviderHome must be true or false');
  if (!cfg.maxModelCalls || typeof cfg.maxModelCalls !== 'object' || Array.isArray(cfg.maxModelCalls)) {
    errs.push('maxModelCalls must be an object of job: number');
  } else {
    for (const [job, n] of Object.entries(cfg.maxModelCalls)) {
      if (!Object.hasOwn(DEFAULT_CONFIG.maxModelCalls, job)) errs.push(`maxModelCalls.${job} is not a job`);
      else if (!Number.isInteger(n) || n < 1) errs.push(`maxModelCalls.${job} must be a whole number of 1 or more`);
    }
  }
  for (const [job, value] of Object.entries(cfg.models || {})) {
    // Both halves are required. "cursor/" parses as a model of '', which would reach the CLI with
    // no --model at all and silently run whatever that CLI defaults to.
    if (typeof value !== 'string' || !value.includes('/') || !value.slice(value.indexOf('/') + 1)) {
      errs.push(`models.${job} must be "<provider>/<model>"; run setup`);
      continue;
    }
    const provider = value.slice(0, value.indexOf('/'));
    if (!Object.hasOwn(PROVIDERS, provider)) {
      errs.push(`unknown provider "${provider}" in models.${job}`);
      continue;
    }
    // Asked here so `doctor` reports a model the CLI cannot run, instead of blessing a config that
    // then fails on every single run. Only some providers can judge a model id offline.
    const p = PROVIDERS[provider];
    if (p.validateModel) {
      // The job name goes in FRONT: these messages end in a list of valid values, and a trailing
      // "in models.review" reads as the last item of it.
      const bad = p.validateModel(value.slice(value.indexOf('/') + 1));
      if (bad) errs.push(`models.${job}: ${bad}`);
    }
  }
  return errs;
}

/** Splits "<provider>/<model>" on the first slash. `where` names the source in the error. */
function splitModel(value, where) {
  const i = value.indexOf('/');
  const model = i < 0 ? '' : value.slice(i + 1);
  // An empty model half is as wrong as a missing slash: it would run the CLI's default model.
  if (i < 0 || !model) fail(`${where} must be "<provider>/<model>"; run setup`);
  const provider = value.slice(0, i);
  if (!Object.hasOwn(PROVIDERS, provider)) fail(`unknown provider "${provider}" in ${where}`);
  return { provider, model };
}

/**
 * Picks the provider and model for one job. `--model <provider>/<model>` overrides both;
 * a bare `--model <id>` keeps the job's configured provider and swaps only the model, so a
 * one-off override cannot silently move the run to a different CLI.
 */
function resolveModel(cfg, job, override) {
  const spec = override && override !== true ? String(override) : null;
  if (spec && spec.includes('/')) return splitModel(spec, '--model');
  const configured = (cfg.models || {})[job];
  if (typeof configured !== 'string' || !configured) fail(`no model configured for ${job}; run setup`);
  const base = splitModel(configured, `models.${job}`);
  return spec ? { provider: base.provider, model: spec } : base;
}

/**
 * Finds the provider that issued a session id, by scanning run metadata. A session id is only
 * valid on the CLI that created it, so resume must not guess. The run's `scratch` flag comes back
 * with it, because a scratch run is the one kind resume cannot reproduce.
 *
 * A session has one run per follow-up. The newest run that named a model and worked wins, then the
 * newest that named one and exited 0, then the newest that named one, then the newest of all. A run
 * that worked comes first because a model id the CLI rejected is recorded too, and would be asked
 * for again on every later follow-up. So would a model that another one stood in for. `answered` in
 * meta.json says whether a run worked. The exit code does not: a stand-in exits 0, and a stopped run
 * can exit with an error although its wrap-up answered. It decides only for a run without `answered`.
 * `model` is null when no run named one: what meta.json holds then is a placeholder starting with "(".
 * Newest is by `startedAt`, because follow-ups can sit in different repos' folders, and folder
 * names do not sort by time across those and are only exact to the second.
 *
 * `web` is true when the session started as `research`, the one job that needs the web. A follow-up
 * is recorded as `resume`, so every run of the session is checked, not just the newest. If the
 * research run was pruned, the follow-up gets no web. That is the safe direction: it may fail to
 * look something up, but it can never give the web to a session that started without it.
 *
 * `researchFolder` is the folder that research run read, or null. Unlike `runDirs` it can only come
 * from meta.json, so the caller has to check it.
 *
 * `runDirs` holds the folders of the session's runs that are still there. Each is built from where
 * the run was found, never from a path inside meta.json, because the advisor may read them all.
 */
function findRunProvider(session) {
  if (!existsSync(RUNS)) return null;
  const found = [];
  const runDirs = [];
  for (const bucket of readdirSync(RUNS)) {
    let runs;
    try {
      runs = readdirSync(join(RUNS, bucket));
    } catch {
      continue;
    }
    for (const run of runs) {
      try {
        const m = JSON.parse(readFileSync(join(RUNS, bucket, run, 'meta.json'), 'utf8'));
        if (m.sessionId !== session || !Object.hasOwn(PROVIDERS, m.provider)) continue;
        found.push(m);
        runDirs.push(join(RUNS, bucket, run));
      } catch {}
    }
  }
  const named = found.filter((m) => typeof m.model === 'string' && m.model && !m.model.startsWith('('));
  const exitedOk = named.filter((m) => m.exitCode === 0);
  const worked = named.filter((m) => (m.answered === undefined ? m.exitCode === 0 : m.answered === true));
  const pool = [worked, exitedOk, named, found].find((runs) => runs.length);
  if (!pool) return null;
  const newest = pool.reduce((a, b) => (b.startedAt > a.startedAt ? b : a));
  const research = found.find((m) => m.verb === 'research');
  return {
    provider: newest.provider,
    model: named.length ? newest.model : null,
    scratch: Boolean(newest.scratch),
    isolated: Boolean(newest.isolated),
    web: Boolean(research),
    researchFolder: (research && research.workspace) || null,
    runDirs,
  };
}

/**
 * Both flag forms: `--key value` and `--key=value`. Only the space form was read, so the equals
 * form made the whole of `scratch=true` the key and left `args.scratch` undefined. Every other
 * flag failed loudly that way, having lost the value the run needed; `--scratch` failed silently,
 * because it only had to be absent to hand the repository to the model. The split is on the FIRST
 * `=`, so a value containing one survives intact.
 */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const flag = a.slice(2);
      const eq = flag.indexOf('=');
      if (eq !== -1) {
        out[flag.slice(0, eq)] = flag.slice(eq + 1);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[flag] = true;
      else {
        out[flag] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

/**
 * Runs git and throws on failure. For the few calls whose failure has to stop the run. `input`,
 * when given, is written to git's stdin, for lists too long to pass as arguments.
 */
function gitStrict(repo, args, input) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : { input, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
}

function git(repo, args, input) {
  try {
    return gitStrict(repo, args, input);
  } catch {
    return '';
  }
}

/**
 * The top of the repository that holds `dir`, or '' outside one. Only git's own newline is cut: a
 * folder name may end in a space, and trim() would turn it into a path that does not exist.
 */
function repoTop(dir) {
  return git(dir, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
}

/**
 * True when `dir` is the user's home folder or a folder above it. Real paths are compared, because
 * git resolves symlinks and the others do not. Throws when either path cannot be resolved, because
 * the callers need opposite answers then: wideTop() reads less, and invoke() still runs.
 */
function holdsHome(dir) {
  const toHome = relative(realpathSync.native(dir), realpathSync.native(homedir()));
  // On Windows the path to another drive is absolute, and a folder there is not above home.
  return toHome !== '..' && !toHome.startsWith(`..${sep}`) && !isAbsolute(toHome);
}

/**
 * The top of the workspace's repository, as a list for `alsoRead`, when a run that starts below it
 * may read all of it. A review needs that, because its diff covers the whole repository. Empty in
 * two cases where reading more is not worth the risk:
 * - The run has the web. Text hidden in a file could talk it into sending out what it read, so it
 *   gets only the folder it was started in.
 * - The top is the user's home folder or a folder above it. Some people keep their home folder in
 *   git, and a run started anywhere below would be given all of it.
 *
 * It asks git about the workspace, never about `repo`: for a PR review that is the PR's copy, and
 * the user's own checkout must stay out of reach. A path that cannot be resolved means no widening,
 * not a failed run.
 */
function wideTop(workspace, web) {
  if (web) return [];
  try {
    const top = repoTop(workspace);
    const [realTop, realStart] = [top, workspace].map((p) => realpathSync.native(p));
    return holdsHome(top) || realTop === realStart ? [] : [top];
  } catch {
    return [];
  }
}

function isRepo(repo) {
  return git(repo, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
}

/**
 * True only when git ran and reported that this path is not a work tree. `!isRepo()` cannot tell
 * that apart from git failing to run at all - an unparseable global git config makes both false -
 * and telling someone their directory is wrong would bury git's own reason for the failure. The
 * `--version` probe answers in any directory and needs no repository, so it fails only when git
 * itself cannot start.
 */
function isNotRepo(repo) {
  if (isRepo(repo)) return false;
  try {
    gitStrict(repo, ['--version']);
  } catch {
    return false;
  }
  return true;
}

/**
 * Content fingerprint of the working tree, used to detect writes during a run.
 * Covers the status list, the tracked diff, and size+mtime of untracked files - porcelain
 * output alone reports only status codes and paths, so an already-dirty or already-untracked
 * file can be modified further without its status line changing at all.
 * Git-ignored files are deliberately out of scope; hashing them would mean walking node_modules.
 */
function treeFingerprint(repo) {
  if (!isRepo(repo)) return null;
  const h = createHash('sha256');
  h.update(git(repo, ['status', '--porcelain']));
  h.update(git(repo, ['diff', 'HEAD']));
  for (const rel of git(repo, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)) {
    try {
      const st = statSync(join(repo, rel));
      h.update(`${rel}:${st.size}:${st.mtimeMs}`);
    } catch {
      h.update(`${rel}:missing`);
    }
  }
  return h.digest('hex');
}

function slug(p) {
  return p.replace(/^.*\//, '') + '-' + createHash('sha256').update(p).digest('hex').slice(0, 8);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/**
 * Per-invocation suffix. Timestamps are only second-precise, so two runs started together shared
 * a run directory and silently overwrote each other's packet - each agent then read whichever
 * packet won the race and answered the wrong question.
 */
function runId() {
  return `${stamp()}-${process.pid.toString(36)}${randomBytes(2).toString('hex')}`;
}

/** Thrown by fail() so the caller unwinds; main()'s catch treats it as already-reported. */
class Reported extends Error {}

function fail(msg, extra = {}) {
  process.stdout.write(JSON.stringify({ ok: false, error: msg, ...extra }, null, 2) + '\n');
  process.exitCode = 1;
  throw new Reported(msg);
}

function pruneRuns(dir, keep) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir)
    .map((n) => ({ n, p: join(dir, n) }))
    .filter((e) => {
      try {
        return statSync(e.p).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.n.localeCompare(a.n));
  for (const e of entries.slice(keep)) rmSync(e.p, { recursive: true, force: true });
}

/**
 * Spawns the provider with exactly this argv, enforcing a hard timeout: SIGTERM at the deadline,
 * SIGKILL 5s later. The prompt, if there is one, is already inside argv - the CLIs disagree
 * about where it goes, so only the provider's buildArgs decides.
 *
 * With `watch` (a provider's stream-event reader), stdout is read line by line. Each call gets the
 * event and a scratch object that lives for this one run, for a CLI whose events only make sense
 * in sequence (agy's tool steps do not name the model turn that issued them). The session id is
 * taken from the first event that has one, distinct model calls are counted, and the run is
 * stopped once it starts call `maxModelCalls + 1` or reaches `softSeconds`. A stop is SIGINT
 * first, which cursor, agy and claude all handle by aborting the turn and saving the session (agy
 * and claude still print a `result`), then SIGTERM and
 * SIGKILL if it does not exit. Only events the watcher marks `keep` are stored in `stdout`.
 * `models` in the result holds each distinct model the watcher named, in the order seen, and
 * `lastModel` the one named last, which can be one that was already seen earlier.
 *
 * `input`, when given, is written to the child's stdin, which is then closed. Runs never use it:
 * it is for claude's model list, which is a request over stdin.
 */
function runAgent(bin, argv, cwd, timeoutSeconds, opts = {}) {
  const { env, watch, maxModelCalls, softSeconds, input } = opts;
  return new Promise((resolveP) => {
    const started = Date.now();
    const child = spawn(bin, argv, {
      cwd,
      env: env || process.env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (input !== undefined) {
      // A child that exits without reading closes the pipe, and an unhandled EPIPE would end the
      // runner. Its exit code already says what went wrong.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stoppedBy = null;
    let sessionId = null;
    let lastText = null;
    let toolCalls = 0;
    let streamedUsage = null;
    let pending = '';
    const modelCalls = new Set();
    const models = new Set();
    let lastModel = null;
    // Per run, never per provider: a salvage turn must not inherit the stopped run's state.
    const watchState = {};
    const timers = [];
    let exited = false;
    // Decoded by the stream, so a multibyte character split across two chunks stays whole.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const stop = (reason) => {
      // Once the child has exited there is nothing to stop, and a kill timer set now would only
      // hold the event loop open.
      if (exited || stoppedBy || timedOut) return;
      stoppedBy = reason;
      child.kill('SIGINT');
      timers.push(
        setTimeout(() => {
          child.kill('SIGTERM');
          timers.push(setTimeout(() => child.kill('SIGKILL'), 5000));
        }, 8000),
      );
    };
    const onLine = (line) => {
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        if (line.trim()) stdout += `${line}\n`;
        return;
      }
      const w = (o && typeof o === 'object' && watch(o, watchState)) || {};
      if (w.sessionId && !sessionId) sessionId = w.sessionId;
      if (w.text) lastText = w.text;
      if (w.toolCall) toolCalls++;
      if (w.modelCallId) modelCalls.add(w.modelCallId);
      if (w.model) {
        models.add(w.model);
        lastModel = w.model;
      }
      if (w.usage) {
        streamedUsage = streamedUsage || {};
        for (const [k, v] of Object.entries(w.usage)) if (typeof v === 'number') streamedUsage[k] = (streamedUsage[k] || 0) + v;
      }
      if (w.keep) stdout += `${line}\n`;
      // A turn with many parallel calls still counts once; the tool-call ceiling is the backstop
      // for a CLI release that stops tagging calls with their turn.
      if (maxModelCalls && (modelCalls.size > maxModelCalls || toolCalls > maxModelCalls * 8)) stop('budget');
    };
    child.stdout.on('data', (d) => {
      if (!watch) {
        stdout += d;
        return;
      }
      pending += d;
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        onLine(pending.slice(0, i));
        pending = pending.slice(i + 1);
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    if (watch && softSeconds && softSeconds < timeoutSeconds) {
      timers.push(setTimeout(() => stop('deadline'), softSeconds * 1000));
    }
    const term = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      timers.push(setTimeout(() => child.kill('SIGKILL'), 5000));
    }, timeoutSeconds * 1000);
    const done = (code, extraErr) => {
      if (exited) return;
      exited = true;
      // The last line can arrive without a newline. It is read after the exit, so it can no longer
      // stop a run that has already finished, and before the timers are cleared, so none survive.
      if (watch && pending) onLine(pending);
      clearTimeout(term);
      for (const t of timers) clearTimeout(t);
      resolveP({
        code,
        stdout,
        stderr: extraErr || stderr,
        timedOut,
        stoppedBy,
        sessionId,
        lastText,
        toolCalls,
        streamedUsage,
        modelCalls: modelCalls.size,
        models: [...models],
        lastModel,
        elapsedMs: Date.now() - started,
      });
    };
    child.on('error', (e) => done(-1, String(e.message)));
    child.on('close', (code) => done(code));
  });
}

/**
 * The home a provider runs under. Isolated, it is a directory of the provider's own under the
 * state root, holding only links to what sign-in needs, so the user's Claude Code skills, plugins,
 * hooks, rules and MCP servers are not loaded into every model call. `prefer` comes from a run
 * being resumed: its session lives under the home it ran in, so that choice overrides config.
 */
function providerHome(p, cfg, prefer) {
  const want = prefer === undefined ? cfg.isolateProviderHome : prefer;
  const iso = p.homeIsolation;
  if (!want || !iso || !iso.platforms.includes(process.platform)) return { env: process.env, isolated: false };
  const home = join(ROOT, 'provider-home', p.bin);
  try {
    for (const rel of iso.links) {
      const link = join(home, rel);
      mkdirSync(dirname(link), { recursive: true });
      let present = false;
      try {
        lstatSync(link);
        present = true;
      } catch {}
      try {
        if (!present) symlinkSync(join(homedir(), rel), link);
      } catch (e) {
        // Two runs started together on a fresh install both see the link missing; the second
        // one to create it gets EEXIST, and the link it wanted is there.
        if (!e || e.code !== 'EEXIST') throw e;
      }
    }
  } catch (e) {
    // An unwritable state root must not take doctor down with it; the sign-in probe in the real
    // home still runs, the run reports `isolated: false`, and `failed` lets invoke() say why.
    return { env: process.env, isolated: false, failed: `${home}: ${(e && e.message) || e}` };
  }
  return { env: { ...process.env, HOME: home }, isolated: true, home };
}

/** Absolute path of a binary on PATH, or '' when it is not there. */
function whichBin(bin) {
  try {
    return execFileSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * The runner handed to a provider's listModels() and warnings(): same bin, same cwd, 60s cap.
 * It takes a full argv, so those helpers place their own prompt the way their CLI needs it, and
 * optionally the text to send on stdin.
 */
function providerRunner(provider, cwd, env) {
  return (argv, input) => runAgent(provider.bin, argv, cwd, 60, { env, input });
}

/**
 * Normalizes one provider run into the envelope the caller sees. Everything CLI-specific has
 * already been flattened by provider.parse, so nothing here knows which CLI ran.
 */
function buildEnvelope(provider, res, timeoutSeconds, resume) {
  if (res.timedOut) {
    return { ok: false, error: `timed out after ${timeoutSeconds}s`, raw: (res.stdout || res.stderr).slice(0, 4000) };
  }
  if (res.code !== 0) {
    // A bare "exited 1" is unactionable when the CLI said why. codex writes its reason to stdout
    // as a JSON event and always writes a benign "Reading additional input from stdin..." line to
    // stderr, so preferring stderr reported the noise and dropped a plain-English 400. Ask the
    // provider to read its own output first; fall back to the exit code when it cannot.
    let reason = null;
    try {
      const parsed = provider.parse(res.stdout);
      if (parsed && parsed.error) reason = String(parsed.error);
    } catch {
      // A parser that throws on a dying CLI's half-written output must not mask the exit code.
    }
    return {
      ok: false,
      error: reason || `${provider.bin} exited ${res.code}`,
      // Quote whichever stream carried the reason, not whichever one is non-empty.
      raw: (reason ? res.stdout || res.stderr : res.stderr || res.stdout).trim().slice(0, 4000),
    };
  }
  const parsed = provider.parse(res.stdout);
  if (!parsed) {
    return {
      ok: false,
      error: 'output was not parseable JSON',
      raw: (res.stdout || res.stderr).trim().slice(0, 4000),
    };
  }
  if (!parsed.ok) {
    return { ok: false, error: 'agent reported an error', raw: String(parsed.error || parsed.text || '').slice(0, 4000) };
  }
  // A CLI that silently starts a new conversation when the id is unknown answers the right
  // question in the wrong context, which reads as a plausible answer to the wrong history.
  if (resume && provider.verifySession && !provider.verifySession(resume, parsed.sessionId)) {
    return {
      ok: false,
      error: `${provider.bin} returned conversation ${parsed.sessionId} but ${resume} was requested; the session was not resumed`,
      raw: (res.stdout || '').trim().slice(0, 4000),
    };
  }
  return { ok: true, result: parsed.text, sessionId: parsed.sessionId, usage: parsed.usage || null };
}

/**
 * The one sentence per prompt file that is false when the advisor is Claude too, as `[from, to]`.
 * `from` is the file's exact text, line breaks included. research has no such sentence.
 */
const CLAUDE_PROMPT_SWAPS = {
  review: [
    `You were chosen because you are a *different model* — your value here
is that you have not seen the reasoning that produced this code, so you have no reason to
find it convincing.`,
    'You did not do this work and have no stake in it: you have not seen the reasoning that produced this code, so you have no reason to find it convincing.',
  ],
  advise: [
    `You were chosen because you are a different model — you have
none of that agent's habits, and none of its investment in its own approach.`,
    'You did not do this work and have no stake in its approach.',
  ],
  consult: [
    `You were chosen because you are a *different model*: the value you add is
independent judgement, not agreement.`,
    'You did not do this work and have no stake in its approach: the value you add is independent judgement, not agreement.',
  ],
};

/** Loads `prompts/<name>.md`. Only a `claude` run gets its sentence from CLAUDE_PROMPT_SWAPS. */
function readPrompt(name, provider) {
  const p = join(PLUGIN_DIR, 'prompts', `${name}.md`);
  if (!existsSync(p)) fail(`missing prompt template: ${p}`);
  const text = readFileSync(p, 'utf8');
  const swap = provider === 'claude' && CLAUDE_PROMPT_SWAPS[name];
  if (!swap) return text;
  const [from, to] = swap;
  // Fails rather than sending the old sentence: a reworded prompt would bring the false claim back.
  if (!text.includes(from)) fail(`prompts/${name}.md changed; update CLAUDE_PROMPT_SWAPS`);
  return text.replace(from, to);
}

/**
 * Assembles the review context. With --base, the merge-base diff of that ref against HEAD;
 * otherwise the uncommitted working-tree diff. Oversized diffs are truncated with an explicit
 * note listing what was dropped, so the reviewer is never silently reading a partial change.
 */
function collectDiff(repo, base, maxBytes, baseLabel) {
  const range = base ? `${base}...HEAD` : 'HEAD';
  const label = base ? `${baseLabel || base}...HEAD (merge-base)` : 'uncommitted working tree (vs HEAD)';
  // Diff paths are relative to the top of the repository whatever the cwd, while a pathspec is
  // relative to the cwd, so with `--repo` a subdirectory the exclusions are run from the top.
  const top = repoTop(repo) || repo;
  const excluded = generatedFiles(top, range);
  // Pathspec magic, so the stat and the body agree on what was left out.
  const spec = excluded.length
    ? ['--', ':(top)', ...excluded.flatMap((e) => [e.path, ...e.also]).map((path) => `:(top,exclude,literal)${path}`)]
    : [];
  // With exclusions a failure is fatal: git() would return '' (thousands of excluded paths exceed
  // the argument limit), and an empty diff reads as "only generated files changed".
  const run = (args) => {
    if (!spec.length) return git(top, args);
    try {
      return gitStrict(top, args);
    } catch (e) {
      fail(
        `could not build the review diff while leaving out ${excluded.length} lock and generated files: ${String((e && e.message) || e).split('\n')[0]}`,
      );
    }
  };
  const stat = run(['diff', '--stat', range, ...spec]);
  let diff = run(['diff', range, ...spec]);
  const untracked = base ? '' : git(repo, ['ls-files', '--others', '--exclude-standard']).trim();
  let truncated = null;
  if (diff.length > maxBytes) {
    truncated = `Diff was ${diff.length} bytes, truncated to ${maxBytes}. The file summary above is complete; the diff body below is not. Ask for specific files if you need what was cut.`;
    diff = diff.slice(0, maxBytes);
  }
  return { label, stat, diff, untracked, truncated, excluded };
}

/**
 * Lock files, snapshots and other machine-written files are left out of a review diff. They are
 * large, nobody reviews them line by line, and the reviewer re-reads its packet on every turn, so
 * a 100KB lockfile costs 100KB times the number of turns. Matched by name, plus anything the repo
 * itself marks `linguist-generated`. Each one is still named in the packet with its size.
 */
const GENERATED_PATTERNS = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|flake\.lock)$/,
  /\.snap$/,
  /(^|\/)__snapshots__\//,
  /(^|\/)(drizzle|migrations?)\/meta\/[^/]+\.json$/,
  /\.min\.(js|css)$/,
  /\.(js|css)\.map$/,
];

function generatedFiles(repo, range) {
  // `--numstat -z` writes `added TAB removed TAB path NUL`, except for a rename or copy, which is
  // `added TAB removed TAB NUL old NUL new NUL`. Both endpoints are kept, so a renamed lockfile is
  // excluded on both sides and named by its new path.
  const fields = git(repo, ['diff', '--numstat', '-z', range]).split('\0');
  const rows = [];
  for (let i = 0; i < fields.length; i++) {
    const parts = fields[i].split('\t');
    if (parts.length < 3) continue;
    const [added, removed, path] = parts;
    if (path) rows.push({ added, removed, path, also: [] });
    else {
      const from = fields[++i];
      const to = fields[++i];
      if (to) rows.push({ added, removed, path: to, also: [from] });
    }
  }
  const paths = rows.map((r) => r.path);
  const marked = new Set();
  const kept = new Set();
  if (paths.length) {
    // `check-attr -z` prints path NUL attr NUL value NUL, one triple per path. The paths go on
    // stdin, so thousands of them cannot exceed the argument limit.
    const out = git(repo, ['check-attr', '-z', '--stdin', 'linguist-generated'], `${paths.join('\0')}\0`).split('\0');
    for (let i = 0; i + 2 < out.length; i += 3) {
      if (out[i + 2] === 'set' || out[i + 2] === 'true') marked.add(out[i]);
      // `-linguist-generated` or `=false` is the repo asking for the file to be reviewed.
      if (out[i + 2] === 'unset' || out[i + 2] === 'false') kept.add(out[i]);
    }
  }
  return rows.filter(
    (r) => !kept.has(r.path) && (marked.has(r.path) || GENERATED_PATTERNS.some((re) => re.test(r.path))),
  );
}

/**
 * Locates the live Claude Code transcript for this session. The project directory is the cwd
 * with every non-alphanumeric character replaced by a dash.
 * Note: a subagent inherits its PARENT's CLAUDE_CODE_SESSION_ID, so from inside a subagent this
 * resolves to the parent's conversation, not its own - subagents should pass --context instead.
 */
function findTranscript(repo) {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) return null;
  const projectDir = join(homedir(), '.claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'));
  const path = join(projectDir, `${sid}.jsonl`);
  return existsSync(path) ? { path, sessionId: sid } : null;
}

function oneLine(text, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}… (${flat.length - max} more chars)` : flat;
}

/**
 * Turns a transcript into a readable story: human turns, the agent's own prose, and tool calls
 * reduced to name plus a truncated argument and result. The raw file is mostly tool payloads -
 * dropping them is what makes a 1.5MB session fit in a prompt. Oldest turns are dropped first
 * when over budget, and the count of dropped turns is reported rather than silently swallowed.
 */
function distillTranscript(path, maxBytes) {
  const stripReminders = (t) =>
    String(t)
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
      .trim();
  const turns = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    const msg = d.message;
    if (!msg) continue;
    const parts = [];
    const content = msg.content;
    if (typeof content === 'string') parts.push(stripReminders(content));
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') parts.push(stripReminders(b.text || ''));
        // Thinking blocks are persisted with their text stripped (signature only), so there is
        // no reasoning to forward - emitting the marker would imply content that isn't there.
        else if (b.type === 'thinking') continue;
        else if (b.type === 'tool_use') parts.push(`[ran ${b.name}] ${oneLine(JSON.stringify(b.input || {}), 300)}`);
        else if (b.type === 'tool_result') {
          const raw = typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '');
          parts.push(`[result] ${oneLine(raw, 500)}`);
        }
      }
    }
    const text = parts.filter(Boolean).join('\n').trim();
    if (text) turns.push(`### ${msg.role === 'user' ? 'Human' : 'Agent'}\n\n${text}`);
  }
  let kept = turns;
  let dropped = 0;
  while (kept.length > 1 && Buffer.byteLength(kept.join('\n\n')) > maxBytes) {
    kept = kept.slice(1);
    dropped++;
  }
  return { text: kept.join('\n\n'), dropped, total: turns.length };
}

/**
 * The parent directory for this user's throwaway checkouts under the system temp dir. The uid is
 * in the name because on Linux tmpdir() is /tmp, shared by everyone on the machine: the first user
 * to run created the parent with their own umask and owned it, cleanup() only ever removes the
 * leaf inside it, and every later user then got EACCES from mkdir and a dead run. macOS never hit
 * it because its tmpdir() is already per-user. The name still starts with external-advisor, so
 * whoever finds one of these in /tmp can tell what wrote it. process.getuid is not defined on
 * Windows, where the temp dir is per-user anyway.
 */
function tmpRoot(name) {
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return join(tmpdir(), `${name}${uid}`);
}

/**
 * Exit codes for the signals that must still run cleanup: 128 plus the signal number. SIGHUP is
 * in the table because Node's default action for it is to terminate without firing 'exit', so
 * closing a terminal tab or dropping an SSH session mid-run orphaned the PR worktree or the
 * scratch workspace in the temp dir with nothing left to remove it.
 */
const SIGNAL_EXITS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/**
 * Checks out a PR head in a throwaway worktree so the reviewer reads the PR's real code, not the
 * local checkout. Uses a private ref namespace and a detached worktree, so no branch is created
 * and the caller's working tree is never touched; cleanup() removes both.
 */
function preparePr(repo, number) {
  let meta;
  try {
    meta = JSON.parse(
      execFileSync('gh', ['pr', 'view', number, '--json', 'number,title,body,headRefName,baseRefName,state'], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
  } catch (e) {
    fail(
      `could not read PR #${number} via gh: ${String(e.stderr || e.message)
        .trim()
        .slice(0, 300)}`,
    );
  }

  const token = runId();
  const ref = `refs/external-advisor/pr-${number}-${token}`;
  const baseRef = `refs/external-advisor/base-${number}-${token}`;
  // Transient checkouts go to the system temp dir, never inside the repo: a full worktree under
  // .agent-artifacts/ is gitignored but still visible to file watchers, linters and test globs.
  const worktree = join(tmpRoot('external-advisor-worktrees'), `pr-${number}-${token}`);
  const cleanupRefs = () => {
    git(repo, ['update-ref', '-d', ref]);
    git(repo, ['update-ref', '-d', baseRef]);
  };
  git(repo, ['fetch', '--quiet', '--force', 'origin', `pull/${number}/head:${ref}`]);
  if (!git(repo, ['rev-parse', '--verify', '--quiet', ref]).trim()) {
    cleanupRefs();
    fail(`could not fetch pull/${number}/head from origin (is the PR from a fork with no head ref?)`);
  }
  // The base goes into a ref this run owns rather than origin/<base>: a bare fetch only updates
  // the remote-tracking ref when the remote's refspec covers that branch, so a single-branch clone
  // fetches into FETCH_HEAD, exits 0, and leaves a pre-existing origin/<base> stale. An explicit
  // destination always writes, and a failure to fetch fails the run instead of reviewing stale code.
  try {
    gitStrict(repo, ['fetch', '--quiet', '--force', 'origin', `${meta.baseRefName}:${baseRef}`]);
  } catch (e) {
    cleanupRefs();
    fail(
      `could not fetch ${meta.baseRefName} from origin; refusing to review against a possibly stale base: ${String(
        e.stderr || e.message,
      )
        .trim()
        .slice(0, 300)}`,
    );
  }
  if (!git(repo, ['rev-parse', '--verify', '--quiet', baseRef]).trim()) {
    cleanupRefs();
    fail(`could not resolve ${meta.baseRefName} after fetching; refusing to review against a missing base`);
  }

  // Registering on 'exit' rather than a `finally` is what guarantees the worktree and ref are
  // removed on every path, including signals; git's helpers are synchronous so they still run
  // inside an exit handler.
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    git(repo, ['worktree', 'remove', '--force', worktree]);
    cleanupRefs();
    rmSync(worktree, { recursive: true, force: true });
    git(repo, ['worktree', 'prune']);
  };
  process.on('exit', cleanup);
  for (const [sig, code] of Object.entries(SIGNAL_EXITS)) {
    process.on(sig, () => {
      cleanup();
      process.exit(code);
    });
  }

  mkdirSync(dirname(worktree), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', worktree, ref]);
  if (!existsSync(join(worktree, '.git'))) {
    cleanup();
    fail(`could not create a worktree for PR #${number} at ${worktree}`);
  }

  return {
    worktree,
    cleanup,
    number: meta.number,
    headRef: meta.headRefName,
    base: baseRef,
    baseLabel: `origin/${meta.baseRefName}`,
    title: meta.title,
    body:
      (meta.body || '').length > 4000
        ? `${meta.body.slice(0, 4000)}\n\n[...PR description truncated at 4000 of ${meta.body.length} characters...]`
        : meta.body || '',
  };
}

/**
 * A throwaway workspace for research questions that are not about this repository. It goes to the
 * system temp directory rather than inside the repo, for the same reason PR worktrees do: a
 * directory under the working tree is still picked up by file watchers, linters and test globs
 * even when it is gitignored.
 *
 * It is a git repository because `treeFingerprint` returns null outside one, and a null
 * fingerprint means the guard runs over the workspace and verifies nothing. The one empty commit
 * is for completeness rather than necessity: `git status --porcelain` and `ls-files --others`
 * already catch a created file with no HEAD, but `git diff HEAD` fails, and `git()` swallows that
 * failure silently. A HEAD keeps all three parts of the fingerprint real.
 */
function prepareScratch() {
  const dir = join(tmpRoot('external-advisor-scratch'), `research-${runId()}`);

  // Registered before the directory exists, and on 'exit' rather than only in a `finally`, so it
  // covers every path: signals, and a failure inside this function before it ever returns a
  // cleanup for the caller to call. rmSync is synchronous, so it still runs inside an exit
  // handler, and `force` makes a directory that was never created a no-op rather than an error.
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', cleanup);
  for (const [sig, code] of Object.entries(SIGNAL_EXITS)) {
    process.on(sig, () => {
      cleanup();
      process.exit(code);
    });
  }

  // Every other failure in this file is reported by fail() as a sentence. Left to throw, a broken
  // global git config reached main()'s catch and printed a raw JS stack as the `error` string.
  try {
    mkdirSync(dir, { recursive: true });
    gitStrict(dir, ['init', '-q', '-b', 'main']);
    // Identity and signing come from flags, never from the developer's global config: an empty
    // commit fails outright where user.email was never set, and blocks on a passphrase prompt
    // where commit.gpgsign is on globally. Hooks are repo-external here - a global core.hooksPath,
    // or one copied in by init.templateDir - so they are disabled twice over. --no-verify alone is
    // not enough: it skips pre-commit and commit-msg but not prepare-commit-msg, which still runs
    // against this empty commit and fails the whole research run over someone else's checks.
    // core.hooksPath then points somewhere that cannot hold a hook, so git finds nothing to run.
    gitStrict(dir, [
      '-c',
      'user.email=external-advisor@localhost',
      '-c',
      'user.name=external-advisor',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-q',
      '--allow-empty',
      '--no-verify',
      '-m',
      'scratch',
    ]);
  } catch (e) {
    fail(
      `could not create the scratch workspace at ${dir}: ${String(e.stderr || e.message)
        .trim()
        .slice(0, 300)}`,
    );
  }

  return { dir, cleanup };
}

const WRAP_UP =
  'Your investigation budget for this run is used up. Do not call any more tools. Answer now from what you have already read, in exactly the output format the packet asked for. Say plainly what you did not get to check.';

/**
 * The budget note appended to a packet whose provider the watchdog can stop. It states the hard
 * stop and nothing else. A version that also asked for ranged reads and an early finish, measured
 * together with a rewritten review prompt, roughly halved what the model read and caught the known
 * bug in 1 of 3 runs, against 3 of 3 on main (2026-11-29, gemini-4-carbon-medium).
 */
function budgetNote(maxModelCalls) {
  return [
    '',
    '---',
    '',
    '## Budget for this run',
    '',
    `This run is stopped after ${maxModelCalls} rounds of tool use, and you are then asked for your answer.`,
    'A round is one turn in which you call one or more tools, so put independent reads in the same round.',
    '',
  ].join('\n');
}

async function invoke({
  cfg,
  verb,
  repo,
  workspace,
  provider,
  model,
  packetBody,
  timeoutSeconds,
  resume,
  extraMeta,
  maxModelCalls,
  isolated: preferIsolated,
  web,
  earlierRunDirs = [],
}) {
  // Checked before the packet is written or the provider spawns: outside a repo both fingerprints
  // are null, so the run would report `treeChanged: false` having verified nothing.
  if (!isRepo(repo)) {
    fail(`${repo} is not a git repository; the working-tree guard cannot run there`);
  }

  // `repo` is the durable identity used for run history and the write guard; `workspace` is what
  // the agent actually reads, which for a PR review is a throwaway worktree. Keying history off
  // the worktree gave every PR run its own bucket, so keepRuns never pruned any of them.
  const ws = workspace || repo;
  if (!Object.hasOwn(PROVIDERS, provider)) fail(`unknown provider "${provider}"`);
  const p = PROVIDERS[provider];

  // Pre-flight, before anything is written or spawned. Without it a missing binary surfaces as
  // `spawn ENOENT` with no way to fix it, and a signed-out agy blocks for 60 seconds on the
  // sign-in prompt.
  // The model check is first because it costs nothing: no spawn, no network. It has to run before
  // the run directory exists, or a refused model leaves an orphan packet.md with no meta.json -
  // and being the newest, that orphan survives pruning and evicts the history `resume` reads.
  // On `advise` that packet holds the whole distilled session transcript.
  if (p.validateModel && model) {
    const bad = p.validateModel(model);
    if (bad) fail(bad);
  }
  // Text hidden in a file could talk a run that has the web into sending out what it read. wideTop()
  // only stops such a run from getting more than its start folder, which is no help when that folder
  // already is the home folder.
  if (web && p.confinesReads) {
    let atHome = false;
    try {
      atHome = holdsHome(ws);
    } catch {
      // A home folder that does not exist holds nothing to read.
    }
    if (atHome) {
      fail(
        `${ws} is your home folder or a folder above it. Research can use the web, so it will not read your whole home folder. Start it in the project's own folder, or add --scratch if the question is not about a project.`,
      );
    }
  }
  if (!whichBin(p.bin)) {
    fail(`${p.bin} not found on PATH`, { installHint: p.installHint, thenRun: p.loginHint });
  }
  // The auth probe: one extra spawn, no model turn, about a second. A provider with an `auth` hook
  // has a cheaper way to ask than its listModels, which on codex fetches the whole catalogue.
  const warnings = [];
  let home = providerHome(p, cfg, preferIsolated);
  // A resumed isolated run cannot use the real home: its session only exists in the isolated one.
  if (preferIsolated === true && !home.isolated) {
    const isoHome = join(ROOT, 'provider-home', p.bin);
    fail(
      `this session lives in the isolated home ${isoHome}, which could not be set up (${home.failed || `isolation is not supported on ${process.platform}`}), so it cannot be resumed`,
    );
  }
  if (home.failed) {
    warnings.push(
      `${p.bin} could not set up its isolated home (${home.failed}), so this run used your real home and loaded your skills, rules, hooks and MCP servers into every call.`,
    );
  }
  const probeIn = (h) => (p.auth ? p.auth(providerRunner(p, ws, h.env)) : p.listModels(providerRunner(p, ws, h.env)));
  let probe = await probeIn(home);
  // A resumed isolated run cannot fall back: its session is only in the isolated home.
  if (!probe.ok && home.isolated && preferIsolated === undefined) {
    const real = { env: process.env, isolated: false };
    const second = await probeIn(real);
    if (second.ok) {
      warnings.push(
        `${p.bin} is not signed in inside the isolated home ${home.home}, so this run used your real home and loaded your skills, rules, hooks and MCP servers into every call. Set "isolateProviderHome": false to silence this, or report it: the isolated sign-in link may need updating.`,
      );
      home = real;
      probe = second;
    }
  }
  if (!probe.ok) {
    // A probe with an `error` of its own failed for a reason that signing in would not fix.
    if (probe.error) fail(probe.error);
    fail(`${p.bin} is not signed in`, { raw: String(probe.raw || '').slice(0, 1000), thenRun: p.loginHint });
  }

  // Before the run folder exists, so nothing that goes wrong here can leave one without a meta.json.
  const alsoRead = [...wideTop(ws, web), ...earlierRunDirs];

  const runDir = join(RUNS, slug(repo), `${runId()}-${verb}`);
  mkdirSync(runDir, { recursive: true });
  const packetPath = join(runDir, 'packet.md');
  const budget = p.watch ? maxModelCalls : null;
  // Only a provider the watchdog can stop is told it will be stopped.
  writeFileSync(packetPath, budget ? packetBody + budgetNote(budget) : packetBody);

  // Fingerprint both the durable repo and the workspace: for a PR review the agent operates in the
  // worktree, and cleanup deletes it, so a write there would otherwise leave no trace at all.
  const guardBefore = treeFingerprint(repo);
  const wsGuardBefore = ws === repo ? null : treeFingerprint(ws);

  // Nothing but the packet path goes on the command line; the provider decides where it sits.
  const prompt = `Read the file ${packetPath} in full and follow its instructions exactly.`;
  const argv = p.buildArgs({
    model,
    workspace: ws,
    addDir: runDir,
    alsoRead,
    sandbox: cfg.sandbox,
    resume,
    timeoutSeconds,
    prompt,
    web,
  });
  // The soft deadline leaves room for the wrap-up turn inside the same timeoutSeconds.
  const softSeconds = budget ? timeoutSeconds - Math.min(120, timeoutSeconds * 0.25) : null;
  // EXTERNAL_ADVISOR_RUN tells a hook that it is running inside an advisor, so an advisor that
  // loads the user's hooks is never told to ask an advisor itself.
  const runEnv = { ...home.env, ...p.env, EXTERNAL_ADVISOR_RUN: '1' };
  const startedAt = new Date().toISOString();
  const res = await runAgent(p.bin, argv, ws, timeoutSeconds, {
    env: runEnv,
    watch: p.watch,
    maxModelCalls: budget,
    softSeconds,
  });

  // A stopped run is asked once, in the same session, for the answer it has so far. Without this
  // a stop would spend everything the run read and return nothing, as the 900s timeouts did.
  // A stop can land after the answer is already out (the final turn calls no tools, so it is
  // never what trips the budget, but a deadline can). Then there is nothing to salvage.
  const answered = (r) => {
    try {
      const parsed = r.stdout ? p.parse(r.stdout) : null;
      return Boolean(parsed && parsed.ok);
    } catch {
      return false;
    }
  };
  // An exit forced by our own SIGINT is not a CLI failure when the answer arrived first.
  const settled = (r) => (r.stoppedBy && answered(r) ? { ...r, code: 0 } : r);
  let salvage = null;
  // A resume that landed in a different conversation (agy starts a new one for an unknown id and
  // exits 0) must not be wrapped up: the wrap-up would resume the wrong conversation and pass the
  // session check against itself.
  const wrongSession = Boolean(resume && p.verifySession && res.sessionId && !p.verifySession(resume, res.sessionId));
  // A run that outlived the whole timeout (it ignored SIGINT until the hard kill) gets no wrap-up.
  const remaining = timeoutSeconds - res.elapsedMs / 1000;
  if (res.stoppedBy && res.sessionId && !wrongSession && !answered(res) && remaining >= 1) {
    // Like the packet, the wrap-up goes in a file and only its path goes on the command line.
    const wrapPath = join(runDir, 'wrap-up.md');
    writeFileSync(wrapPath, `${WRAP_UP}\n`);
    const wrapArgv = p.buildArgs({
      model,
      workspace: ws,
      addDir: runDir,
      alsoRead,
      sandbox: cfg.sandbox,
      resume: res.sessionId,
      timeoutSeconds: remaining,
      prompt: `Read the file ${wrapPath} and follow it exactly.`,
      web,
    });
    salvage = await runAgent(p.bin, wrapArgv, ws, remaining, { env: runEnv, watch: p.watch, maxModelCalls: 1 });
  }

  const guardAfter = treeFingerprint(repo);
  const wsGuardAfter = ws === repo ? null : treeFingerprint(ws);
  // Which root moved is kept, not just whether one did. `treeChanged` is the OR of the two, so on
  // a scratch or PR run it fired without saying where: the repository's `git status` came back
  // clean, the throwaway workspace was already deleted, and the reader was left guessing which of
  // the two had been written to.
  const repoChanged = guardBefore !== null && guardBefore !== guardAfter;
  const wsChanged = wsGuardBefore !== null && wsGuardBefore !== wsGuardAfter;
  const changedRoots = [repoChanged ? repo : null, wsChanged ? ws : null].filter(Boolean);
  const treeChanged = changedRoots.length > 0;

  const last = salvage || res;
  // The stopped run and its wrap-up are kept apart, so the investigation is not lost to the answer.
  writeFileSync(join(runDir, 'response.json'), res.stdout || res.stderr || '');
  if (salvage) writeFileSync(join(runDir, 'wrap-up-response.json'), salvage.stdout || salvage.stderr || '');

  let envelope;
  if (wrongSession) {
    envelope = {
      ok: false,
      error: `${p.bin} returned conversation ${res.sessionId} but ${resume} was requested; the session was not resumed`,
      raw: (res.stdout || '').trim().slice(0, 4000),
    };
  } else if (salvage) {
    envelope = buildEnvelope(p, settled(salvage), timeoutSeconds, resume || res.sessionId);
    if (!envelope.ok) {
      envelope = {
        ok: false,
        error:
          res.stoppedBy === 'budget'
            ? `stopped at the ${budget}-call budget, and the wrap-up turn did not answer (${envelope.error})`
            : `stopped near the ${timeoutSeconds}s timeout, and the wrap-up turn did not answer (${envelope.error})`,
        raw: envelope.raw,
      };
    }
  } else {
    envelope = buildEnvelope(p, settled(res), timeoutSeconds, resume);
  }
  const sessionId = envelope.sessionId || res.sessionId || null;
  // Streamed per-call usage covers the stopped part of a run too, which `result` never reports.
  const streamed = [res.streamedUsage, salvage && salvage.streamedUsage].filter(Boolean);
  if (streamed.length) {
    const sum = {};
    for (const u of streamed) for (const [k, v] of Object.entries(u)) sum[k] = (sum[k] || 0) + v;
    envelope.usage = sum;
  }
  // A stopped or killed run's usage is a floor even when streamed: the call in flight at the stop
  // never reports, so its tokens are spent but not counted.
  const usagePartial = Boolean(res.stoppedBy || res.timedOut);
  // A provider that gives up at its own deadline reports a plain error; it still spent the run.
  // A run the runner itself stopped or killed did not reach that deadline, whatever the clock says.
  const selfTimedOut = Boolean(
    !envelope.ok &&
      !res.stoppedBy &&
      !res.timedOut &&
      p.selfTimeout &&
      res.elapsedMs >= p.selfTimeout(timeoutSeconds) * 950,
  );
  if (selfTimedOut) envelope.error = `${p.bin} stopped at its own ${p.selfTimeout(timeoutSeconds)}s deadline: ${envelope.error}`;
  // The text the model wrote last, kept for a run that ended with no answer.
  if (!envelope.ok && (last.lastText || res.lastText)) envelope.lastAssistantText = (last.lastText || res.lastText).slice(0, 4000);
  const budgetReport = budget
    ? {
        maxModelCalls: budget,
        modelCalls: res.modelCalls,
        toolCalls: res.toolCalls,
        stoppedBy: res.stoppedBy,
        salvaged: Boolean(salvage && envelope.ok),
      }
    : null;
  // Any work by another model fails the run. The answer is still returned, labelled with who wrote
  // it: the last model seen, which is the one asked for when only earlier turns were another's.
  // Checked last, so the answer still counts as salvaged and is not repeated as lastAssistantText.
  // A run that had already failed keeps its own error, and has no answer for `answeredBy` to label,
  // so there the other model is only named in a warning.
  if (model && p.otherModels) {
    const answeredModels = [...new Set([...res.models, ...(salvage ? salvage.models : [])])];
    const { asked, others } = p.otherModels(model, answeredModels);
    const names = others.join(' and ');
    if (!envelope.ok) {
      if (others.length) {
        const whose = envelope.lastAssistantText ? ` The text in \`lastAssistantText\` may be from ${names}.` : '';
        warnings.push(`${asked} was asked for, but ${names} worked on this run before it failed.${whose}`);
      }
    } else if (!answeredModels.length) {
      warnings.push(
        `${asked} was asked for, but ${p.bin} did not say which model answered, so this could not be confirmed.`,
      );
    } else if (others.length) {
      envelope.ok = false;
      envelope.answeredBy = (salvage && salvage.lastModel) || res.lastModel;
      envelope.error = others.includes(envelope.answeredBy)
        ? `${asked} was asked for, but ${envelope.answeredBy} answered; the answer in \`result\` is not from the model you picked`
        : `${asked} was asked for and wrote the answer in \`result\`, but ${names} did part of the work before it`;
    }
  }
  // Any stop or timeout already spent quota, and so did a run another model worked on. Running it
  // again spends it again.
  const doNotRerun = Boolean(
    res.stoppedBy || res.timedOut || selfTimedOut || (salvage && salvage.timedOut) || envelope.answeredBy,
  );

  const meta = {
    verb,
    repo,
    workspace: ws,
    provider,
    model: model || (resume ? "(the resumed session's own model)" : '(provider default)'),
    runDir,
    packetPath,
    packetBytes: Buffer.byteLength(packetBody),
    // The stopped run and its wrap-up together, as the envelope reports it.
    elapsedMs: res.elapsedMs + (salvage ? salvage.elapsedMs : 0),
    exitCode: res.code,
    timedOut: res.timedOut || selfTimedOut || Boolean(salvage && salvage.timedOut),
    treeChanged,
    guarded: ws === repo ? [repo] : [repo, ws],
    changedRoots,
    sessionId,
    // Summed from per-call events when the provider streams them, so a stopped run's part counts
    // too, except the call in flight at the stop. `usagePartial` marks any stopped or timed-out
    // run, whose usage is therefore a floor.
    usage: envelope.usage || null,
    usagePartial,
    isolated: home.isolated,
    budget: budgetReport,
    ...(envelope.answeredBy ? { answeredBy: envelope.answeredBy } : {}),
    // For findRunProvider, which picks the model of the next follow-up. The write guard is left out
    // on purpose: a changed file says nothing about which model answered.
    ...(p.resendModelOnResume ? { answered: envelope.ok } : {}),
    startedAt,
    ...(extraMeta || {}),
  };
  writeFileSync(join(runDir, 'meta.json'), JSON.stringify(meta, null, 2));
  pruneRuns(join(RUNS, slug(repo)), cfg.keepRuns);

  // A guard violation fails the run even when the model answered, so `ok` has to reflect it:
  // a caller reading only `ok` must not be able to miss a write.
  const out = {
    ...envelope,
    ...(extraMeta || {}),
    ok: envelope.ok && !treeChanged,
    verb,
    runDir,
    packetPath,
    provider,
    model: meta.model,
    elapsedMs: res.elapsedMs + (salvage ? salvage.elapsedMs : 0),
    treeChanged,
    sessionId,
    isolated: home.isolated,
    ...(budgetReport ? { budget: budgetReport } : {}),
    ...(doNotRerun ? { doNotRerun: true } : {}),
    ...(meta.usagePartial ? { usagePartial: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  if (treeChanged) {
    // Name the root that moved. "Inspect `git status`" was the only advice given, and it is the
    // wrong advice when the write landed in a throwaway workspace: that directory is deleted on
    // the way out, so there is nothing to inspect, and the repository is clean.
    // On a resume the second folder is the one a research run read. That is the user's own, so it is
    // still there to inspect.
    const second = resume ? 'research folder' : 'throwaway workspace';
    const moved =
      repoChanged && wsChanged
        ? `Both the repository at ${repo} and the ${second} at ${ws} changed during this run.`
        : repoChanged
          ? `The repository at ${repo} changed during this run.`
          : `The ${second} at ${ws} changed during this run, and the repository at ${repo} did not.`;
    const next = repoChanged
      ? 'Inspect `git status` in the repository before trusting this output.'
      : resume
        ? 'Inspect `git status` in that folder before trusting this output.'
        : 'That workspace is deleted when the run ends, so there is nothing left to inspect. Your code was not touched, but the model wrote where it was told it could not, so treat the answer as untrusted and check the provider is still read-only.';
    out.changedRoots = changedRoots;
    out.guardViolation = `${moved} A read-only advisor must not write. ${next}`;
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  process.exitCode = envelope.ok && !treeChanged ? 0 : 1;
}

/** Model ids this provider has actually run, so a one-off --model keeps its label. */
function modelsUsedByRuns(provider) {
  const ids = new Set();
  if (!existsSync(RUNS)) return ids;
  for (const bucket of readdirSync(RUNS)) {
    let runs;
    try {
      runs = readdirSync(join(RUNS, bucket));
    } catch {
      continue;
    }
    for (const run of runs) {
      try {
        const m = JSON.parse(readFileSync(join(RUNS, bucket, run, 'meta.json'), 'utf8'));
        if (m.provider === provider && m.model) ids.add(m.model);
      } catch {}
    }
  }
  return ids;
}

/** Provider names referenced by models.<job>, in config order, without duplicates. */
function configuredProviders(cfg) {
  return [...new Set(Object.values(cfg.models || {}).map((v) => String(v).split('/')[0]))];
}

/**
 * Health check for every registered provider, not only the configured ones, so setup can offer
 * whatever is installed. `ok` is true when the config parses cleanly and every provider named in
 * models is installed, authenticated, and has no `error`.
 */
async function doctorReport(cfg, repo) {
  const errors = configErrors(cfg);
  const providers = {};
  for (const [name, p] of Object.entries(PROVIDERS)) {
    const found = whichBin(p.bin);
    const entry = {
      bin: found || null,
      authenticated: false,
      readOnly: p.readOnly,
      readOnlyStrength: p.readOnlyStrength,
      webAccess: p.webAccess,
      webNote: p.webNote,
      modelCount: 0,
      models: [],
      modelLabels: {},
      warnings: [],
    };
    if (!found) {
      entry.error = `${p.bin} not found on PATH`;
      entry.installHint = p.installHint;
      entry.thenRun = p.loginHint;
      providers[name] = entry;
      continue;
    }
    const list = await p.listModels(providerRunner(p, repo));
    if (list.ok) {
      entry.authenticated = true;
      entry.modelCount = list.models.length;
      entry.models = list.models.map(([id]) => id);
      entry.modelLabels = Object.fromEntries(list.models);
      // Only probed once signed in: the probe is an agent call, and an unauthenticated one
      // blocks on the sign-in prompt.
      if (p.warnings) {
        const w = await p.warnings(providerRunner(p, repo));
        if (w) entry.warnings.push(w);
      }
      // Runs use the isolated home, so doctor has to say whether sign-in works there too.
      const home = providerHome(p, cfg);
      if (home.isolated) {
        const iso = await p.listModels(providerRunner(p, repo, home.env));
        entry.isolatedHome = home.home;
        entry.isolatedSignIn = iso.ok;
        if (!iso.ok) {
          entry.warnings.push(
            `signed in, but not inside the isolated home ${home.home}; runs will fall back to your real home and load your skills, rules and MCP servers`,
          );
        }
      }
    } else if (list.error) {
      // Signing in would not fix this one, so it carries no sign-in hint.
      entry.authenticated = Boolean(list.signedIn);
      entry.error = list.error;
    } else {
      entry.error = `${p.bin} is not signed in`;
      entry.installHint = p.installHint;
      entry.thenRun = p.loginHint;
      entry.raw = String(list.raw || '')
        .trim()
        .slice(0, 1000);
    }
    providers[name] = entry;
  }
  const ok =
    errors.length === 0 &&
    configuredProviders(cfg).every(
      (n) => Object.hasOwn(providers, n) && providers[n].authenticated && !providers[n].error,
    );
  return {
    ok,
    stateRoot: ROOT,
    configPath: CONFIG_PATH,
    configExists: existsSync(CONFIG_PATH),
    config: cfg,
    configErrors: errors,
    providers,
  };
}

/**
 * Setup-time only. Refreshes display names for the models each configured provider still offers,
 * keyed by provider then model id. A provider whose list call fails is skipped: its existing
 * sub-table is left untouched and its name is reported, so a signed-out CLI never wipes labels.
 * Never run during a run: two processes writing config is the same class of bug that made runs
 * overwrite each other's packets.
 */
async function syncLabels(cfg, repo) {
  const names = configuredProviders(cfg);
  const onDisk = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : {};
  const labels = { ...(onDisk.modelLabels || {}) };
  const skipped = [];
  for (const name of names) {
    const p = PROVIDERS[name];
    const list = await p.listModels(providerRunner(p, repo));
    if (!list.ok) {
      skipped.push(name);
      continue;
    }
    const live = Object.fromEntries(list.models);
    const used = new Set();
    for (const value of Object.values(cfg.models || {})) {
      if (String(value).startsWith(`${name}/`)) used.add(String(value).slice(name.length + 1));
    }
    for (const id of modelsUsedByRuns(name)) used.add(id);
    const table = {};
    // Only ids the provider still offers, so the table doesn't accumulate retired models.
    for (const id of used) if (live[id]) table[id] = live[id];
    labels[name] = table;
  }
  onDisk.modelLabels = labels;
  writeFileSync(CONFIG_PATH, `${JSON.stringify(onDisk, null, 2)}\n`);
  return { ok: true, configPath: CONFIG_PATH, providers: names, skipped, labels };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const verb = args._[0];
  const repo = resolve(args.repo || process.cwd());
  resolveRoots();
  const cfg = loadConfig();
  const timeoutSeconds = Number(args.timeout || cfg.timeoutSeconds);
  // --max-calls overrides the job's configured budget for one run.
  const modelCallBudget = (job) => {
    if (args['max-calls'] === undefined) return cfg.maxModelCalls[job];
    // A bare `--max-calls` parses as true, and Number(true) is 1: a one-round run nobody asked for.
    if (args['max-calls'] === true) fail('--max-calls was given no number; write --max-calls <N>');
    const n = Number(args['max-calls']);
    if (!Number.isInteger(n) || n < 1) fail(`--max-calls must be a whole number of 1 or more, and "${args['max-calls']}" was given`);
    return n;
  };

  // --scratch is a boolean, and it is the one flag whose whole job is keeping the repository away
  // from an external model, so a value on it is refused rather than interpreted. Guessing either
  // way is wrong: reading `--scratch=false` as "on" ignores what was typed, and reading it as
  // "off" hands over the repository to someone who asked for isolation.
  if (Object.hasOwn(args, 'scratch') && args.scratch !== true) {
    fail(
      `--scratch takes no value, and "${args.scratch}" was given. Write a bare --scratch to run in a throwaway workspace, or leave the flag out to run in the repository.`,
    );
  }

  // parseArgs accepts any --flag, so `resume --scratch` and `consult --scratch` parsed cleanly and
  // did nothing at all: the user read about the flag, typed it, and got silence.
  // A missing verb falls through to the verb list below, which is the more useful message.
  if (args.scratch && verb && verb !== 'research') {
    fail(`--scratch is not supported by "${verb}"; only research runs in a throwaway workspace`);
  }

  // Doctor's whole job is to report a broken config, so it is the one verb that may load one.
  if (verb !== 'doctor') {
    const errs = configErrors(cfg);
    if (errs.length) fail(errs[0], { configErrors: errs });
  }

  if (verb === 'doctor') {
    const report = await doctorReport(cfg, repo);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  if (verb === 'sync-labels') {
    const out = await syncLabels(cfg, repo);
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }

  if (verb === 'models') {
    // --provider narrows to one CLI; without it, every provider named in config.
    const names = args.provider && args.provider !== true ? [String(args.provider)] : configuredProviders(cfg);
    let bad = false;
    for (const name of names) {
      process.stdout.write(`# ${name}\n`);
      if (!Object.hasOwn(PROVIDERS, name)) {
        process.stdout.write(`unknown provider "${name}"\n`);
        bad = true;
        continue;
      }
      const p = PROVIDERS[name];
      const list = await p.listModels(providerRunner(p, repo));
      process.stdout.write(`${String(list.error || list.raw || '').trim()}\n`);
      if (!list.ok) bad = true;
    }
    process.exitCode = bad ? 1 : 0;
    return;
  }

  if (verb === 'review') {
    if (!isRepo(repo)) fail(`not a git repository: ${repo}`);

    // --pr reviews from a throwaway worktree checked out at the PR head so the agent reads the
    // PR's actual code. Reviewing a PR diff against the local checkout yields confident, wrong
    // findings about call sites the PR did in fact update.
    const pr = args.pr && args.pr !== true ? preparePr(repo, String(args.pr)) : null;
    const reviewRoot = pr ? pr.worktree : repo;

    try {
      const { label, stat, diff, untracked, truncated, excluded } = collectDiff(
        reviewRoot,
        pr ? pr.base : args.base === true ? null : args.base,
        cfg.maxDiffBytes,
        pr ? pr.baseLabel : null,
      );
      // Untracked files carry the change when a branch only adds files, which is the normal
      // shape of work that has not been committed yet.
      if (!diff.trim() && !untracked.trim() && !excluded.length) {
        const def =
          git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim().replace('origin/', '') || 'main';
        return fail(`no diff found for ${label}. Pass --base <ref> (this repo's default branch looks like "${def}").`);
      }
      const branch = pr
        ? `PR #${pr.number} - ${pr.headRef} (worktree checked out at the PR head)`
        : git(reviewRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      const task =
        args.task && args.task !== true
          ? args.task
          : pr
            ? [pr.title, pr.body].filter(Boolean).join('\n\n')
            : '(none supplied)';
      const picked = resolveModel(cfg, 'review', args.model);
      const body = [
        readPrompt('review', picked.provider),
        '',
        '---',
        '',
        '## What the author says this change is for',
        '',
        task,
        '',
        '## Repository',
        '',
        `- Path: ${reviewRoot}`,
        `- Branch: ${branch}`,
        `- Diff scope: ${label}`,
        '',
        '## Files changed',
        '',
        '```',
        stat.trim() || '(none)',
        '```',
        untracked
          ? `\n## Untracked files (new files - their contents are not in the diff, open them in the workspace)\n\n\`\`\`\n${untracked}\n\`\`\``
          : '',
        excluded.length
          ? [
              '\n## Left out of the diff (lock files and generated files)',
              '',
              'Machine-written, so not reviewed line by line. Open one only if a finding depends on it.',
              '',
              '```',
              ...excluded.map((e) => `${e.path}  (+${e.added} -${e.removed})`),
              '```',
            ].join('\n')
          : '',
        truncated ? `\n> **Truncation notice:** ${truncated}` : '',
        '',
        '## Diff',
        '',
        ...(diff.trim()
          ? ['```diff', diff, '```']
          : untracked
            ? ['(No tracked changes. The whole change is the untracked files listed above - read them.)']
            : ['(Only the lock and generated files listed above changed.)']),
        '',
      ].join('\n');
      return await invoke({
        cfg,
        verb: 'review',
        repo,
        workspace: reviewRoot,
        provider: picked.provider,
        model: picked.model,
        packetBody: body,
        timeoutSeconds,
        maxModelCalls: modelCallBudget('review'),
      });
    } finally {
      if (pr) pr.cleanup();
    }
  }

  if (verb === 'advise') {
    let story;
    let source;
    if (args.context && args.context !== true) {
      if (!existsSync(args.context)) fail(`context file not found: ${args.context}`);
      story = readFileSync(args.context, 'utf8');
      source = { kind: 'context-file', path: args.context };
    } else {
      const found = findTranscript(repo);
      if (!found) {
        return fail(
          'could not locate this session transcript (CLAUDE_CODE_SESSION_ID unset or no transcript file). Pass --context <file> with a written summary instead.',
        );
      }
      const d = distillTranscript(found.path, cfg.maxAdviseBytes);
      if (!d.text.trim()) fail(`transcript at ${found.path} distilled to nothing`);
      story = d.text;
      // A subagent inherits the parent's session id, so auto-detect quietly hands it the parent's
      // conversation and the advice looks plausible while being about someone else's work. There
      // is no reliable way to detect that from inside the process, so name the session loudly and
      // let the caller notice it isn't theirs.
      source = {
        kind: 'transcript',
        path: found.path,
        sessionId: found.sessionId,
        turns: d.total,
        droppedOldestTurns: d.dropped,
        ageSeconds: Math.round((Date.now() - statSync(found.path).mtimeMs) / 1000),
      };
    }

    const question =
      args.question && args.question !== true
        ? args.question
        : 'No specific question - give the agent your general assessment of how this work is going.';
    const picked = resolveModel(cfg, 'advise', args.model);
    const body = [
      readPrompt('advise', picked.provider),
      '',
      '---',
      '',
      '## What the agent wants to know',
      '',
      question,
      '',
      '## Working directory',
      '',
      repo,
      '',
      source.kind === 'transcript' && source.droppedOldestTurns
        ? `> **Note:** the ${source.droppedOldestTurns} oldest turns were dropped to fit; the story below starts mid-task.\n`
        : '',
      '## The story so far',
      '',
      story,
      '',
    ].join('\n');
    const extraMeta = { contextSource: source };
    if (source.kind === 'transcript') {
      extraMeta.contextWarning = `Auto-forwarded the transcript for session ${source.sessionId} (last activity ${source.ageSeconds}s ago). If this is running inside a subagent, that is the PARENT conversation, not your own work - discard this answer and re-run with --context <file>.`;
    }
    return invoke({
      cfg,
      verb: 'advise',
      repo,
      provider: picked.provider,
      model: picked.model,
      packetBody: body,
      timeoutSeconds,
      maxModelCalls: modelCallBudget('advise'),
      extraMeta,
    });
  }

  if (verb === 'consult') {
    const packetFile = args.packet;
    if (!packetFile || packetFile === true) fail('consult requires --packet <file>');
    if (!existsSync(packetFile)) fail(`packet file not found: ${packetFile}`);
    const picked = resolveModel(cfg, 'consult', args.model);
    const body = [readPrompt('consult', picked.provider), '', '---', '', readFileSync(packetFile, 'utf8'), ''].join('\n');
    return invoke({
      cfg,
      verb: 'consult',
      repo,
      provider: picked.provider,
      model: picked.model,
      packetBody: body,
      timeoutSeconds,
      maxModelCalls: modelCallBudget('consult'),
    });
  }

  if (verb === 'research') {
    // A flag with no value parses as `true`. Reading that as "absent" dropped it in silence:
    // `--question q --packet` answered the question and ignored the file the user meant to pass.
    if (args.question === true) fail('research --question was given no text; write --question <text>');
    if (args.packet === true) fail('research --packet was given no file; write --packet <file>');
    const question = args.question ? String(args.question) : null;
    const packetFile = args.packet ? String(args.packet) : null;
    // Exactly one source. Accepting both would silently drop one, and the caller would have no way
    // to tell which question the model actually answered.
    if (question && packetFile) fail('research takes --question or --packet, not both');
    if (!question && !packetFile) fail('research requires --question <text> or --packet <file>');
    if (packetFile && !existsSync(packetFile)) fail(`packet file not found: ${packetFile}`);
    const brief = packetFile ? readFileSync(packetFile, 'utf8') : question;
    // Resolved before the workspace is built: a missing models.research would otherwise create a
    // temp git repo and immediately delete it again.
    const picked = resolveModel(cfg, 'research', args.model);
    // Checked here for the same reason resolveModel is: invoke() checks it too, but only after
    // prepareScratch() has built a temp git repo and deleted it again for nothing, and its message
    // is about a working-tree guard the user never asked for.
    if (args.scratch && isNotRepo(repo)) {
      fail(
        `${repo} is not a git repository, and even --scratch has to be run from inside one. The throwaway workspace is all the model reads, but the repository is still where this run is filed in the history and what the write guard checks afterwards.`,
      );
    }
    // --scratch is for questions that are not about this code. The repo stays the run's durable
    // identity - history bucket and write guard - while the model only ever sees the temp dir.
    const scratch = args.scratch ? prepareScratch() : null;
    try {
      const body = [
        readPrompt('research'),
        '',
        '---',
        '',
        '## The question',
        '',
        brief,
        '',
        '## Workspace',
        '',
        scratch
          ? 'A throwaway empty directory. There is no project here: answer from sources you fetch, not from files.'
          : `The repository at ${repo}. Read it when the question is about this code.`,
        '',
      ].join('\n');
      return await invoke({
        cfg,
        verb: 'research',
        repo,
        workspace: scratch ? scratch.dir : undefined,
        provider: picked.provider,
        model: picked.model,
        packetBody: body,
        timeoutSeconds,
        maxModelCalls: modelCallBudget('research'),
        web: true,
        // Recorded so a later reader of meta.json knows the model never saw the repository.
        // `resume` has no workspace flag, so it cannot reproduce a scratch run.
        extraMeta: scratch ? { scratch: true } : undefined,
      });
    } finally {
      if (scratch) scratch.cleanup();
    }
  }

  if (verb === 'resume') {
    const session = args.session;
    const message = args.message;
    if (!session || session === true) fail('resume requires --session <id>');
    if (!message || message === true) fail('resume requires --message <text>');
    // A session id belongs to the CLI that issued it, so the provider comes from the original
    // run's metadata, never from config.
    const origin = findRunProvider(String(session));
    if (!origin) {
      fail(
        `no run found for session "${session}"; resume only works from the state directory that started it or the run was pruned (keepRuns)`,
      );
    }
    // The throwaway workspace was deleted when the research run ended, so a follow-up could only run
    // in the repository - the code --scratch existed to keep the model away from. `resume --scratch`
    // is not the answer either: resume never reads that flag, so it would silently do the same thing.
    if (origin.scratch) {
      fail(
        'cannot resume a scratch run; its workspace was deleted and a resume would run in the repository. Start a fresh research --scratch run instead.',
      );
    }
    // A follow-up to research keeps the web, so it must not read more than the research did. The
    // current folder may hold more, so it is never the fallback here.
    let workspace;
    if (origin.web && PROVIDERS[origin.provider].confinesReads) {
      workspace = origin.researchFolder;
      if (!workspace) {
        fail('this session does not say which folder its research run read, so it cannot be resumed. Start a fresh research run instead.');
      }
      if (!isRepo(workspace)) {
        fail(
          `this session's research run read ${workspace}, and that folder is gone or no longer inside a git repository. A follow-up can use the web, so it will not run in another folder. Start a fresh research run instead.`,
        );
      }
    }
    // Never a model from config: a resumed session keeps the model it started with, so defaulting
    // here would silently answer a review follow-up with the consult model.
    let model = PROVIDERS[origin.provider].resendModelOnResume ? origin.model : null;
    if (args.model && args.model !== true) {
      const spec = String(args.model);
      if (spec.includes('/')) {
        const picked = splitModel(spec, '--model');
        if (picked.provider !== origin.provider) {
          fail(`--model provider "${picked.provider}" does not match session provider "${origin.provider}"`);
        }
        model = picked.model;
      } else {
        model = spec;
      }
    }
    return invoke({
      cfg,
      verb: 'resume',
      repo,
      workspace,
      provider: origin.provider,
      model,
      packetBody: `${message}\n`,
      timeoutSeconds,
      maxModelCalls: modelCallBudget('resume'),
      // The session lives under the home the original run used.
      isolated: origin.isolated,
      web: origin.web,
      earlierRunDirs: origin.runDirs,
      resume: session,
    });
  }

  fail(`unknown verb "${verb || ''}". Expected: advise | review | consult | research | resume | doctor | models | sync-labels`);
}

main().catch((e) => {
  if (e instanceof Reported) return;
  process.stdout.write(JSON.stringify({ ok: false, error: e.stack || String(e) }, null, 2) + '\n');
  process.exitCode = 1;
});
