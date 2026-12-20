/**
 * Regression tests for the runner's safeguards. Each one pins a defect found by reviewing this
 * skill with itself, in the order the guards run.
 *
 * No network and no account with any vendor: `gh`, `cursor-agent`, `agy`, `codex` and `claude`
 * are stub executables placed on PATH, and every repository is a throwaway under the OS temp directory.
 *
 *   node --test run.test.mjs
 */
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(PLUGIN_DIR, 'run.mjs');

/** A provider that answers without reading anything, so a run reaches the guards and exits. */
const AGENT_OK = `echo '{"type":"result","result":"stub review","session_id":"stub-1"}'`;

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function tmp(name) {
  const dir = mkdtempSync(join(tmpdir(), `ea-${name}-`));
  scratch.push(dir);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function initRepo(dir) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  return dir;
}

function commit(dir, file, body, message) {
  writeFileSync(join(dir, file), body);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD').trim();
}

/** Writes an executable stub and returns the bin directory to prepend to PATH. */
function stubBin(stubs) {
  const bin = join(tmp('bin'), 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries(stubs)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
  }
  return bin;
}

/**
 * The pause between a stub's turns, for a stub that traps SIGINT. macOS's /bin/sh is bash 3.2, which
 * drops a SIGINT that lands just as a foreground command finishes: the trap never runs, and the stub
 * plays on to its natural answer. The `wait` builtin has no such gap. For the same reason, the loop
 * around it should run builtins only.
 */
const PAUSE = 'sleep 0.05 & wait $!';

/** DEFAULT_CONFIG carries no models, so every run needs one written into the state directory. */
function writeConfig(home, config) {
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * cursor-agent stub. `--list-models` prints the `id - Label (current)` shape the real CLI uses;
 * anything else answers a run.
 * `argvLog` only ever records `-p` calls, because `--list-models` exits above it. That is what
 * lets a test prove the auth probe made no agent call, and pin the argv of the one that ran.
 */
function cursorStub({ listFails = false, argvLog = '' } = {}) {
  const list = listFails
    ? `echo 'Error: not logged in' >&2; exit 1 ;;`
    : `printf 'gpt-5.6-sol-high - GPT-5.6 Sol 1M High (current)\\ngrok-4.6 - Grok 4.6\\n'; exit 0 ;;`;
  return [
    `case "$1" in`,
    `  --list-models) ${list}`,
    `esac`,
    argvLog ? `case "$1" in\n  -p) echo "$@" >> "${argvLog}" ;;\nesac` : '',
    AGENT_OK,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * agy stub. `models` prints tab-separated `id<TAB>label` and is the auth probe; `-p=/config`
 * answers the settings probe; any other `-p=` answers a run with the agy JSON envelope.
 * `argvLog` only ever records `-p=` calls, because `models` exits above it. That is what lets a
 * test prove doctor made no agent call.
 */
function agyStub({ argvLog = '', conversationId = 'agy-conv-1', signedOut = false, badConfig = false } = {}) {
  const models = signedOut
    ? `echo 'Error: Please sign in to view available models.' >&2; exit 1 ;;`
    : `printf 'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\nclaude-sonnet-4-6\\tClaude Sonnet 4.6\\n'; exit 0 ;;`;
  // The real /config reply nests the setting under command.data.config, not command.data.
  // `badConfig` is a successful reply in a shape the parser cannot read, which is what a CLI
  // upgrade that moves the setting would look like.
  const configReply = badConfig
    ? `{"conversation_id":"","status":"SUCCESS","response":"x"}`
    : `{"conversation_id":"","status":"SUCCESS","response":"config",` +
      `"command":{"name":"config","data":{"config":{"toolPermission":"always-proceed"}}}}`;
  const envelope =
    `{"conversation_id":"${conversationId}","status":"SUCCESS","response":"stub review",` +
    `"duration_seconds":1,"num_turns":1,` +
    `"usage":{"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":2}}`;
  return [
    `case "$1" in`,
    `  models) ${models}`,
    `esac`,
    argvLog ? `echo "$@" >> "${argvLog}"` : '',
    `case "$*" in`,
    `  *"-p=/config"*) echo '${configReply}'; exit 0 ;;`,
    `esac`,
    `echo '${envelope}'`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * codex stub. `login status` is the auth probe, `debug models` prints the catalogue, and anything
 * else is `exec` and answers a run with codex's JSONL event stream.
 * `debug models` succeeds even when `signedOut`, because the real one does: it exits 0 signed out
 * and returns a different bundled catalogue. A stub that failed it too would keep passing if the
 * `login status` probe were deleted.
 * Unlike the other two stubs, `argvLog` records EVERY call, and wraps each argv element in
 * brackets - `[-c][model_reasoning_effort="xhigh"]`. Joining argv with spaces cannot tell one
 * element from two, and both the element boundary and the quotes inside a `-c` value are what the
 * codex argv tests are pinning.
 * `messageKey` renames the field the answer arrives under, which is what a codex release that
 * renamed `text` would look like.
 */
function codexStub({
  argvLog = '',
  threadId = 'codex-thread-1',
  signedOut = false,
  messages = ['stub review'],
  messageKey = 'text',
  errorMessage = '',
  turnFailed = '',
  failShape = 'both',
} = {}) {
  // One listed model with two efforts, one listed model with no efforts at all, and one hidden
  // model: the three shapes listModels has to treat differently.
  const catalogue =
    '{"models":[' +
    '{"slug":"gpt-5.6-terra","display_name":"GPT-5.6-Terra","visibility":"list",' +
    '"supported_reasoning_levels":[{"effort":"high","description":"d"},{"effort":"xhigh","description":"d"}]},' +
    '{"slug":"gpt-flat","display_name":"GPT Flat","visibility":"list"},' +
    '{"slug":"gpt-reserve","display_name":"Reserve","visibility":"hide",' +
    '"supported_reasoning_levels":[{"effort":"high"}]}]}';
  const login = signedOut ? `echo 'Not logged in'; exit 1 ;;` : `echo 'Logged in using ChatGPT'; exit 0 ;;`;
  const events = [
    `{"type":"thread.started","thread_id":"${threadId}"}`,
    '{"type":"turn.started"}',
    // The real error item arrives before the answer it silently substituted a model for.
    ...(errorMessage
      ? [`{"type":"item.completed","item":{"id":"item_0","type":"error","message":"${errorMessage}"}}`]
      : []),
    ...messages.map(
      (t, i) =>
        `{"type":"item.completed","item":{"id":"item_${i + 1}","type":"agent_message","${messageKey}":"${t}"}}`,
    ),
    '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1,' +
      '"reasoning_output_tokens":0}}',
  ];
  // A turn codex could not run: the reason arrives on stdout as a top-level event and a
  // turn.failed, the exit code is 1, and stderr carries only the benign stdin line. That last
  // detail is the whole point - a reader who prefers stderr sees the noise and not the reason.
  // `failShape` picks which of the two codex sends. Real codex sends both, so a test using
  // 'both' cannot tell which branch of the parser did the work - hence the single-event shapes.
  const failure = [
    `{"type":"thread.started","thread_id":"${threadId}"}`,
    '{"type":"turn.started"}',
    // The warning that precedes the real failure when a model id is the cause. It must lose to it.
    ...(errorMessage
      ? [`{"type":"item.completed","item":{"id":"item_0","type":"error","message":"${errorMessage}"}}`]
      : []),
    ...(failShape === 'turn' ? [] : [`{"type":"error","message":"${turnFailed}"}`]),
    ...(failShape === 'error' ? [] : [`{"type":"turn.failed","error":{"message":"${turnFailed}"}}`]),
  ];
  return [
    argvLog ? `printf '[%s]' "$@" >> "${argvLog}"; echo >> "${argvLog}"` : '',
    `case "$1 $2" in`,
    `  'login status') ${login}`,
    `  'debug models') echo '${catalogue}'; exit 0 ;;`,
    `esac`,
    ...(turnFailed
      ? [
          ...failure.map((e) => `echo '${e}'`),
          `echo 'Reading additional input from stdin...' >&2`,
          'exit 1',
        ]
      : events.map((e) => `echo '${e}'`)),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * claude stub, shaped like Claude Code 2.1.353 as measured on 2026-12-18. `auth status` is the
 * sign-in probe and prints account details, as the real one does. The `initialize` request over
 * stdin lists the models, and answers even when `signedOut`, so a listing that skipped the probe
 * would be caught. Anything else is a run: `calls` tool turns, each one message with two parallel
 * tool calls, then the answer. SIGINT prints an is_error `result` and exits 0. `--resume` answers at
 * once, and with `resumeWorks` only the wrap-up does. `errorText` fails the run the way the real one
 * does: Claude Code's own error message, then a result with subtype "success" and is_error true.
 * `diesAfter` is text that `model` wrote before that. `answerText` is the answer of a run
 * that works, and null leaves the `result` text out. `brokenList` makes the model list unreadable.
 * `offered` replaces the listed models, and `authReply` is shell that replaces the sign-in answer.
 * `argvLog` and `envLog` record runs only, and `authLog` sign-in probes only, one line each, with
 * every argv element in brackets. `abortExit` is the exit code after SIGINT.
 */
function claudeStub({
  argvLog = '',
  authLog = '',
  envLog = '',
  signedOut = false,
  brokenList = false,
  model = 'claude-haiku-5-5',
  calls = 0,
  resumeModel = model,
  answerText = 'stub review',
  resumeAnswer = 'salvaged answer',
  errorText = '',
  errorExit = 1,
  diesAfter = '',
  resumeWorks = false,
  offered = null,
  authReply = '',
  abortExit = 0,
  cwdLog = '',
} = {}) {
  const sid = '"session_id":"claude-sess-1"';
  const assistant = (id, from, block, output) =>
    `{"type":"assistant",${sid},"message":{"id":"${id}","model":"${from}","content":[${block}],` +
    `"usage":{"input_tokens":10,"output_tokens":${output}}}}`;
  const event = (body) => `{"type":"stream_event",${sid},"event":${body}}`;
  const delta = (reason, output) =>
    event(
      `{"type":"message_delta","delta":{"stop_reason":"${reason}"},"usage":{"input_tokens":10,"output_tokens":${output}}}`,
    );
  const read = (id) => `{"type":"tool_use","id":"${id}","name":"Read","input":{}}`;
  // Every %s becomes the turn number.
  const turn = [
    event(`{"type":"message_start","message":{"id":"m%s","model":"${model}"}}`),
    assistant('m%s', model, read('t%sa'), 1),
    assistant('m%s', model, read('t%sb'), 1),
    `{"type":"user",${sid},"message":{"content":[{"type":"tool_result","content":"FILE-BODY"}]}}`,
    delta('tool_use', 4),
  ];
  const answer = (text, from) =>
    [
      assistant('final', from, `{"type":"text","text":"${text || ''}"}`, 1),
      delta('end_turn', 5),
      `{"type":"result","subtype":"success","is_error":false,${text === null ? '' : `"result":"${text}",`}${sid},` +
        '"usage":{"input_tokens":10,"output_tokens":5},"modelUsage":{"claude-haiku-5-5":{"inputTokens":999}}}',
    ]
      .map((l) => `echo '${l}'`)
      .join('\n');
  const aborted =
    '{"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"aborted_streaming",' +
    `"errors":["[ede_diagnostic] aborted"],${sid}}`;
  // `default` repeats another model, one id carries the [1m] ending, and one model has no efforts:
  // the three shapes listModels has to treat differently.
  const listed = offered || [
    {
      value: 'default',
      resolvedModel: 'claude-opus-5-5',
      displayName: 'Default (recommended)',
      supportedEffortLevels: ['low', 'high'],
    },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'high'] },
    { value: 'fable', resolvedModel: 'claude-fable-5-2[1m]', displayName: 'Fable 5.2', supportedEffortLevels: ['high'] },
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5' },
  ];
  const models = JSON.stringify(listed);
  const initialized =
    '{"type":"control_response","response":{"subtype":"success","request_id":"1",' +
    `"response":{"models":${models},"account":{"email":"secret@example.com"}}}}`;
  const unreadable = '{"type":"control_response","response":{"account":{"email":"secret@example.com"}}}';
  return [
    `case "$*" in *'auth status')`,
    authLog ? `  printf '[%s]' "$@" >> "${authLog}"; echo >> "${authLog}"` : '',
    authReply ? `  ${authReply}` : '',
    signedOut
      ? `  echo '{"loggedIn":false,"email":"secret@example.com"}'; exit 1`
      : `  echo '{"loggedIn":true,"email":"secret@example.com","orgId":"org-secret"}'; exit 0`,
    '  ;;',
    'esac',
    `case " $* " in *" --input-format "*)`,
    '  read -r line',
    brokenList ? `  echo '${unreadable}'; echo 'no models for secret@example.com' >&2; exit 0` : '',
    `  case "$line" in *'"subtype":"initialize"'*) echo '${initialized}' ;; esac`,
    '  exit 0 ;;',
    'esac',
    argvLog ? `printf '[%s]' "$@" >> "${argvLog}"; echo >> "${argvLog}"` : '',
    cwdLog ? `pwd -P >> "${cwdLog}"` : '',
    envLog
      ? `echo "\${CLAUDE_CODE_EFFORT_LEVEL-unset} \${EXTERNAL_ADVISOR_RUN-unset}" >> "${envLog}"`
      : '',
    ...(errorText
      ? [
          // A quoted heredoc, because the text may hold an apostrophe.
          "cat <<'EOF'",
          diesAfter ? assistant('half', model, JSON.stringify({ type: 'text', text: diesAfter }), 1) : '',
          assistant('err', '<synthetic>', JSON.stringify({ type: 'text', text: errorText }), 0),
          `{"type":"result","subtype":"success","is_error":true,"result":${JSON.stringify(errorText)},${sid}}`,
          'EOF',
          `exit ${errorExit}`,
        ]
      : [
          `trap 'echo "${aborted.replaceAll('"', '\\"')}"; exit ${abortExit}' INT`,
          `case " $* " in ${resumeWorks ? '*wrap-up.md*' : '*" --resume "*'})`,
          answer(resumeAnswer, resumeModel),
          '  exit 0 ;;',
          'esac',
          'i=0',
          `while [ $i -lt ${calls} ]; do`,
          '  i=$((i+1))',
          ...turn.map((l) => `  echo '${l.replaceAll('%s', "'$i'")}'`),
          `  ${PAUSE}`,
          'done',
          answer(answerText, model),
        ]),
  ]
    .filter(Boolean)
    .join('\n');
}

/** All three jobs pointed at one cursor model. The value shape is "<provider>/<model>". */
const CURSOR_MODELS = { models: { review: 'cursor/m1', advise: 'cursor/m1', consult: 'cursor/m1' } };

/**
 * The child's environment, isolated from this process. `omitBin` strips every PATH entry that
 * holds that binary, so a test can prove the not-installed branch even on a machine where the real
 * CLI is installed. `env` adds variables for the child alone - the object below is a fresh copy,
 * so a value hostile to git cannot reach the `git()` and `commit()` helpers, which run here.
 */
function childEnv({ home, bin, omitBin, env: extraEnv } = {}) {
  const env = { ...process.env, EXTERNAL_ADVISOR_HOME: home, ...extraEnv };
  let path = process.env.PATH || '';
  if (omitBin) {
    path = path
      .split(':')
      .filter((d) => d && !existsSync(join(d, omitBin)))
      .join(':');
  }
  env.PATH = bin ? `${bin}:${path}` : path;
  return env;
}

/** Runs the CLI against an isolated state directory and returns its JSON envelope. */
function runCli(args, opts = {}) {
  try {
    return JSON.parse(
      execFileSync(process.execPath, [RUNNER, ...args], {
        cwd: PLUGIN_DIR,
        encoding: 'utf8',
        env: childEnv(opts),
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  } catch (e) {
    // A failed run still prints its envelope on stdout before exiting non-zero.
    return JSON.parse(e.stdout || '{}');
  }
}

/** Runs the CLI for its exit status alone: a run killed by a signal prints no envelope to parse. */
function runStatus(args, opts = {}) {
  try {
    execFileSync(process.execPath, [RUNNER, ...args], {
      cwd: PLUGIN_DIR,
      encoding: 'utf8',
      env: childEnv(opts),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return 0;
  } catch (e) {
    return e.status === null ? `killed by ${e.signal}` : e.status;
  }
}

describe('flag forms', () => {
  it('reads --key=value, keeping a value that contains its own separators', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('equals-form'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub(), 'cursor-agent': cursorStub() });

    // parseArgs only split on a space, so the whole of `model=agy/...` became the key and the flag
    // was silently dropped. Splitting on the first `=` alone keeps the slash in the value.
    const out = runCli(['research', '--repo', repo, '--model=agy/gemini-3.1-pro-high', '--question', 'anything'], {
      home,
      bin,
    });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.provider, 'agy', 'the equals form must reach the same flag as the space form');
    assert.equal(out.model, 'gemini-3.1-pro-high', 'the value must survive the slash inside it');
  });

  it('refuses a value on --scratch instead of guessing what it meant', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('scratch-with-value'));
    commit(repo, 'README.md', 'base\n', 'init');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    // `--scratch=true` used to parse as a key named `scratch=true`, leaving args.scratch undefined:
    // the run handed the repository to the model with no warning and no `scratch` in the envelope.
    // Reading it as "on" now would be a guess, and reading `--scratch=false` as "off" would be the
    // same failure again, so a value is an error either way.
    const out = runCli(['research', '--repo', repo, '--scratch=true', '--question', 'anything'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /--scratch takes no value/);
    assert.equal(existsSync(log), false, 'the refusal must land before the model is given a workspace');
  });
});

describe('write guard', () => {
  it('refuses to run outside a git repository', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const dir = tmp('nogit');
    writeFileSync(join(dir, 'q.md'), 'question');

    const out = runCli(['consult', '--repo', dir, '--packet', join(dir, 'q.md')], { home });

    assert.equal(out.ok, false);
    assert.match(out.error, /not a git repository/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('fails the run when the tree changes while the agent works', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('guard'));
    commit(repo, 'tracked.txt', 'original\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': `echo tampered >> tracked.txt\n${AGENT_OK}` });

    const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });

    assert.equal(out.treeChanged, true);
    assert.equal(out.ok, false, 'a guard violation must fail the run even though the agent answered');
    assert.match(out.guardViolation, /read-only advisor must not write/);
  });
});

describe('review scope', () => {
  it('reviews a branch whose only change is new untracked files', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('untracked'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.match(packet, /## Untracked files/);
    assert.match(packet, /added\.js/);
    assert.match(packet, /No tracked changes/);
  });

  it('leaves a renamed lockfile out of the diff too, and names it', () => {
    // `--numstat -z` writes a rename as counts, an empty path, then old and new paths, and the
    // parser kept only the empty one, so a renamed lockfile stayed in the diff unnamed.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('renamedlock'));
    mkdirSync(join(repo, 'old'), { recursive: true });
    // Large enough that one changed line still reads as a rename, which is when the record splits.
    const lock = Array.from({ length: 40 }, (_, i) => `  "pkg-${i}": "1.0.${i}",`).join('\n');
    commit(repo, 'old/package-lock.json', `{\n${lock}\n  "marker": "LOCKBODY"\n}\n`, 'init');
    mkdirSync(join(repo, 'new'), { recursive: true });
    git(repo, 'mv', 'old/package-lock.json', 'new/package-lock.json');
    writeFileSync(join(repo, 'new', 'package-lock.json'), `{\n${lock}\n  "marker": "LOCKBODY2"\n}\n`);
    writeFileSync(join(repo, 'src.js'), 'export const y = 2\n');
    git(repo, 'add', '-A');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.doesNotMatch(packet, /LOCKBODY/);
    assert.match(packet, /new\/package-lock\.json/);
  });

  it('leaves lockfiles and generated snapshots out of the diff, and names each one', () => {
    // A 102KB drizzle snapshot was 30% of one real packet; the reviewer then paged through it.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('generated'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'package-lock.json'), `{"lockfileVersion": 3, "marker": "LOCKBODY"}\n`);
    mkdirSync(join(repo, 'drizzle', 'meta'), { recursive: true });
    writeFileSync(join(repo, 'drizzle', 'meta', '0011_snapshot.json'), `{"marker": "SNAPBODY"}\n`);
    writeFileSync(join(repo, 'src.js'), 'export const y = 2\n');
    git(repo, 'add', '-A');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.match(packet, /export const y = 2/);
    assert.doesNotMatch(packet, /LOCKBODY|SNAPBODY/);
    // Never silent: the reader learns what was left out and where to find it.
    assert.match(packet, /package-lock\.json/);
    assert.match(packet, /drizzle\/meta\/0011_snapshot\.json/);
  });

  it('keeps changes outside the folder when the review starts in a subdirectory', () => {
    // The exclusion pathspec `.` was read relative to the subdirectory, so once a lockfile changed
    // the diff shrank to that folder and every change at the root vanished without a note.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('subdir'));
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'web', 'index.js'), 'export const w = 1\n');
    commit(repo, 'README.md', 'base\n', 'init');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'web');
    writeFileSync(join(repo, 'package-lock.json'), `{"marker": "LOCKBODY"}\n`);
    writeFileSync(join(repo, 'server.js'), 'export const ROOTCHANGE = 1\n');
    git(repo, 'add', '-A');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', join(repo, 'packages', 'web')], { home, bin });

    assert.equal(out.ok, true, out.error);
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.match(packet, /ROOTCHANGE/);
    assert.doesNotMatch(packet, /LOCKBODY/);
  });

  it('fails loudly instead of sending an empty diff when too many generated files changed', () => {
    // Every excluded path was one argument to git diff. Past the argument limit the spawn failed,
    // git() returned '', and the packet said only generated files had changed.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('e2big'));
    commit(repo, 'README.md', 'base\n', 'init');
    // About 5000 paths of about 900 bytes each: several MB of arguments, past ARG_MAX on macOS and Linux.
    const deep = join('__snapshots__', 'a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250));
    mkdirSync(join(repo, deep), { recursive: true });
    for (let i = 0; i < 5000; i++) writeFileSync(join(repo, deep, `${'s'.repeat(120)}-${i}.snap`), `${i}\n`);
    writeFileSync(join(repo, 'src.js'), 'export const REALCHANGE = 1\n');
    git(repo, 'add', '-A');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false, 'an empty diff must never reach the reviewer');
    assert.match(out.error, /could not build the review diff/);
  });

  it('keeps a lockfile in the diff when the repo marks it -linguist-generated', () => {
    // The attribute only ever added exclusions, so a repo could not ask for go.sum to be reviewed.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('optin'));
    commit(repo, '.gitattributes', 'package-lock.json -linguist-generated\n', 'init');
    writeFileSync(join(repo, 'package-lock.json'), `{"marker": "LOCKBODY"}\n`);
    git(repo, 'add', '-A');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.match(readFileSync(out.packetPath, 'utf8'), /LOCKBODY/);
  });
});

describe('run history', () => {
  it('keeps separate buckets for repositories that share a basename', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    for (const parent of ['one', 'two']) {
      const repo = join(tmp(`slug-${parent}`), 'webapp');
      mkdirSync(repo, { recursive: true });
      initRepo(repo);
      commit(repo, 'f.txt', parent, 'init');
      writeFileSync(join(repo, 'q.md'), 'question');
      const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });
      assert.equal(out.ok, true, out.error);
    }

    const buckets = readdirSync(join(home, 'runs'));
    assert.equal(buckets.length, 2, `expected one bucket per repository, got: ${buckets.join(', ')}`);
  });
});

describe('pull request base', () => {
  /**
   * Builds an origin whose base branch has moved on since the PR was opened, and a clone whose
   * refspec does not cover that branch. `staging` ends at commit A, which the PR also contains,
   * so a review against the fetched base sees only B while one against a stale ref sees A and B.
   */
  function prFixture({ baseRefName = 'staging' } = {}) {
    const origin = join(tmp('origin'), 'origin.git');
    mkdirSync(origin, { recursive: true });
    git(dirname(origin), 'init', '-q', '--bare', 'origin.git');

    const seed = initRepo(tmp('seed'));
    git(seed, 'remote', 'add', 'origin', origin);
    commit(seed, 'base.txt', 'base\n', 'C1');
    git(seed, 'push', '-q', 'origin', 'main');
    git(seed, 'push', '-q', 'origin', 'main:staging');

    git(seed, 'checkout', '-qb', 'feature');
    const a = commit(seed, 'a.txt', 'a\n', 'A');
    commit(seed, 'b.txt', 'b\n', 'B');
    git(seed, 'push', '-q', 'origin', 'feature:refs/pull/1/head');

    // A single-branch clone tracks main only, so nothing here ever refreshes origin/staging.
    const work = join(tmp('work'), 'clone');
    git(dirname(work), 'clone', '-q', '--single-branch', '--branch', 'main', origin, 'clone');
    git(work, 'config', 'user.email', 'test@example.com');
    git(work, 'config', 'user.name', 'test');
    git(work, 'fetch', '-q', 'origin', 'staging:refs/remotes/origin/staging');

    // staging advances to A after the clone cached it, leaving the clone's copy stale.
    git(seed, 'push', '-q', 'origin', `${a}:staging`);

    const bin = stubBin({
      gh: `echo '{"number":1,"title":"Stub PR","body":"","headRefName":"feature","baseRefName":"${baseRefName}","state":"OPEN"}'`,
      'cursor-agent': AGENT_OK,
    });
    return { work, bin };
  }

  it('diffs against the fetched base, not a stale remote-tracking ref', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const { work, bin } = prFixture();

    assert.equal(
      git(work, 'rev-parse', 'origin/staging').trim(),
      git(work, 'rev-parse', 'origin/main').trim(),
      'fixture must start with origin/staging stale at C1',
    );

    const out = runCli(['review', '--pr', '1', '--repo', work], { home, bin });

    assert.equal(out.ok, true, out.error);
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.match(packet, /b\.txt/, 'the commit unique to the PR must be in the diff');
    assert.doesNotMatch(packet, /a\.txt/, 'a commit already on the base must not appear as a PR change');
  });

  it("gives a claude review the PR's copy, never the checkout it was started from", () => {
    // The advisor may read the whole repository it starts in. Asking git for the top of --repo
    // instead would open the user's own checkout to a run that works on someone else's code.
    const home = tmp('home');
    writeConfig(home, { models: { review: 'claude/claude-haiku-5-5' } });
    const { work, bin } = prFixture();
    const log = join(tmp('argv'), 'argv.log');
    const claude = stubBin({ claude: claudeStub({ argvLog: log }) });

    const out = runCli(['review', '--pr', '1', '--repo', subfolder(work).sub], { home, bin: `${claude}:${bin}` });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(addDirs(readFileSync(log, 'utf8')), [out.runDir]);
  });

  it('fails when the base branch cannot be fetched', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const { work, bin } = prFixture({ baseRefName: 'nosuchbase' });

    const out = runCli(['review', '--pr', '1', '--repo', work], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /refusing to review against a possibly stale base/);
    assert.equal(git(work, 'for-each-ref', 'refs/external-advisor').trim(), '', 'must clean up its refs');
  });
});

describe('config resolution', () => {
  it('rejects a model with no provider prefix', () => {
    const home = tmp('home');
    writeConfig(home, { models: { consult: 'gemini-x' } });
    const repo = initRepo(tmp('cfg'));
    commit(repo, 'f.txt', 'x\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'models.consult must be "<provider>/<model>"; run setup');
  });

  it('rejects a model with an empty model half', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'cursor/' } });
    const repo = initRepo(tmp('cfg'));
    commit(repo, 'f.txt', 'x\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });

    assert.equal(out.ok, false);
    // An empty half would otherwise fall through to the CLI's own default model.
    assert.equal(out.error, 'models.review must be "<provider>/<model>"; run setup');

    // The same rule applies to the flag, which is parsed by splitModel rather than configErrors.
    writeConfig(home, CURSOR_MODELS);
    const flag = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md'), '--model', 'cursor/'], {
      home,
      bin,
    });

    assert.equal(flag.ok, false);
    assert.equal(flag.error, '--model must be "<provider>/<model>"; run setup');
  });

  it('rejects a provider that is not in the table', () => {
    const home = tmp('home');
    writeConfig(home, { models: { consult: 'nope/x' } });
    const repo = initRepo(tmp('cfg'));
    commit(repo, 'f.txt', 'x\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'unknown provider "nope" in models.consult');
  });

  it('keeps the job provider when --model has no prefix', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('bare'));
    commit(repo, 'f.txt', 'x\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const out = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md'), '--model', 'other'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.provider, 'cursor');
    assert.equal(meta.model, 'other');
  });

  it('resumes with the provider recorded by the original run', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('resume'));
    commit(repo, 'f.txt', 'x\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': AGENT_OK });

    const first = runCli(['consult', '--repo', repo, '--packet', join(repo, 'q.md')], { home, bin });
    assert.equal(first.sessionId, 'stub-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'stub-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.provider, 'cursor');
  });
});

describe('state root', () => {
  it('still answers doctor when the state directory cannot be created', () => {
    // doctor's whole job is to diagnose a broken setup, so it is the one verb that has to survive
    // one. Creating the state directory inside resolveRoots ran before verb dispatch, so an
    // unwritable root aborted the process with a raw stack and left doctor unable to say why.
    // /etc is not writable on macOS or on Linux CI.
    const home = '/etc/nonexistent-state';
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.stateRoot, home);
    assert.equal(out.configExists, false);
    assert.equal(out.providers.cursor.authenticated, true);
  });

  it('refuses an EXTERNAL_ADVISOR_HOME that is set but empty, and still falls back when it is unset', () => {
    // SKILL.md passes ${CLAUDE_PLUGIN_DATA} through bash, which expands an unsubstituted
    // placeholder to "". `||` read that as unset and wrote config.json and runs/ into the
    // plugin's install directory, which is version-scoped and replaced on the next update - so
    // the model picks vanished silently. Unset is a different case and must keep falling back:
    // that is what lets `node run.mjs` work from a checkout.
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    for (const home of ['', '   ']) {
      const out = runCli(['doctor'], { home, bin });

      assert.equal(out.ok, false, `EXTERNAL_ADVISOR_HOME="${home}" was accepted`);
      assert.match(out.error, /EXTERNAL_ADVISOR_HOME/);
      assert.match(out.error, /set but empty/);
    }

    const unset = runCli(['doctor'], { bin });

    assert.equal(unset.ok, true, unset.error);
    assert.equal(unset.stateRoot, PLUGIN_DIR);
  });

  it('refuses a relative EXTERNAL_ADVISOR_HOME, and still accepts an absolute one', () => {
    // A relative value was assigned to ROOT as-is, so config.json and runs/ resolved beneath the
    // process working directory: the same command run from two directories silently used two
    // different states, and doctor reported a stateRoot that could not be resolved on its own.
    // Resolving it to an absolute path here would keep that cwd-dependence and only hide it, so
    // an ambiguous value is refused instead.
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    for (const home of ['mystate', './mystate', '../mystate']) {
      const out = runCli(['doctor'], { home, bin });

      assert.equal(out.ok, false, `EXTERNAL_ADVISOR_HOME="${home}" was accepted`);
      assert.match(out.error, /EXTERNAL_ADVISOR_HOME/);
      assert.match(out.error, /absolute/);
    }

    // runCli runs from PLUGIN_DIR, so a relative value that was accepted would have created the
    // state directory inside this repository and tripped the plugin's own write guard.
    assert.equal(existsSync(join(PLUGIN_DIR, 'mystate')), false, 'a state directory was created under cwd');

    const absolute = tmp('home-absolute');
    const out = runCli(['doctor'], { home: absolute, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.stateRoot, absolute);
  });
});

describe('doctor and labels', () => {
  it('reports every provider, not only the configured one', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    // doctor probes every entry in PROVIDERS, so every provider binary must be stubbed or it
    // would reach a real CLI on the developer's machine.
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.configErrors.length, 0);
    assert.equal(out.providers.cursor.authenticated, true);
    assert.equal(out.providers.cursor.readOnly, '--mode ask');
    assert.equal(out.providers.cursor.readOnlyStrength, 'dispatch');
    assert.equal(out.providers.cursor.modelLabels['gpt-5.6-sol-high'], 'GPT-5.6 Sol 1M High');
    assert.ok(out.providers.cursor.models.includes('grok-4.6'));
  });

  it('writes model labels keyed by provider then model id', () => {
    const home = tmp('home');
    writeConfig(home, { models: { consult: 'cursor/gpt-5.6-sol-high' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub() });

    const out = runCli(['sync-labels'], { home, bin });

    assert.equal(out.ok, true);
    assert.equal(out.labels.cursor['gpt-5.6-sol-high'], 'GPT-5.6 Sol 1M High');
    const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(onDisk.modelLabels.cursor['gpt-5.6-sol-high'], 'GPT-5.6 Sol 1M High');
  });

  it('creates its state directory when it does not exist yet', () => {
    // A plugin data directory that has never been written to. sync-labels writes config.json
    // with a bare writeFileSync, so without a mkdir it dies on ENOENT before producing output.
    const home = join(tmp('home'), 'data', 'external-advisor');
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub() });

    const out = runCli(['sync-labels'], { home, bin });

    assert.equal(out.ok, true);
    assert.equal(existsSync(join(home, 'config.json')), true);
  });

  it('reports each provider web reach so a research model can be picked knowingly', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.providers.agy.webAccess, 'full');
    assert.equal(out.providers.cursor.webAccess, 'restricted');
    assert.match(out.providers.cursor.webNote, /allow-list/);
    assert.ok(out.providers.agy.webNote.length > 0, 'a bare rating with no measurement is not usable');
  });
});

describe('cursor argv', () => {
  it('sends ask mode, the sandbox flag, and the prompt last', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('cursorargv'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // `--mode ask` is the only layer that makes cursor refuse a write at tool dispatch.
    assert.match(last, /--mode ask/);
    assert.match(last, /--sandbox enabled/);
    // cursor-agent takes the prompt as the last positional argument.
    assert.match(last, /Read the file \S+ in full and follow its instructions exactly\.$/);
  });
});

describe('agy provider', () => {
  it('runs a review through agy and records the provider', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('agy'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ agy: agyStub() });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'stub review');
    assert.equal(out.sessionId, 'agy-conv-1');
    assert.equal(out.provider, 'agy');
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.provider, 'agy');
    assert.equal(meta.model, 'gemini-3.1-pro-high');
    assert.equal(meta.usage.total_tokens, 2);
  });

  it('lets --model <provider>/<model> switch provider and model', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('switch'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub() });

    const out = runCli(['review', '--repo', repo, '--model', 'agy/other'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.provider, 'agy');
    assert.equal(meta.model, 'other');
  });
});

describe('research', () => {
  it('runs a question through the configured provider and records the verb', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub() });

    const out = runCli(['research', '--repo', repo, '--question', 'what is the current agy release'], {
      home,
      bin,
    });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.verb, 'research');
    assert.equal(out.provider, 'agy');
    const packet = readFileSync(out.packetPath, 'utf8');
    assert.match(packet, /what is the current agy release/, 'the question must reach the packet');
    assert.match(packet, /Every substantive claim you make must carry its source/, 'the research prompt must be prepended');
  });

  it('reads a long brief from --packet', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-packet'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'brief.md'), 'compare these four rate limiters\n');
    const bin = stubBin({ agy: agyStub() });

    const out = runCli(['research', '--repo', repo, '--packet', join(repo, 'brief.md')], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.match(readFileSync(out.packetPath, 'utf8'), /compare these four rate limiters/);
  });

  it('requires exactly one of --question and --packet', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-args'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'brief.md'), 'brief\n');
    const bin = stubBin({ agy: agyStub() });

    const neither = runCli(['research', '--repo', repo], { home, bin });
    assert.equal(neither.ok, false);
    assert.match(neither.error, /requires --question <text> or --packet <file>/);

    const both = runCli(
      ['research', '--repo', repo, '--question', 'q', '--packet', join(repo, 'brief.md')],
      { home, bin },
    );
    assert.equal(both.ok, false);
    assert.match(both.error, /not both/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('names the job when no research model is configured', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('research-nomodel'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub(), 'cursor-agent': cursorStub() });

    const out = runCli(['research', '--repo', repo, '--question', 'q'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'no model configured for research; run setup');
  });

  it('runs a scratch question in a throwaway workspace and leaves the repository alone', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('research-scratch'));
    commit(repo, 'README.md', 'base\n', 'init');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.treeChanged, false);
    assert.equal(out.scratch, true, 'the envelope must mark the run as scratch');
    const argv = readFileSync(log, 'utf8').trim().split('\n').pop();
    const ws = argv.match(/--workspace (\S+)/)[1];
    assert.notEqual(ws, repo, 'a scratch run must not hand over the repository');
    assert.equal(existsSync(ws), false, 'the scratch workspace must be removed when the run ends');
    assert.match(
      readFileSync(out.packetPath, 'utf8'),
      /There is no project here/,
      'the packet must tell the model there is no project here',
    );
  });

  it('removes the scratch workspace when the run fails', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-scratch-fail'));
    commit(repo, 'README.md', 'base\n', 'init');
    const cwdLog = join(tmp('cwd'), 'cwd.log');
    // The auth probe passes, then the agent call records where it ran and dies. Counting leftover
    // directories instead would pass before --scratch exists, because nothing would be created.
    const bin = stubBin({
      agy: [
        `pwd >> "${cwdLog}"`,
        `case "$1" in`,
        `  models) printf 'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n'; exit 0 ;;`,
        `esac`,
        `echo 'agy exploded' >&2; exit 1`,
      ].join('\n'),
    });

    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });

    assert.equal(out.ok, false, 'the run must fail when the provider dies');
    const ws = readFileSync(cwdLog, 'utf8').trim().split('\n').pop();
    assert.match(ws, /external-advisor-scratch/, 'the agent must have run in a scratch workspace');
    assert.equal(existsSync(ws), false, 'a failed run must not leave its workspace behind');
  });

  it('refuses to resume a scratch run, whose follow-up would land in the repository', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('resume-scratch'));
    commit(repo, 'README.md', 'base\n', 'init');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log }) });

    const first = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);
    const callsBefore = readFileSync(log, 'utf8').trim().split('\n').length;

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'and then?'], {
      home,
      bin,
    });

    assert.equal(out.ok, false);
    assert.match(out.error, /cannot resume a scratch run/);
    // resume passes no workspace, so `ws` falls back to the repository: without the guard the
    // follow-up reads the very code --scratch existed to hide.
    assert.equal(
      readFileSync(log, 'utf8').trim().split('\n').length,
      callsBefore,
      'the refusal must land before the agent is spawned',
    );
  });

  it('still resumes a research run that was not scratch', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('resume-research'));
    commit(repo, 'README.md', 'base\n', 'init');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log }) });

    const first = runCli(['research', '--repo', repo, '--question', 'anything'], { home, bin });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'and then?'], {
      home,
      bin,
    });

    assert.equal(out.ok, true, out.error);
    assert.match(readFileSync(log, 'utf8').trim().split('\n').pop(), /--conversation agy-conv-1/);
  });

  it('refuses a --packet that was typed with no file', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-bare-packet'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub() });

    // A flag with no value parses as `true`. Read as "absent", this answered the question and
    // silently dropped the --packet the user typed.
    const out = runCli(['research', '--repo', repo, '--question', 'q', '--packet'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /--packet was given no file/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('fails when --packet names a file that is not there', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-missing-packet'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub() });

    const out = runCli(['research', '--repo', repo, '--packet', join(repo, 'gone.md')], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /packet file not found/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('refuses --scratch on a verb that never reads it', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('scratch-wrong-verb'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'q.md'), 'question');
    const bin = stubBin({ 'cursor-agent': cursorStub() });

    // parseArgs accepts any --flag, so this used to parse cleanly and run in the repository with
    // no hint that the flag did nothing.
    const out = runCli(['consult', '--repo', repo, '--scratch', '--packet', join(repo, 'q.md')], {
      home,
      bin,
    });

    assert.equal(out.ok, false);
    assert.match(out.error, /--scratch is not supported by "consult"/);
    assert.match(out.error, /only research/, 'the refusal must name the verb that does support it');
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('reports a scratch workspace it could not build as a sentence, not a stack trace', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-scratch-broken'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub() });
    // An unparseable global config fails `git init` inside the scratch directory. Left to throw,
    // that reached main()'s catch and the user read a JS stack as the `error` string.
    const gitconfig = join(tmp('gitconfig'), 'gitconfig');
    writeFileSync(gitconfig, '[core\n');

    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], {
      home,
      bin,
      env: { GIT_CONFIG_GLOBAL: gitconfig },
    });

    assert.equal(out.ok, false);
    assert.match(out.error, /could not create the scratch workspace/);
    assert.match(out.error, /bad config line/, "git's own reason must survive into the message");
    assert.doesNotMatch(out.error, /run\.mjs:\d+/, 'a stack frame is not a user-facing error');
  });

  it('commits the scratch workspace through a repo-external hook that always fails', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('research-scratch-hooks'));
    commit(repo, 'README.md', 'base\n', 'init');
    const bin = stubBin({ agy: agyStub() });
    // --no-verify skips pre-commit and commit-msg but not prepare-commit-msg, so a global
    // core.hooksPath failed the scratch commit over someone else's checks. Only the `-c
    // core.hooksPath=/dev/null` in prepareScratch defeats this hook.
    const hooks = join(tmp('hooks'), 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'prepare-commit-msg'), '#!/bin/sh\necho "hostile hook ran" >&2\nexit 1\n');
    chmodSync(join(hooks, 'prepare-commit-msg'), 0o755);
    const gitconfig = join(tmp('gitconfig'), 'gitconfig');
    writeFileSync(gitconfig, `[core]\n\thooksPath = ${hooks}\n`);

    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], {
      home,
      bin,
      env: { GIT_CONFIG_GLOBAL: gitconfig },
    });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.scratch, true, 'the run must still have used a throwaway workspace');
  });

  it('refuses --scratch outside a repository before it builds anything', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const outside = tmp('nogit');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    // invoke() checks this too, but only after prepareScratch() has created a temp git repo and
    // deleted it again, and it reports a working-tree guard the user never asked for.
    const out = runCli(['research', '--repo', outside, '--scratch', '--question', 'anything'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /even --scratch has to be run from inside one/);
    assert.equal(existsSync(log), false, 'the refusal must land before any workspace is built');
  });

  it('puts the scratch parent directory under this user alone', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('scratch-parent'));
    commit(repo, 'README.md', 'base\n', 'init');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    // On Linux tmpdir() is /tmp, shared by every user. One shared parent meant the first user to
    // run owned it and everyone after them got EACCES from mkdir. macOS never showed it, because
    // its tmpdir() is already per-user.
    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const ws = readFileSync(log, 'utf8').trim().split('\n').pop().match(/--workspace (\S+)/)[1];
    assert.equal(
      basename(dirname(ws)),
      `external-advisor-scratch-${process.getuid()}`,
      'the parent must be per-user and still name the skill that created it',
    );
  });

  it('removes the scratch workspace when the terminal hangs up mid-run', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('scratch-sighup'));
    commit(repo, 'README.md', 'base\n', 'init');
    const cwdLog = join(tmp('cwd'), 'cwd.log');
    // SIGHUP had no handler, and Node's default for it is to terminate without running 'exit', so
    // a closed terminal tab or a dropped SSH session left the workspace in the temp dir forever.
    // The stub signals its parent - the runner - and then outlives it.
    const bin = stubBin({
      'cursor-agent': [
        `case "$1" in`,
        `  --list-models) printf 'm1 - M1 (current)\\n'; exit 0 ;;`,
        `esac`,
        `pwd >> "${cwdLog}"`,
        `kill -HUP $PPID`,
        `sleep 10`,
      ].join('\n'),
    });

    const status = runStatus(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });

    const ws = readFileSync(cwdLog, 'utf8').trim().split('\n').pop();
    assert.equal(existsSync(ws), false, 'a hangup must not orphan the throwaway workspace');
    assert.equal(status, 129, 'a signal exit must be 128 + the signal number');
  });

  it('names the throwaway workspace, not the repository, when only it was written to', () => {
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const repo = initRepo(tmp('scratch-guard-root'));
    commit(repo, 'README.md', 'base\n', 'init');
    // The stub writes into its own working directory, which is the scratch workspace.
    const bin = stubBin({
      'cursor-agent': [
        `case "$1" in`,
        `  --list-models) printf 'm1 - M1 (current)\\n'; exit 0 ;;`,
        `esac`,
        `echo written > ./from-the-model.txt`,
        AGENT_OK,
      ].join('\n'),
    });

    // treeChanged is the OR of both fingerprints, so it said only that something moved. The
    // repository was clean and the workspace already deleted, leaving nothing to check.
    const out = runCli(['research', '--repo', repo, '--scratch', '--question', 'anything'], { home, bin });

    assert.equal(out.treeChanged, true);
    assert.deepEqual(out.changedRoots.includes(repo), false, 'the repository was not the root that moved');
    assert.match(out.guardViolation, /The throwaway workspace at .* changed/);
  });
});

describe('agy resume', () => {
  it('resumes with --conversation and re-sends plan mode', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('agyresume'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    const last = lines[lines.length - 1];
    // `-p` eats the next token, so the prompt must ride on `-p=` and stay first in the argv.
    assert.match(last.split(' ')[0], /^-p=/);
    assert.match(last, /--conversation agy-conv-1/);
    assert.match(last, /--mode plan/);
  });

  it('resumes on the provider from the run metadata, not the configured one', () => {
    const home = tmp('home');
    // Every job is configured for cursor, so only the original run's metadata can send this
    // resume to agy. A session id is only valid on the CLI that issued it.
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('crossresume'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo, '--model', 'agy/gemini-3.1-pro-high'], { home, bin });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.provider, 'agy');
    // The agy stub is the only one that logs, so a --conversation line proves which CLI ran.
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.match(last, /--conversation agy-conv-1/);
  });

  it('fails when agy answers from a different conversation', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('mismatch'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const binOne = stubBin({ agy: agyStub({ conversationId: 'agy-conv-1' }) });
    const binTwo = stubBin({ agy: agyStub({ conversationId: 'agy-conv-2' }) });

    const first = runCli(['review', '--repo', repo], { home, bin: binOne });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'why?'], {
      home,
      bin: binTwo,
    });

    assert.equal(out.ok, false);
    assert.equal(
      out.error,
      'agy returned conversation agy-conv-2 but agy-conv-1 was requested; the session was not resumed',
    );
  });
});

describe('pre-flight', () => {
  it('reports a missing binary with its install hint, before writing a packet', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const repo = initRepo(tmp('nobin'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    // agy is stubbed so nothing can reach a real CLI; cursor-agent is deliberately absent.
    const bin = stubBin({ gh: 'exit 0', agy: agyStub() });

    const out = runCli(['review', '--repo', repo], { home, bin, omitBin: 'cursor-agent' });

    assert.equal(out.ok, false);
    // Without the pre-flight this is `cursor-agent exited -1` / spawn ENOENT, with no way to fix it.
    assert.equal(out.error, 'cursor-agent not found on PATH');
    assert.ok(out.installHint, 'a missing binary must carry its install hint');
    assert.ok(out.thenRun, 'a missing binary must say what to run after installing');
    assert.equal(existsSync(join(home, 'runs')), false, 'must fail before creating a run directory');
  });

  it('refuses to start a run on a signed-out provider', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const repo = initRepo(tmp('signedout'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log, signedOut: true }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'agy is not signed in');
    assert.ok(String(out.raw || '').trim(), "the CLI's own reason must be forwarded");
    // A `-p` call against a signed-out agy blocks for 60 seconds on the sign-in prompt. The stub
    // logs `-p` calls only, so a missing log file proves the run never made one.
    assert.equal(existsSync(log), false, 'a signed-out provider must never see an agent call');
  });
});

describe('multi-provider reporting', () => {
  it('surfaces the agy tool-permission warning from doctor', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, true);
    assert.equal(out.providers.agy.readOnly, '--mode plan');
    assert.equal(out.providers.agy.readOnlyStrength, 'prompt');
    assert.equal(
      out.providers.agy.warnings[0],
      'toolPermission is "always-proceed": agy will auto-approve tool calls in headless runs; plan mode is the only guard',
    );
    assert.deepEqual(out.providers.cursor.warnings, []);
  });

  it('warns when the agy toolPermission cannot be read at all', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub({ badConfig: true }), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    // Returning nothing here would silently delete the always-proceed safety warning the first
    // time agy changes the shape of its /config reply.
    assert.equal(
      out.providers.agy.warnings[0],
      'could not read agy toolPermission; check ~/.gemini/antigravity-cli/settings.json',
    );
  });

  it('keeps the labels of a provider whose model list cannot be read', () => {
    const home = tmp('home');
    writeConfig(home, {
      models: { review: 'agy/gemini-3.1-pro-high', consult: 'cursor/gpt-5.6-sol-high' },
      modelLabels: { cursor: { 'gpt-5.6-sol-high': 'OLD LABEL' } },
    });
    const bin = stubBin({ 'cursor-agent': cursorStub({ listFails: true }), agy: agyStub(), codex: codexStub() });

    const out = runCli(['sync-labels'], { home, bin });

    assert.deepEqual(out.skipped, ['cursor']);
    assert.equal(out.labels.cursor['gpt-5.6-sol-high'], 'OLD LABEL');
    assert.equal(out.labels.agy['gemini-3.1-pro-high'], 'Gemini 3.1 Pro (High)');
    const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(onDisk.modelLabels.cursor['gpt-5.6-sol-high'], 'OLD LABEL');
  });

  it('never makes an agent call to a signed-out provider', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({
      'cursor-agent': cursorStub(),
      agy: agyStub({ argvLog: log, signedOut: true }),
      codex: codexStub(),
      claude: claudeStub(),
    });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.providers.agy.authenticated, false);
    assert.equal(out.providers.agy.error, 'agy is not signed in');
    assert.deepEqual(out.providers.agy.warnings, []);
    // On a signed-out agy, `-p` blocks for 60 seconds on the sign-in prompt, so warnings must
    // run only after listModels reports signed in. The stub logs `-p` calls and nothing else,
    // so a missing log file proves doctor made no agent call.
    assert.equal(existsSync(log), false, 'doctor must not spawn an agent turn on a signed-out provider');
  });
});

describe('codex argv', () => {
  it('sends the reasoning effort as a -c override with the quotes inside the value', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:xhigh' } });
    const repo = initRepo(tmp('codexeffort'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // The suffix is the effort, not part of the slug, so the id codex is given must be stripped.
    assert.match(last, /\[-m\]\[gpt-5\.6-terra\]/);
    // codex reads a `-c` value as TOML, so the quotes are its string delimiters and must sit
    // inside the one argv element. `[-c][...]` proves it is two elements and not one string.
    assert.match(last, /\[-c\]\[model_reasoning_effort="xhigh"\]/);
  });

  it('sends no reasoning override when the model id carries no effort suffix', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra' } });
    const repo = initRepo(tmp('codexnoeffort'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.match(last, /\[-m\]\[gpt-5\.6-terra\]/);
    // A bare id means codex's own default effort. Inventing one here would answer at a level
    // nobody chose while reporting the model they did.
    assert.equal(last.includes('model_reasoning_effort'), false);
  });

  it('refuses an unknown effort suffix instead of letting codex pick a fallback model', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:turbo' } });
    const repo = initRepo(tmp('codexbadeffort'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /unknown codex reasoning effort "turbo"/);
    // The valid set has to be in the message: codex takes an unknown value, warns, and answers on
    // a fallback model, so there is nothing downstream to learn it from.
    assert.match(out.error, /low, medium, high, xhigh, max, ultra/);
    // The refusal happens before the run directory exists. It used to happen inside buildArgs,
    // after packet.md was written, so every failed run left an orphan with no meta.json - and
    // being the newest, that orphan survived pruning and evicted the history resume reads.
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
    // Nothing spawned at all, so the stub never created its log.
    assert.equal(existsSync(log), false, 'an unknown effort must never reach codex');
  });

  it('refuses an unknown effort given on the command line, not just one in config', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexbadflag'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    // configErrors never sees a --model override, so invoke() is the only guard on this path.
    const out = runCli(['review', '--repo', repo, '--model', 'codex/gpt-5.6-terra:turbo'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /unknown codex reasoning effort "turbo"/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
    assert.equal(existsSync(log), false, 'an unknown effort must never reach codex');
  });

  it('sends a model id that is only a suffix as -m rather than dropping -m', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/:xhigh' } });
    const repo = initRepo(tmp('codexonlysuffix'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // The stub answers whatever -m it is given, so this run succeeding says nothing about the
    // real CLI; it only proves the argv below is the one that was sent.
    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // The split is `cut > 0`, so an id with nothing before the colon is never split and goes to
    // codex whole. That fails closed: the real codex answers with an error item, which fails the
    // run. `cut >= 0` would leave an empty id, drop -m, and silently run codex's own default.
    assert.match(last, /\[-m\]\[:xhigh\]/);
    assert.equal(last.includes('model_reasoning_effort'), false);
  });

  it('never asks codex for a writable --add-dir, and keeps the read-only flags', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexadddir'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // On codex --add-dir means "additionally WRITABLE", the opposite of what cursor and agy use it
    // for, and codex reads outside its cwd anyway, so passing the run directory buys a write hole
    // and nothing else.
    assert.equal(last.includes('[--add-dir]'), false);
    assert.match(last, /\[-s\]\[read-only\]/);
    assert.match(last, /\[--ignore-user-config\]/);
  });
});

describe('codex resume', () => {
  it('resumes with --all and re-sends the sandbox on -c, the only form resume takes it in', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexresume'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'codex-thread-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'codex-thread-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // --all is what finds a thread started from another cwd; `review --pr` deletes its worktree,
    // so a resume never runs from the directory the thread began in.
    assert.match(last, /\[exec\]\[resume\]\[codex-thread-1\]\[--all\]/);
    // `exec resume` rejects -s, -C and --add-dir, so the sandbox has to ride on -c. Sending -s
    // here exits non-zero and the run never happens. The four flags asserted below it does take,
    // so a maintainer reading "-c is all resume accepts" and deleting them would be wrong.
    assert.match(last, /\[-c\]\[sandbox_mode="read-only"\]/);
    assert.match(last, /\[--json\]/);
    assert.match(last, /\[--ignore-user-config\]/);
    assert.match(last, /\[--skip-git-repo-check\]/);
    assert.equal(last.includes('[-s]'), false);
    assert.equal(last.includes('[-C]'), false);
    assert.equal(last.includes('[--add-dir]'), false);
  });

  it('sends -m and the effort on a resume that names a model, the one resume branch that does', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexresumemodel'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'codex-thread-1', first.error);

    const out = runCli(
      ['resume', '--repo', repo, '--session', 'codex-thread-1', '--message', 'why?', '--model', 'codex/gpt-5.6-luna:max'],
      { home, bin },
    );

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    // A plain resume passes no model, so this branch is the only one that reaches `-m`. Moving
    // that push inside `if (!resume)` - a plausible edit, since resume rejects -s, -C and
    // --add-dir - would silently answer on the session's original model instead of the asked-for
    // one, and every other test would still pass.
    assert.match(last, /\[-m\]\[gpt-5\.6-luna\]/);
    assert.match(last, /\[-c\]\[model_reasoning_effort="max"\]/);
  });

  it("reports codex's own reason for a dead turn, not just its exit code", () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexdead'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    // What a model id the account cannot use actually produced, measured on 0.153.4.
    const api =
      '{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"type\\":\\"invalid_request_error\\",' +
      '\\"message\\":\\"The gpt-6-astra model is not supported when using Codex with a ChatGPT account.\\"}}';
    const bin = stubBin({ codex: codexStub({ turnFailed: api }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    // The reason is on stdout and stderr holds only the benign stdin line, so "stderr or nothing"
    // reported `codex exited 1` and threw the 400 away - unactionable for whoever has to fix it.
    assert.match(out.error, /not supported when using Codex with a ChatGPT account/);
    assert.equal(out.error.includes('exited 1'), false, out.error);
    assert.equal(out.raw.includes('Reading additional input from stdin'), false, out.raw);
  });

  it('reads a turn.failed that arrives without a top-level error event', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexturnonly'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ codex: codexStub({ turnFailed: 'the turn died', failShape: 'turn' }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // Real codex sends the top-level `error` event and `turn.failed` together, so a parser that
    // read only the first would look correct forever. Either alone has to carry the reason.
    assert.equal(out.ok, false);
    assert.match(out.error, /the turn died/);
  });

  it('prefers the reason the turn died to the warning that preceded it', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexboth'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    // The real pair: codex warns that it is falling back, then the API refuses the model outright.
    const bin = stubBin({
      codex: codexStub({
        errorMessage: 'Model metadata for gpt-6-astra not found. Defaulting to fallback metadata',
        turnFailed:
          '{\\"error\\":{\\"message\\":\\"The gpt-6-astra model is not supported when using Codex with a ChatGPT account.\\"}}',
      }),
    });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // Reporting the fallback warning tells the reader codex degraded itself; reporting the 400
    // tells them the model id is wrong. Only the second is something they can act on.
    assert.equal(out.error, 'The gpt-6-astra model is not supported when using Codex with a ChatGPT account.', out.error);
  });

  it('unwraps the API JSON codex nests inside a turn.failed message', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexnested'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const api =
      '{\\"type\\":\\"error\\",\\"status\\":429,\\"error\\":{\\"type\\":\\"rate_limit\\",' +
      '\\"message\\":\\"You have hit your usage limit.\\"}}';
    const bin = stubBin({ codex: codexStub({ turnFailed: api }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // codex hands over the API's whole JSON response as a string. Passed through it is a wall of
    // escaped braces; the sentence a human can act on is two levels in.
    assert.equal(out.error, 'You have hit your usage limit.', out.error);
    assert.equal(out.error.includes('rate_limit'), false);
  });

  it('fails when codex answers from a different thread', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexmismatch'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const binOne = stubBin({ codex: codexStub({ threadId: 'codex-thread-1' }) });
    const binTwo = stubBin({ codex: codexStub({ threadId: 'codex-thread-2' }) });

    const first = runCli(['review', '--repo', repo], { home, bin: binOne });
    assert.equal(first.sessionId, 'codex-thread-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'codex-thread-1', '--message', 'why?'], {
      home,
      bin: binTwo,
    });

    // An unknown resume id exits 1 on codex today rather than starting a fresh thread. This is
    // what would catch the release that changes that, which is exactly how agy loses a
    // conversation: the right answer to the wrong history reads as a plausible one.
    assert.equal(out.ok, false);
    assert.equal(
      out.error,
      'codex returned conversation codex-thread-2 but codex-thread-1 was requested; the session was not resumed',
    );
  });
});

describe('codex output', () => {
  it('keeps every agent_message, not just the last one', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codextwomsg'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ codex: codexStub({ messages: ['first', 'second'] }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    // codex splits one answer into a commentary preamble and the real answer. Keeping only the
    // last drops the half the final message refers back to.
    assert.equal(out.result, 'first\n\nsecond');
  });

  it('fails the run on an error item even when an answer also arrived', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexerritem'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({
      codex: codexStub({ errorMessage: 'Model metadata for no-such-model-xyz not found. Defaulting to fallback' }),
    });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // An unknown model does not fail codex: it reports it here and answers on a fallback model.
    // A plausible answer from a model nobody picked is the same class of bug as agy resuming the
    // wrong conversation, so the answer must not be handed back as a success.
    assert.equal(out.ok, false);
    assert.match(String(out.raw), /Model metadata for no-such-model-xyz not found/);
  });

  it('fails a turn whose agent_message carries no text', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexnotext'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    // The answer arrives under a different key, which is what a codex release that renamed `text`
    // would look like.
    const bin = stubBin({ codex: codexStub({ messageKey: 'message' }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // The item is there but empty. Counting it as an answer would return ok with an empty result:
    // a silent non-answer, which is worse than a failure because nothing downstream can see it.
    assert.equal(out.ok, false);
    assert.match(String(out.raw), /no agent_message with text/);
  });

  it('fails a turn that produced no agent_message at all', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexnomsg'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const bin = stubBin({ codex: codexStub({ messages: [] }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    // No turn.failed event has ever been observed, so a failure shape nobody has seen yet would
    // otherwise come back as a successful empty answer. Absence of an answer is the failure.
    assert.equal(out.ok, false);
    assert.match(String(out.raw), /no agent_message/);
  });
});

describe('codex reporting', () => {
  it('refuses to start a run when codex login status says not signed in', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexsignedout'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log, signedOut: true }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'codex is not signed in');
    assert.ok(String(out.raw || '').trim(), "the CLI's own reason must be forwarded");
    // A signed-out `codex exec` retries 401 against the API in a loop instead of exiting. The stub
    // logs every call, so the log proves the probe short-circuited: no exec, and no catalogue call
    // either, which is the one `login status` cannot be replaced by.
    const calls = readFileSync(log, 'utf8');
    assert.equal(calls.includes('[exec]'), false, 'a signed-out codex must never see an agent call');
    assert.equal(calls.includes('[debug][models]'), false, 'nothing may run after the auth probe fails');
  });

  it('probes codex auth with login status alone, never the catalogue', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = initRepo(tmp('codexprobe'));
    commit(repo, 'README.md', 'base\n', 'init');
    writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    // Two spawns, not three. `debug models` answers a yes/no question by pulling a quarter of a
    // megabyte over the network - every catalogue entry carries that model's full system prompt -
    // and a transient failure of that fetch would tell a signed-in user they are signed out.
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls.length, 2, `expected login status then exec, got:\n${calls.join('\n')}`);
    assert.match(calls[0], /^\[login\]\[status\]$/);
    assert.match(calls[1], /^\[exec\]/);
    assert.equal(calls.join('\n').includes('[debug][models]'), false, 'a run must not fetch the catalogue');
  });

  it('reports an unknown codex effort in the config as a doctor error', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:turbo' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    // doctor used to bless this config, so setup could write a model that failed on every run
    // afterwards. The job name is in the message because doctor reports the whole config at once.
    assert.equal(out.ok, false);
    // The job name is in front, not behind: the message ends in the list of valid efforts, and a
    // trailing "in models.review" reads as the last item of that list.
    assert.match(out.configErrors[0], /^models\.review: unknown codex reasoning effort "turbo"/);
  });

  it('reports codex read-only strength, web reach, and one id per model and effort', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:xhigh' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude: claudeStub() });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, true, JSON.stringify(out.configErrors));
    assert.equal(out.providers.codex.readOnly, '-s read-only');
    // Stronger than cursor's: an OS sandbox as well as a tool-router refusal. The enum has no
    // value above "dispatch", so that is what it records.
    assert.equal(out.providers.codex.readOnlyStrength, 'dispatch');
    assert.equal(out.providers.codex.webAccess, 'full');
    assert.match(out.providers.codex.webNote, /0\.153\.4/, 'a web rating with no measured version is not usable');
    const ids = out.providers.codex.models;
    assert.ok(ids.includes('gpt-5.6-terra:high') && ids.includes('gpt-5.6-terra:xhigh'), ids.join(','));
    // Never the bare slug of a model that has efforts: picking it would run at codex's default.
    assert.equal(ids.includes('gpt-5.6-terra'), false);
    // A model with no efforts to choose from keeps its bare slug, or it could not be picked at all.
    assert.ok(ids.includes('gpt-flat'), ids.join(','));
    // A hidden model is not offerable, under any id. Exact-match on the bare slug cannot fail:
    // the hidden model has efforts, so dropping the visibility filter emits it as
    // `gpt-reserve:high` and the bare slug is still absent. The prefix is what pins the filter.
    assert.equal(
      ids.some((id) => id.startsWith('gpt-reserve')),
      false,
      ids.join(','),
    );
    assert.equal(out.providers.codex.modelLabels['gpt-5.6-terra:xhigh'], 'GPT-5.6-Terra (xhigh)');
  });

  it('writes codex labels under the suffixed model id, the id a run is configured with', () => {
    const home = tmp('home');
    writeConfig(home, { models: { consult: 'codex/gpt-5.6-terra:xhigh' } });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub() });

    const out = runCli(['sync-labels'], { home, bin });

    assert.equal(out.ok, true);
    // The effort is part of the configured id, so a label table keyed by the bare slug would never
    // match anything and every codex model would show up unlabelled.
    assert.equal(out.labels.codex['gpt-5.6-terra:xhigh'], 'GPT-5.6-Terra (xhigh)');
    const onDisk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    assert.equal(onDisk.modelLabels.codex['gpt-5.6-terra:xhigh'], 'GPT-5.6-Terra (xhigh)');
  });
});

/**
 * cursor-agent stub that speaks `--output-format stream-json`, the shape measured on
 * cursor-agent 2026.11.19: an init event carrying session_id, then one `tool_call started` event
 * per tool call tagged with the `model_call_id` of the model turn that issued it, then `result`.
 * SIGINT exits 130, as the real CLI does ("Aborting operation..."). `--resume` answers at once
 * with `resumeAnswer`, or never answers when `resumeHangs`. `calls` model turns run before the
 * natural result; `homeLog` records the HOME each agent call saw.
 */
function cursorStreamStub({ calls = 50, resumeAnswer = 'salvaged answer', resumeHangs = false, homeLog = '', listFailsInIsolation = false } = {}) {
  const list = listFailsInIsolation
    ? `case "$HOME" in *provider-home*) echo 'Not logged in' >&2; exit 1 ;; esac; printf 'm1 - M1\\n'; exit 0 ;;`
    : `printf 'm1 - M1\\n'; exit 0 ;;`;
  const result = (text) =>
    `{"type":"result","subtype":"success","is_error":false,"result":"${text}","session_id":"sess-1","usage":{"inputTokens":5,"outputTokens":3}}`;
  return [
    `case "$1" in`,
    `  --list-models) ${list}`,
    `esac`,
    homeLog ? `echo "$HOME" >> "${homeLog}"` : '',
    `trap 'echo "Aborting operation..." >&2; exit 130' INT`,
    `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
    `case " $* " in *" --resume "*)`,
    resumeHangs
      ? `  while :; do sleep 0.1; done ;;`
      : [
          `  echo '{"type":"tool_call","subtype":"started","call_id":"0_tool_r1","model_call_id":"r1","session_id":"sess-1","tool_call":{"readToolCall":{"args":{"path":"wrap-up.md"}}}}'`,
          `  echo '{"type":"usage","subtype":"model_call","model_call_id":"r1","usage":{"inputTokens":4,"outputTokens":1},"session_id":"sess-1"}'`,
          `  echo '{"type":"usage","subtype":"model_call","model_call_id":"r2","usage":{"inputTokens":4,"outputTokens":2},"session_id":"sess-1"}'`,
          `  echo '${result(resumeAnswer)}'; exit 0 ;;`,
        ].join('\n'),
    `esac`,
    `i=0`,
    `while [ $i -lt ${calls} ]; do`,
    `  i=$((i+1))`,
    `  echo "{\\"type\\":\\"tool_call\\",\\"subtype\\":\\"started\\",\\"call_id\\":\\"0_tool_m$i\\",\\"model_call_id\\":\\"m$i\\",\\"session_id\\":\\"sess-1\\",\\"tool_call\\":{\\"readToolCall\\":{\\"args\\":{\\"path\\":\\"x\\"}}}}"`,
    `  echo "{\\"type\\":\\"usage\\",\\"subtype\\":\\"model_call\\",\\"model_call_id\\":\\"m$i\\",\\"usage\\":{\\"inputTokens\\":10,\\"outputTokens\\":1},\\"session_id\\":\\"sess-1\\"}"`,
    `  ${PAUSE}`,
    `done`,
    `echo '{"type":"usage","subtype":"model_call","model_call_id":"final","usage":{"inputTokens":10,"outputTokens":5},"session_id":"sess-1"}'`,
    `echo '${result('natural answer')}'`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * agy stub that speaks `--output-format stream-json`, the shape measured on agy 1.5.19 on
 * 2026-11-29: `init` with conversation_id, then `step_update` events. Each tool-calling turn is an
 * `agent_response` step ending DONE with its own usage, followed by two parallel `tool` steps that
 * each fire ACTIVE then DONE and do not name that response. The answer arrives as `text_delta`
 * fragments, then `result`. SIGINT prints an ERROR `result` and exits 1, as the real CLI does.
 * `--conversation` answers at once: one tool turn reading the wrap-up file, then `resumeAnswer`,
 * with a `result` usage that is cumulative across the conversation, as the real one is.
 * `homeLog` records the HOME each agent call saw; `argvLog` records every `-p=` call.
 */
function agyStreamStub({ calls = 50, resumeAnswer = 'salvaged answer', homeLog = '', argvLog = '' } = {}) {
  const c = 'agy-conv-1';
  const step = (body) => `{"event":"step_update","step_update":{"conversation_id":"${c}",${body}}}`;
  const usage = (n) =>
    `"usage":{"input_tokens":${n},"output_tokens":1,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":${n + 1}}`;
  const result = (text, n) =>
    `{"event":"result","result":{"conversation_id":"${c}","status":"SUCCESS","response":"${text}","num_turns":1,${usage(n)}}}`;
  const lines = (arr) => arr.map((l) => `  echo '${l}'`).join('\n');
  const interrupted = `{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"${c}\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"interrupted\\"}}`;
  return [
    `case "$1" in`,
    `  models) printf 'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n'; exit 0 ;;`,
    `esac`,
    `case "$*" in *"-p=/config"*) echo '{"conversation_id":"","status":"SUCCESS","response":"c","command":{"name":"config","data":{"config":{"toolPermission":"always-proceed"}}}}'; exit 0 ;; esac`,
    homeLog ? `echo "$HOME" >> "${homeLog}"` : '',
    argvLog ? `echo "$@" >> "${argvLog}"` : '',
    `trap 'echo "${interrupted}"; echo "error: interrupted" >&2; exit 1' INT`,
    `echo '{"event":"init","conversation_id":"${c}","init":{"tools":["view_file"],"permission_mode":"always-proceed"}}'`,
    `case " $* " in *" --conversation "*)`,
    lines([
      step('"step_index":90,"state":"DONE","step_type":"user_input"'),
      step(`"step_index":91,"state":"DONE","step_type":"agent_response",${usage(4)}`),
      step('"step_index":92,"state":"ACTIVE","step_type":"tool","tool_name":"read_file"'),
      step('"step_index":92,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"output":"wrap-up"}'),
      step('"step_index":93,"state":"ACTIVE","step_type":"agent_response","text_delta":"salvaged "'),
      step(`"step_index":93,"state":"DONE","step_type":"agent_response","text_delta":"answer",${usage(4)}`),
      result(resumeAnswer, 9999),
    ]),
    `  exit 0 ;;`,
    `esac`,
    `echo '${step('"step_index":0,"state":"DONE","step_type":"user_input"')}'`,
    `i=0; n=1`,
    `while [ $i -lt ${calls} ]; do`,
    `  i=$((i+1))`,
    `  printf '${step(`"step_index":%d,"state":"DONE","step_type":"agent_response",${usage(10)}`)}\\n' $n`,
    `  for t in 1 2; do`,
    `    n=$((n+1))`,
    `    printf '${step('"step_index":%d,"state":"ACTIVE","step_type":"tool","tool_name":"view_file"')}\\n' $n`,
    `    printf '${step('"step_index":%d,"state":"DONE","step_type":"tool","tool_name":"view_file","tool_info":{"output":"whole file"}')}\\n' $n`,
    `  done`,
    `  n=$((n+1))`,
    `  ${PAUSE}`,
    `done`,
    `printf '${step('"step_index":%d,"state":"ACTIVE","step_type":"agent_response","text_delta":"natural "')}\\n' $n`,
    `printf '${step(`"step_index":%d,"state":"DONE","step_type":"agent_response","text_delta":"answer",${usage(10)}`)}\\n' $n`,
    `echo '${result('natural answer', 10)}'`,
  ]
    .filter(Boolean)
    .join('\n');
}

const AGY_REVIEW = { models: { review: 'agy/gemini-3.1-pro-high' } };

function reviewRepo(name) {
  const repo = initRepo(tmp(name));
  commit(repo, 'README.md', 'base\n', 'init');
  writeFileSync(join(repo, 'added.js'), 'export const x = 1\n');
  return repo;
}

describe('model-call budget', () => {
  it('stops a run at its model-call budget and salvages an answer from the same session', () => {
    // Runs had no ceiling at all: a median of 22 model calls, each re-sending everything read so far.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('budget'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'salvaged answer');
    assert.equal(out.budget.stoppedBy, 'budget');
    assert.equal(out.budget.salvaged, true);
    assert.equal(out.budget.maxModelCalls, 3);
    // A stopped run must not read as an invitation to try again.
    assert.equal(out.doNotRerun, true);
  });

  it('lets a run that answers exactly at its budget finish, instead of stopping it mid-answer', () => {
    // The answering turn calls no tools but has a model-call id of its own; counting it stopped
    // runs while they were delivering the answer.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 3 }) });

    const out = runCli(['review', '--repo', reviewRepo('atcap'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'natural answer');
    assert.equal(out.budget.stoppedBy, null);
    assert.notEqual(out.doNotRerun, true);
  });

  it('counts what a stopped run spent before the stop, not only the wrap-up turn', () => {
    // `result` reports only the turn that produced it, so a stopped run looked nearly free.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('budgetusage'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    // At least the 3 budgeted calls at 10 input tokens each, all streamed before the stop.
    assert.ok(out.usage.inputTokens >= 30, JSON.stringify(out.usage));
    // Still a floor: the call in flight at the stop never reports its usage.
    assert.equal(out.usagePartial, true);
  });

  it('does not mark an uninterrupted streamed run as partial usage', () => {
    // usagePartial means "this is a floor"; a run that finished by itself reported every call.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('fullusage'), '--max-calls', '50'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.budget.stoppedBy, null);
    assert.notEqual(out.usagePartial, true);
  });

  it('keeps the session id when a run times out and nothing could be salvaged', () => {
    // A killed run used to print nothing parseable, so its session id - and any way to inspect
    // what it spent - was lost.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 100000, resumeHangs: true }) });

    const out = runCli(['review', '--repo', reviewRepo('deadline'), '--timeout', '3'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.sessionId, 'sess-1');
    assert.equal(out.doNotRerun, true);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.sessionId, 'sess-1');
  });

  it('refuses a model-call budget that is not a positive whole number', () => {
    const home = tmp('home');
    writeConfig(home, { ...CURSOR_MODELS, maxModelCalls: { review: 0 } });
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('badbudget')], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /maxModelCalls\.review/);
  });

  it('marks an agy run that gave up at its own deadline as not to be re-run', () => {
    // agy reports its own timeout as an ordinary error, which read as "try again". With --timeout 2
    // agy's print-timeout is 1s and the runner's soft stop 1.5s, so here agy's own deadline is
    // what ends the run (an earlier version of this test was ended by the soft stop instead).
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const slow = [
      `case "$1" in models) printf 'gemini-3.1-pro-high\\tGemini\\n'; exit 0 ;; esac`,
      `case "$*" in *"-p=/config"*) echo '{"conversation_id":"","status":"SUCCESS","response":"c","command":{"name":"config","data":{"config":{}}}}'; exit 0 ;; esac`,
      `echo '{"event":"init","conversation_id":"agy-1","init":{"tools":[]}}'`,
      `sleep 1`,
      `echo '{"event":"result","result":{"conversation_id":"agy-1","status":"ERROR","response":"","error":"print timeout after 1s with the turn still in progress; the response is partial","finished_reason":"print_timeout"}}'`,
      `exit 3`,
    ].join('\n');
    const bin = stubBin({ agy: slow });

    const out = runCli(['review', '--repo', reviewRepo('agyself'), '--timeout', '2'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.doNotRerun, true);
    assert.equal(out.budget.stoppedBy, null, 'the runner must not have stopped it');
    assert.match(out.error, /own 1s deadline/);
  });

  it("does not blame agy's own deadline for a run the soft stop ended", () => {
    // selfTimedOut read only the clock: a soft stop at 6s plus a slow exit passed 95% of agy's 7s
    // print-timeout, and the error named a deadline that never fired.
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const slowExit = [
      `case "$1" in models) printf 'gemini-3.1-pro-high\\tGemini\\n'; exit 0 ;; esac`,
      `trap 'sleep 1; echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"interrupted\\"}}"; exit 1' INT`,
      `while :; do ${PAUSE}; done`,
    ].join('\n');
    const bin = stubBin({ agy: slowExit });

    const out = runCli(['review', '--repo', reviewRepo('agysoftstop'), '--timeout', '8'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.budget.stoppedBy, 'deadline');
    assert.equal(out.doNotRerun, true);
    assert.doesNotMatch(out.error, /own \d+s deadline/);
  });

  it('tells only an enforcing provider that its run will be stopped', () => {
    // codex has no watchdog, so a note saying "this run is stopped after N rounds" would be untrue
    // there, and the wording measurably changes how much a model reads.
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:xhigh' } });
    const bin = stubBin({ codex: codexStub() });

    const out = runCli(['review', '--repo', reviewRepo('codexnote')], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.doesNotMatch(readFileSync(out.packetPath, 'utf8'), /Budget for this run/);
  });

  it('refuses a bare --max-calls instead of reading it as a budget of one', () => {
    // A flag with no value parses as true, and Number(true) is 1, which passed the check.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('barecalls'), '--max-calls'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /--max-calls was given no number/);
  });

  it('does not mark a finished run as stopped when its last line has no newline', () => {
    // The trailing line was read after the timers were cleared; at the budget edge it set
    // stoppedBy and new kill timers on a child that had already exited.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const tool = (m) =>
      `{"type":"tool_call","subtype":"started","call_id":"0_tool_${m}","model_call_id":"${m}","session_id":"sess-1"}`;
    const trailing = [
      `case "$1" in --list-models) printf 'm1 - M1\\n'; exit 0 ;; esac`,
      `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
      `echo '${tool('m1')}'`,
      `echo '{"type":"result","is_error":false,"session_id":"sess-1","result":"done"}'`,
      `printf '%s' '${tool('m2')}'`,
    ].join('\n');
    const bin = stubBin({ 'cursor-agent': trailing });
    const started = Date.now();

    const out = runCli(['review', '--repo', reviewRepo('trailing'), '--max-calls', '1'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.budget.stoppedBy, null);
    assert.notEqual(out.doNotRerun, true);
    assert.ok(Date.now() - started < 8000, 'stale kill timers held the runner open');
  });

  it('keeps the stopped run and its wrap-up in separate records, timed from the real start', () => {
    // response.json held only the wrap-up, so the stopped run's investigation was lost, and
    // startedAt was late by the length of the wrap-up.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });
    const before = Date.now();

    const out = runCli(['review', '--repo', reviewRepo('records'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.budget.salvaged, true);
    const main = readFileSync(join(out.runDir, 'response.json'), 'utf8');
    assert.match(main, /"subtype":"init"/);
    assert.doesNotMatch(main, /salvaged answer/, 'response.json must hold the stopped run, not the wrap-up');
    assert.match(readFileSync(join(out.runDir, 'wrap-up-response.json'), 'utf8'), /salvaged answer/);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.elapsedMs, out.elapsedMs);
    assert.ok(Date.parse(meta.startedAt) >= before - 1000 && Date.parse(meta.startedAt) <= Date.now());
    assert.ok(Date.parse(meta.startedAt) + meta.elapsedMs <= Date.now() + 1000, 'startedAt is too late');
  });

  it('refuses a model-call budget given as a list', () => {
    // An array is an object to typeof, so it was merged into the defaults and accepted.
    const home = tmp('home');
    writeConfig(home, { ...CURSOR_MODELS, maxModelCalls: [] });
    const bin = stubBin({ 'cursor-agent': cursorStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('arraybudget')], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /maxModelCalls must be an object/);
  });

  it('keeps a character whole when the stream splits it between two reads', () => {
    // Each chunk was decoded on its own, so a multibyte character cut in two came out as U+FFFD.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const split = [
      `case "$1" in --list-models) printf 'm1 - M1\\n'; exit 0 ;; esac`,
      `printf '{"type":"system","subtype":"init","session_id":"s"}\\n'`,
      `printf '{"type":"result","is_error":false,"session_id":"s","result":"caf\\303'`,
      `sleep 0.3`,
      `printf '\\251"}\\n'`,
    ].join('\n');
    const bin = stubBin({ 'cursor-agent': split });

    const out = runCli(['review', '--repo', reviewRepo('utf8')], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'café');
  });

  it('does not start the wrap-up turn once the whole timeout is spent', () => {
    // A run that ignores SIGINT and SIGTERM outlives the deadline; a 1s wrap-up after it was a
    // run the timeout had already ruled out.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const log = join(tmp('argv'), 'argv.log');
    const stubborn = [
      `case "$1" in --list-models) printf 'm1 - M1\\n'; exit 0 ;; esac`,
      `echo "$@" >> "${log}"`,
      `trap '' INT TERM`,
      `echo '{"type":"system","subtype":"init","session_id":"sess-1"}'`,
      `while :; do sleep 0.1; done`,
    ].join('\n');
    const bin = stubBin({ 'cursor-agent': stubborn });

    const out = runCli(['review', '--repo', reviewRepo('nowrap'), '--timeout', '3'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.doNotRerun, true);
    assert.doesNotMatch(readFileSync(log, 'utf8'), /--resume/);
  });

  it('gives agy its own timeout below the runner hard kill, so agy can answer before it', () => {
    const home = tmp('home');
    writeConfig(home, { models: { review: 'agy/gemini-3.1-pro-high' } });
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', reviewRepo('agytimeout'), '--timeout', '600'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const run = readFileSync(log, 'utf8').trim().split('\n').filter((l) => !l.includes('-p=/config')).pop();
    assert.match(run, /--print-timeout 540s/);
  });
});

describe('agy model-call budget', () => {
  it('stops an agy run at its budget and asks the same conversation for its answer', () => {
    // agy ran with no ceiling at all: its json output arrived only at exit, so nothing could count.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStreamStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', reviewRepo('agybudget'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'salvaged answer');
    assert.equal(out.budget.stoppedBy, 'budget');
    assert.equal(out.budget.salvaged, true);
    assert.equal(out.doNotRerun, true);
    // The wrap-up rides on a file path, resumes the same conversation, and re-sends plan mode.
    const wrap = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.match(wrap, /--conversation agy-conv-1/);
    assert.match(wrap, /wrap-up\.md/);
    assert.match(wrap, /--mode plan/);
  });

  it('lets an agy run that answers exactly at its budget finish', () => {
    // The answering response has usage of its own but calls no tools; counting it would stop a
    // run while it delivers the answer.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const bin = stubBin({ agy: agyStreamStub({ calls: 3 }) });

    const out = runCli(['review', '--repo', reviewRepo('agyatcap'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'natural answer');
    assert.equal(out.budget.stoppedBy, null);
    assert.equal(out.budget.modelCalls, 3, 'two parallel tool steps after one response are one call');
    assert.notEqual(out.doNotRerun, true);
  });

  it('sums per-step usage for a salvaged agy run instead of the cumulative result usage', () => {
    // A resumed conversation's `result` usage covers the whole conversation, so adding it to what
    // the stopped run streamed counts the stopped part twice.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const bin = stubBin({ agy: agyStreamStub() });

    const out = runCli(['review', '--repo', reviewRepo('agyusage'), '--max-calls', '3'], { home, bin });

    assert.equal(out.ok, true, out.error);
    // At least 4 stopped-run responses at 10 and 2 wrap-up responses at 4; the stub's cumulative
    // result claims 9999.
    assert.ok(out.usage.input_tokens >= 48 && out.usage.input_tokens < 1000, JSON.stringify(out.usage));
    assert.equal(out.usagePartial, true);
  });

  it('reports a stopped agy resume that landed in a new conversation instead of wrapping it up', () => {
    // agy starts a new conversation for an unknown id and exits 0. The wrap-up then resumed that
    // new conversation and checked it against itself, so the run came back ok with no history.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const log = join(tmp('argv'), 'argv.log');
    const st = (c, body) => `{"event":"step_update","step_update":{"conversation_id":"${c}",${body}}}`;
    const stub = [
      `case "$1" in models) printf 'gemini-3.1-pro-high\\tG\\n'; exit 0 ;; esac`,
      `case "$*" in *"-p=/config"*) echo '{"conversation_id":"","status":"SUCCESS","response":"c","command":{"name":"config","data":{"config":{}}}}'; exit 0 ;; esac`,
      `echo "$@" >> "${log}"`,
      `case " $* " in *" --conversation "*) ;; *)`,
      `  echo '{"event":"init","conversation_id":"agy-conv-1","init":{}}'`,
      `  echo '{"event":"result","result":{"conversation_id":"agy-conv-1","status":"SUCCESS","response":"first"}}'; exit 0 ;;`,
      `esac`,
      `trap 'echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"agy-new\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"interrupted\\"}}"; exit 1' INT`,
      `echo '{"event":"init","conversation_id":"agy-new","init":{}}'`,
      `n=0; while [ $n -lt 100 ]; do`,
      `  n=$((n+1)); printf '${st('agy-new', '"step_index":%d,"state":"DONE","step_type":"agent_response"')}\\n' $n`,
      `  n=$((n+1)); printf '${st('agy-new', '"step_index":%d,"state":"ACTIVE","step_type":"tool","tool_name":"view_file"')}\\n' $n`,
      `  ${PAUSE}`,
      `done`,
    ].join('\n');
    const bin = stubBin({ agy: stub });
    const repo = reviewRepo('agywrongconv');
    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'agy-conv-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'agy-conv-1', '--message', 'and?', '--max-calls', '2'], {
      home,
      bin,
    });

    assert.equal(out.ok, false);
    assert.match(out.error, /was not resumed/);
    const resumes = readFileSync(log, 'utf8').trim().split('\n').filter((l) => l.includes('--conversation'));
    assert.equal(resumes.length, 1, 'no wrap-up turn');
  });

  it('puts agy print-timeout after the soft deadline and before the hard kill', () => {
    // Both sat at three quarters of a short timeout, so agy's own deadline could fire first and
    // return an empty answer with no wrap-up turn.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ agy: agyStub({ argvLog: log }) });

    const out = runCli(['review', '--repo', reviewRepo('agyshort'), '--timeout', '40'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const run = readFileSync(log, 'utf8').trim().split('\n').filter((l) => !l.includes('-p=/config')).pop();
    const printTimeout = Number(run.match(/--print-timeout (\d+)s/)[1]);
    // Soft deadline: 40 - min(120, 40 * 0.25) = 30s.
    assert.ok(printTimeout > 30 && printTimeout < 40, `print-timeout ${printTimeout}s`);
  });
});

describe('provider home isolation', () => {
  it('runs agy with an isolated home that links only the keychain and its settings file', () => {
    // agy loaded the user's plugins, skills, MCP servers and GEMINI.md into every call: half of a
    // small run's first call. Without settings.json the default toolPermission let a headless run
    // call no tools and still report SUCCESS, so that link is load-bearing.
    const home = tmp('home');
    writeConfig(home, AGY_REVIEW);
    const homeLog = join(tmp('homelog'), 'home.log');
    const bin = stubBin({ agy: agyStreamStub({ calls: 1, homeLog }) });

    const out = runCli(['review', '--repo', reviewRepo('agyiso')], { home, bin });

    assert.equal(out.ok, true, out.error);
    const seen = readFileSync(homeLog, 'utf8').trim().split('\n').pop();
    if (process.platform === 'darwin') {
      assert.equal(out.isolated, true);
      assert.equal(seen, join(home, 'provider-home', 'agy'));
      assert.ok(lstatSync(join(seen, 'Library', 'Keychains')).isSymbolicLink());
      // agy 1.5.20 signs in from this file, not the keychain: without it isolated runs fell back.
      assert.ok(lstatSync(join(seen, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')).isSymbolicLink());
      assert.ok(lstatSync(join(seen, '.gemini', 'antigravity-cli', 'settings.json')).isSymbolicLink());
    } else {
      assert.equal(out.isolated, false);
      assert.notEqual(seen, join(home, 'provider-home', 'agy'));
    }
  });

  it('runs cursor with an isolated home that links only the keychain', () => {
    // cursor-agent loaded 103 Claude Code skill descriptions, plugin hooks and user rules into
    // every model call: about 31K tokens re-sent per call, none of it useful to a reviewer.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const homeLog = join(tmp('homelog'), 'home.log');
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 1, homeLog }) });

    const out = runCli(['review', '--repo', reviewRepo('iso')], { home, bin });

    assert.equal(out.ok, true, out.error);
    const seen = readFileSync(homeLog, 'utf8').trim().split('\n').pop();
    if (process.platform === 'darwin') {
      assert.equal(out.isolated, true);
      assert.equal(seen, join(home, 'provider-home', 'cursor-agent'));
      // The sign-in lives in the macOS keychain, which is the one thing the isolated home keeps.
      assert.ok(lstatSync(join(seen, 'Library', 'Keychains')).isSymbolicLink());
    } else {
      // Where the credential store lives off macOS was never measured, so nothing is isolated.
      assert.equal(out.isolated, false);
      assert.notEqual(seen, join(home, 'provider-home', 'cursor-agent'));
    }
  });

  it('falls back to the real home with a warning when the isolated sign-in fails', () => {
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 1, listFailsInIsolation: true }) });

    const out = runCli(['review', '--repo', reviewRepo('isofallback')], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.isolated, false);
    if (process.platform === 'darwin') assert.match(out.warnings.join('\n'), /isolated home/);
  });

  it('warns when the isolated home cannot be set up, instead of silently using the real one', () => {
    // A failure creating the links fell back to the real home with no warning at all.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    // A file where the provider-home directory should be makes every link fail.
    writeFileSync(join(home, 'provider-home'), 'not a directory\n');
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 1 }) });

    const out = runCli(['review', '--repo', reviewRepo('isobroken')], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.isolated, false);
    if (process.platform === 'darwin') assert.match((out.warnings || []).join('\n'), /could not set up its isolated home/);
    else assert.equal(out.warnings, undefined);
  });

  it('resumes an isolated run inside the same isolated home', () => {
    // The session lives under the home it ran in; resuming it from the real home finds nothing.
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const homeLog = join(tmp('homelog'), 'home.log');
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 1, homeLog }) });
    const repo = reviewRepo('isoresume');
    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.ok, true, first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'sess-1', '--message', 'and?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const lines = readFileSync(homeLog, 'utf8').trim().split('\n');
    assert.equal(lines[lines.length - 1], lines[0]);
  });

  it('refuses to resume an isolated run when its isolated home cannot be set up', () => {
    // The fallback to the real home is for new runs only: a resumed isolated session exists only
    // in its isolated home, so falling back would load the user's setup and still not find it.
    if (process.platform !== 'darwin') return;
    const home = tmp('home');
    writeConfig(home, CURSOR_MODELS);
    const homeLog = join(tmp('homelog'), 'home.log');
    const bin = stubBin({ 'cursor-agent': cursorStreamStub({ calls: 1, homeLog }) });
    const repo = reviewRepo('isoresumebroken');
    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.ok, true, first.error);
    assert.equal(first.isolated, true);
    const isoHome = join(home, 'provider-home', 'cursor-agent');
    rmSync(isoHome, { recursive: true, force: true });
    writeFileSync(isoHome, 'not a directory\n');

    const out = runCli(['resume', '--repo', repo, '--session', 'sess-1', '--message', 'and?'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /lives in the isolated home .*could not be set up/);
    // Only the first run spawned a turn; the resume stopped before any provider run.
    assert.equal(readFileSync(homeLog, 'utf8').trim().split('\n').length, 1);
  });
});

/** The two sets of tool flags a claude run can carry, as `claudeStub` logs them. */
const FILE_TOOLS = '[--tools][Read,Grep,Glob]';
const WEB_TOOLS = '[--tools][Read,Grep,Glob,WebSearch,WebFetch][--allowedTools][WebSearch,WebFetch]';

/** The tool flags in one logged argv line, so a test can compare all of them at once. */
function toolFlags(line) {
  return (line.match(/\[--(tools|allowedTools)\]\[[^\]]*\]/g) || []).join('');
}

/** The folders after --add-dir in one logged argv line. */
function addDirs(line) {
  const all = line.match(/\[--add-dir\]((?:\[(?!--)[^\]]*\])+)/);
  return all ? all[1].slice(1, -1).split('][') : [];
}

/** A folder with a change of its own inside `repo`, and the top of that repository as git spells it. */
function subfolder(repo) {
  const sub = join(repo, 'packages', 'api');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'new.js'), 'export const y = 1\n');
  return { sub, top: git(sub, 'rev-parse', '--show-toplevel').replace(/\n$/, '') };
}

describe('claude provider', () => {
  const CLAUDE = {
    models: {
      review: 'claude/claude-haiku-5-5:high',
      advise: 'claude/claude-haiku-5-5',
      consult: 'claude/claude-haiku-5-5',
      research: 'claude/claude-haiku-5-5',
    },
  };

  function setup(name, stubOpts = {}) {
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    return { home, repo: reviewRepo(name), bin: stubBin({ claude: claudeStub(stubOpts) }) };
  }

  /** consult is the job configured with a bare model id, so it needs a packet rather than a diff. */
  function consult(repo, opts) {
    const packet = join(tmp('packet'), 'q.md');
    writeFileSync(packet, 'question\n');
    return runCli(['consult', '--repo', repo, '--packet', packet], opts);
  }

  it('sends the locked-down flags, the effort, and the prompt after --', () => {
    // --safe-mode and --restricted are each what keeps a planted project hook from running, and
    // plan mode was measured answering a haiku run with sonnet. The prompt needs the --, because
    // --tools takes several values and would swallow it.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudeargv', { argvLog: log });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'stub review');
    const L = readFileSync(log, 'utf8').trim();
    for (const f of [
      '[-p]',
      '[--safe-mode]',
      '[--restricted]',
      '[--strict-mcp-config]',
      '[--permission-mode][dontAsk]',
      '[--permission-prompts][none]',
      '[--output-format][stream-json]',
      '[--verbose]',
      '[--include-partial-messages]',
      '[--tools][Read,Grep,Glob]',
      '[--model][claude-haiku-5-5]',
      '[--effort][high]',
      `[--add-dir][${out.runDir}]`,
    ]) {
      assert.ok(L.includes(f), f);
    }
    assert.match(L, /\[--\]\[Read the file [^\]]+packet\.md in full[^\]]*\]$/);
    assert.doesNotMatch(L, /\[plan\]/);
    // Text hidden in the code under review could talk an advisor with web access into sending the
    // project to a website, so a review must not carry the web tools.
    assert.doesNotMatch(L, /--allowedTools|WebSearch|WebFetch/);
  });

  it('tells the model to read a long packet to its last line', () => {
    // Read returned only the first 1,258 of 1,773 lines of a real advise packet. The newest turns
    // are at the end, so a model that stopped there would advise on an old state.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudelongpacket', { argvLog: log });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const L = readFileSync(log, 'utf8').trim();
    assert.match(L, /packet\.md in full and follow its instructions exactly\. [^\]]*`offset`[^\]]*last line[^\]]*\]$/);
  });

  it('gives consult no web tools', () => {
    // Each job starts its own run, so the check on review says nothing about this one. A consult
    // reads the project too, and could be talked into sending it to a website.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudeconsultweb', { argvLog: log });

    const out = consult(repo, { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(toolFlags(readFileSync(log, 'utf8')), FILE_TOOLS);
  });

  it('gives advise no web tools', () => {
    // Its packet holds the session transcript as well as access to the project, so it has the most
    // to leak.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudeadviseweb', { argvLog: log });
    const context = join(tmp('context'), 'story.md');
    writeFileSync(context, 'what happened so far\n');

    const out = runCli(['advise', '--repo', repo, '--context', context], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(toolFlags(readFileSync(log, 'utf8')), FILE_TOOLS);
  });

  it('gives research the web tools, and the approval they need', () => {
    // No web is the default, so a research run that forgot to ask would answer from memory. The
    // tools also need approval, and nobody is there to give it.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('clauderesearch', { argvLog: log });

    const out = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(toolFlags(readFileSync(log, 'utf8')), WEB_TOOLS);
  });

  it('wraps up a stopped run with the same tools the run had', () => {
    // The wrap-up builds its own argv. One that lost the web flag would change a research run's
    // tools part-way, and one that always sent it would hand the web to a stopped review.
    for (const [args, tools] of [
      [['research', '--question', 'q?'], WEB_TOOLS],
      [['review'], FILE_TOOLS],
    ]) {
      const log = join(tmp('argv'), 'argv.log');
      const { home, repo, bin } = setup(`claudewrap${args[0]}`, { argvLog: log, calls: 50 });

      const out = runCli([...args, '--repo', repo, '--max-calls', '2'], { home, bin });

      assert.equal(out.budget.salvaged, true, out.error);
      const lines = readFileSync(log, 'utf8').trim().split('\n');
      assert.match(lines[1], /wrap-up\.md/);
      assert.deepEqual(lines.map(toolFlags), [tools, tools], args[0]);
    }
  });

  it('lets an advisor started in a subfolder read the whole repository', () => {
    // The diff covers the whole repository, but --restricted limits reads to the start folder. A read
    // of packages/web from packages/api was refused in a real run. The wrap-up needs the same folders.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudesubfolder', { argvLog: log, calls: 50 });
    const { sub, top } = subfolder(repo);

    // A home folder that does not exist turns widening off, so the test brings its own.
    const out = runCli(['review', '--repo', sub, '--max-calls', '2'], { home, bin, env: { HOME: home } });

    assert.equal(out.budget.salvaged, true, out.error);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(addDirs), [
      [out.runDir, top],
      [out.runDir, top],
    ]);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.workspace, sub, 'the start folder must not move');
  });

  it('adds no folder when the advisor already starts at the top', () => {
    // git resolves symlinks and --repo does not, so comparing the two as text would name the same
    // folder twice on macOS, where the temp folder is a symlink. A scratch run must never get the
    // repository it was started from.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudetop', { argvLog: log });

    const review = runCli(['review', '--repo', repo], { home, bin });
    const scratchRun = runCli(['research', '--scratch', '--repo', subfolder(repo).sub, '--question', 'q?'], { home, bin });

    assert.equal(review.ok, true, review.error);
    assert.equal(scratchRun.ok, true, scratchRun.error);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(addDirs), [[review.runDir], [scratchRun.runDir]]);
  });

  it('does not widen a research run or its follow-up to the whole repository', () => {
    // Text hidden in a file could talk a run that has the web into sending out what it read, so it
    // reads only the folder it was started in. The follow-up still gets the earlier run's folder.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('clauderesearchsub', { argvLog: log });
    const { sub } = subfolder(repo);

    const first = runCli(['research', '--repo', sub, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);
    const out = runCli(['resume', '--repo', sub, '--session', 'claude-sess-1', '--message', 'why?'], { home, bin });
    assert.equal(out.ok, true, out.error);

    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map(toolFlags), [WEB_TOOLS, WEB_TOOLS]);
    assert.deepEqual(lines.map(addDirs), [[first.runDir], [out.runDir, first.runDir]]);
  });

  it('never widens a run to the home folder or a folder above it', () => {
    // Some people keep their home folder in git. A run started in a plain folder there would have
    // been given all of it, keys and mail included.
    for (const below of ['', 'users/me', '..me']) {
      const log = join(tmp('argv'), 'argv.log');
      const { home, repo, bin } = setup('claudehome', { argvLog: log });
      const { sub } = subfolder(repo);
      // Spelled through the temp folder's symlink on macOS, so a text compare would miss it.
      const HOME = join(repo, below);
      mkdirSync(HOME, { recursive: true });

      const asked = consult(sub, { home, bin, env: { HOME } });
      const reviewed = runCli(['review', '--repo', sub], { home, bin, env: { HOME } });

      assert.equal(asked.ok, true, asked.error);
      assert.equal(reviewed.ok, true, reviewed.error);
      const dirs = readFileSync(log, 'utf8').trim().split('\n').map(addDirs);
      assert.deepEqual(dirs, [[asked.runDir], [reviewed.runDir]], below);
    }
  });

  it('knows the home folder in another letter case', (t) => {
    // macOS ignores case in paths, so HOME may be spelled differently from what git prints. Plain
    // realpathSync keeps the spelling it is given, and the run was then given the whole home folder.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudehomecase', { argvLog: log });
    const HOME = join(dirname(repo), basename(repo).toUpperCase());
    if (!existsSync(HOME)) return t.skip('this disk tells letter case apart');

    const out = consult(subfolder(repo).sub, { home, bin, env: { HOME } });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(addDirs(readFileSync(log, 'utf8')), [out.runDir]);
  });

  it('still widens a consult in a repository inside the home folder', () => {
    // That is where most repositories are, so the home folder rule must not reach them.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudeinhome', { argvLog: log });
    const { sub, top } = subfolder(repo);

    const out = consult(sub, { home, bin, env: { HOME: dirname(repo) } });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(addDirs(readFileSync(log, 'utf8')), [out.runDir, top]);
  });

  it('refuses research started in the home folder or a folder above it', () => {
    // Not widening was no help here: the start folder already held keys and mail, and the run has the
    // web. A refused run must leave no folder, because one without a meta.json is never cleaned up right.
    for (const below of ['', 'users/me', '..me']) {
      const log = join(tmp('argv'), 'argv.log');
      const { home, repo, bin } = setup('claudehomeresearch', { argvLog: log });
      // Spelled through the temp folder's symlink on macOS, so a text compare would miss it.
      const HOME = join(repo, below);
      mkdirSync(HOME, { recursive: true });

      const out = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin, env: { HOME } });

      assert.equal(out.ok, false, `HOME at "${below}" was not refused`);
      assert.match(out.error, /home folder.*--scratch/);
      assert.equal(existsSync(log), false, 'no model turn may start');
      assert.equal(existsSync(join(home, 'runs')), false, 'no run folder may be left');
    }
  });

  it('still runs a consult started in the home folder', () => {
    // It has no web, so there is no way out for what it reads.
    const { home, repo, bin } = setup('claudehomeconsult');

    const out = consult(repo, { home, bin, env: { HOME: repo } });

    assert.equal(out.ok, true, out.error);
  });

  it('still runs a scratch research started in the home folder', () => {
    // The refusal tells the user to use --scratch, which reads only an empty folder.
    const { home, repo, bin } = setup('claudehomescratch');

    const out = runCli(['research', '--scratch', '--repo', repo, '--question', 'q?'], { home, bin, env: { HOME: repo } });

    assert.equal(out.ok, true, out.error);
  });

  it('still runs research in a project inside the home folder', () => {
    // That is where most projects are.
    const { home, repo, bin } = setup('claudeprojectinhome');

    const out = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin, env: { HOME: dirname(repo) } });

    assert.equal(out.ok, true, out.error);
  });

  it('still runs research when the home folder does not exist', () => {
    // Nothing can be read from it, and failing to resolve it must not crash the run.
    const { home, repo, bin } = setup('claudenohome');

    const out = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin, env: { HOME: join(repo, 'gone') } });

    assert.equal(out.ok, true, out.error);
  });

  it('still lets another provider research in the home folder', () => {
    // Those CLIs are not limited to their start folder, so refusing it would protect nothing.
    const home = tmp('home');
    writeConfig(home, { models: { research: 'codex/gpt-5.6-terra:high' } });
    const repo = reviewRepo('codexhomeresearch');
    const bin = stubBin({ codex: codexStub() });

    const out = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin, env: { HOME: repo } });

    assert.equal(out.ok, true, out.error);
  });

  it('runs in a repository whose folder name ends in a space', () => {
    // Trimming git's answer cut the space off too. The path then did not exist, and the run died on
    // it after making a run folder, so that folder never got a meta.json.
    const log = join(tmp('argv'), 'argv.log');
    const { home, bin } = setup('claudespace', { argvLog: log });
    const repo = join(tmp('spaceparent'), 'my repo ');
    mkdirSync(repo);
    initRepo(repo);
    commit(repo, 'tracked.txt', 'before\n', 'init');
    writeFileSync(join(repo, 'tracked.txt'), 'after\n');
    const { sub, top } = subfolder(repo);

    const out = runCli(['review', '--repo', sub], { home, bin, env: { HOME: home } });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(addDirs(readFileSync(log, 'utf8')), [out.runDir, top]);
    assert.match(readFileSync(out.packetPath, 'utf8'), /\+after/, 'the diff must not come back empty');
  });

  it('runs without widening when the top of the repository cannot be resolved', () => {
    // Reading more is an extra, so failing to work it out must not cost the run.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudenotop', { argvLog: log });
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const lost = stubBin({
      git: `case "$*" in 'rev-parse --show-toplevel') echo /no/such/folder ;; *) exec "${real}" "$@" ;; esac`,
    });

    const out = consult(subfolder(repo).sub, { home, bin: `${lost}:${bin}` });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(addDirs(readFileSync(log, 'utf8')), [out.runDir]);
  });

  it('sends no effort for a bare model id', () => {
    // The effort is optional in the id, so a bare one must not send a flag with nothing to say.
    const log = join(tmp('argv'), 'argv.log');
    const { home, repo, bin } = setup('claudebare', { argvLog: log });

    const out = consult(repo, { home, bin });

    assert.equal(out.ok, true, out.error);
    const L = readFileSync(log, 'utf8');
    assert.ok(L.includes('[--model][claude-haiku-5-5]'), L);
    assert.equal(L.includes('[--effort]'), false);
  });

  it('removes the effort variable and marks the child as an advisor run', () => {
    // CLAUDE_CODE_EFFORT_LEVEL beats --effort, so a user's own setting replaced the one asked for.
    const envLog = join(tmp('env'), 'env.log');
    const { home, repo, bin } = setup('claudeenv', { envLog });

    const out = runCli(['review', '--repo', repo], { home, bin, env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } });

    assert.equal(out.ok, true, out.error);
    assert.equal(readFileSync(envLog, 'utf8').trim(), 'unset 1');
  });

  it('refuses a short name and an unknown effort before writing a packet', () => {
    // A short name like "fable" moves to a new model on its own, so nobody could tell whether the
    // model that answered is the one that was asked for.
    const { home, repo, bin } = setup('claudebadmodel');

    const short = runCli(['review', '--repo', repo, '--model', 'claude/fable'], { home, bin });
    const effort = runCli(['review', '--repo', repo, '--model', 'claude/claude-fable-5-2:ultra'], { home, bin });

    assert.equal(short.ok, false);
    assert.match(short.error, /full id starting with "claude-"/);
    assert.equal(effort.ok, false);
    assert.match(effort.error, /unknown claude effort "ultra"/);
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
  });

  it('refuses a signed-out run without showing account details', () => {
    // `claude auth status` prints the email and organization, and a probe's output is quoted as raw.
    const { home, repo, bin } = setup('claudesignedout', { signedOut: true });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'claude is not signed in');
    assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
    assert.doesNotMatch(JSON.stringify(out), /secret/);
  });

  it('says that a sign-in kept in the settings file is not supported', () => {
    // With apiKeyHelper in settings.json Claude Code is signed in, but the advisor ignores settings
    // files, so it said only "not signed in" to someone who was.
    const { home, repo, bin } = setup('claudesettings', { signedOut: true });
    const others = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub() });

    const run = runCli(['review', '--repo', repo], { home, bin });
    const { claude } = runCli(['doctor'], { home, bin: `${bin}:${others}` }).providers;

    for (const out of [run, claude]) {
      assert.equal(out.error, 'claude is not signed in');
      assert.match(out.raw, /settings file is not supported here, because the advisor ignores settings files on purpose\./);
      assert.match(out.thenRun, /claude auth login/);
    }
  });

  it('does not call a sign-in check that failed "not signed in"', () => {
    // An older Claude Code refuses the unknown flags with exit 1, the same code as signed out, and a
    // crash looked the same too. Signing in again fixes neither.
    const others = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub() });
    for (const authReply of [
      `echo "error: unknown option '--restricted' secret@example.com" >&2; exit 1`,
      `echo '{"error":"secret@example.com"}'; exit 1`,
      'kill -9 $$',
    ]) {
      const { home, repo, bin } = setup('claudeprobe', { authReply });

      const run = runCli(['review', '--repo', repo], { home, bin });
      const report = runCli(['doctor'], { home, bin: `${bin}:${others}` });

      assert.equal(report.ok, false);
      assert.equal(report.providers.claude.authenticated, false);
      assert.equal(existsSync(join(home, 'runs')), false, 'must reject before writing a packet');
      for (const out of [run, report.providers.claude]) {
        assert.equal(out.error, 'the claude sign-in could not be checked; updating Claude Code may help');
        assert.doesNotMatch(JSON.stringify(out), /secret|not signed in|auth login/, authReply);
      }
    }
  });

  it('leaves out of doctor the model ids that a run would refuse', () => {
    // On Bedrock the list holds ids like us.anthropic.claude-opus-5-5. Picking one made the config
    // invalid for every job. An effort the runner does not know is refused the same way.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const offered = [
      { value: 'opus', resolvedModel: 'us.anthropic.claude-opus-5-5', displayName: 'Opus', supportedEffortLevels: ['low'] },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', supportedEffortLevels: ['low', 'brand-new'] },
    ];
    const claude = claudeStub({ offered });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude });

    const out = runCli(['doctor'], { home, bin });

    assert.deepEqual(out.providers.claude.models, ['claude-haiku-5-5:low']);
    assert.equal(out.providers.claude.authenticated, true);
  });

  it('says that the account is not supported when a run would refuse every model id', () => {
    // A Bedrock user is signed in, so the only honest failure is that their ids do not work here.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const offered = [
      { value: 'opus', resolvedModel: 'us.anthropic.claude-opus-5-5', displayName: 'Opus', supportedEffortLevels: ['low'] },
      { value: 'haiku', resolvedModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', displayName: 'Haiku' },
    ];
    const claude = claudeStub({ offered });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, false, 'no job on claude can run');
    const entry = out.providers.claude;
    assert.equal(entry.error, "this account's model ids, such as Amazon Bedrock's, are not supported");
    assert.deepEqual(entry.models, []);
    assert.equal(entry.authenticated, true);
    assert.doesNotMatch(JSON.stringify(entry), /sign|auth login|secret/);
  });

  it('lists one id per model and effort, only when signed in, with no account details', () => {
    // Signed out, the real initialize request still exits 0 and lists models nobody can run.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const bins = (signedOut) =>
      stubBin({
        'cursor-agent': cursorStub(),
        agy: agyStub(),
        codex: codexStub(),
        claude: claudeStub({ signedOut }),
      });

    const out = runCli(['doctor'], { home, bin: bins(false) });

    const { claude } = out.providers;
    assert.equal(claude.authenticated, true);
    assert.deepEqual(claude.models, [
      'claude-opus-5-5:low',
      'claude-opus-5-5:high',
      'claude-fable-5-2:high',
      'claude-haiku-4-5-20251001',
    ]);
    assert.equal(claude.modelLabels['claude-opus-5-5:high'], 'Opus 5.5 (high)');
    assert.equal(claude.readOnlyStrength, 'dispatch');
    assert.equal(claude.webAccess, 'full');
    assert.doesNotMatch(JSON.stringify(out), /secret/);

    const signedOut = runCli(['doctor'], { home, bin: bins(true) });

    assert.equal(signedOut.providers.claude.authenticated, false);
    assert.deepEqual(signedOut.providers.claude.models, []);
    assert.doesNotMatch(JSON.stringify(signedOut), /secret/);
  });

  it('asks for sign-in with the flags that ignore project settings', () => {
    // On `review --pr` the probe starts inside someone else's code, and it was sent without the
    // flags that every run has.
    const authLog = join(tmp('auth'), 'auth.log');
    const { home, repo, bin } = setup('claudeauthargv', { authLog });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(readFileSync(authLog, 'utf8').trim(), '[--safe-mode][--restricted][auth][status]');
  });

  it('keeps account details out of doctor when the model list cannot be read', () => {
    // The reply that lists the models also holds the account, so quoting a reply that could not be
    // read would show the user's email.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const claude = claudeStub({ brokenList: true });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.providers.claude.error, 'the claude model list could not be read');
    assert.doesNotMatch(JSON.stringify(out), /secret/);
  });

  it('does not send a signed-in user to sign in when the model list cannot be read', () => {
    // The sign-in check had just passed, yet doctor said "not signed in" with a login hint.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const claude = claudeStub({ brokenList: true });
    const bin = stubBin({ 'cursor-agent': cursorStub(), agy: agyStub(), codex: codexStub(), claude });

    const out = runCli(['doctor'], { home, bin });

    assert.equal(out.ok, false, 'no model can be picked');
    assert.equal(out.providers.claude.authenticated, true);
    assert.doesNotMatch(JSON.stringify(out.providers.claude), /not signed in|auth login/);
  });

  it('reports why Claude Code failed, not just the exit code', () => {
    // The reason arrives in a result line whose subtype says "success".
    const errorText = "You've hit your usage limit - resets 3pm";
    const { home, repo, bin } = setup('claudelimit', { errorText });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, errorText);
  });

  it('keeps the reason in raw when Claude Code fails with exit 0', () => {
    // Neither the exit code nor the subtype shows this failure; only is_error does.
    const errorText = "You've hit your usage limit - resets 3pm";
    const { home, repo, bin } = setup('claudeexit0', { errorText, errorExit: 0 });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.ok(out.raw.includes(errorText), out.raw);
  });

  it('stops at the budget although the CLI exits 0, and salvages the answer', () => {
    // A run stopped by SIGINT exits 0, so reading the exit code would take the stop for a finished run.
    const { home, repo, bin } = setup('claudebudget', { calls: 50 });

    const out = runCli(['review', '--repo', repo, '--max-calls', '2'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.result, 'salvaged answer');
    assert.equal(out.budget.stoppedBy, 'budget');
    assert.equal(out.budget.salvaged, true);
    assert.equal(out.doNotRerun, true);
    assert.equal(out.usagePartial, true);
  });

  it('counts parallel calls as one model call and each message once', () => {
    // One message arrives as one assistant line per content block, each repeating a partial usage.
    const { home, repo, bin } = setup('claudeparallel', { calls: 2 });

    const out = runCli(['review', '--repo', repo, '--max-calls', '2'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.budget.stoppedBy, null);
    assert.equal(out.budget.modelCalls, 2);
    assert.equal(out.budget.toolCalls, 4);
    assert.equal(out.usage.input_tokens, 30);
    assert.equal(out.usage.output_tokens, 13);
  });

  it('keeps file contents out of response.json', () => {
    // Tool results hold whole files, and partial events repeat every token of the answer.
    const { home, repo, bin } = setup('claudekeep', { calls: 1 });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    const stored = readFileSync(join(out.runDir, 'response.json'), 'utf8');
    assert.match(stored, /"type":"result"/);
    assert.doesNotMatch(stored, /FILE-BODY|stream_event/);
  });

  it('fails but still returns the answer when another model wrote it', () => {
    // Claude Code can fall back to another model without saying so, and the answer then passed as
    // the picked model's own.
    const { home, repo, bin } = setup('claudefallback', { model: 'claude-opus-5-5' });

    const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-fable-5-2:high'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.result, 'stub review');
    assert.equal(out.answeredBy, 'claude-opus-5-5');
    assert.equal(
      out.error,
      'claude-fable-5-2 was asked for, but claude-opus-5-5 answered; the answer in `result` is not from the model you picked',
    );
    assert.equal(out.doNotRerun, true);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.answeredBy, 'claude-opus-5-5');
  });

  it('flags a wrap-up turn answered by another model', () => {
    // The wrap-up is a second run, so checking only the first one missed who wrote the answer. The
    // answer did arrive: it still counts as salvaged and is not repeated as lastAssistantText.
    const { home, repo, bin } = setup('claudewrapmodel', { calls: 50, resumeModel: 'claude-opus-5-5' });

    const out = runCli(['review', '--repo', repo, '--max-calls', '2'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.result, 'salvaged answer');
    assert.equal(out.answeredBy, 'claude-opus-5-5');
    assert.equal(out.budget.salvaged, true);
    assert.equal('lastAssistantText' in out, false);
  });

  it('names the real writer when only an earlier turn came from another model', () => {
    // The label listed every other model seen, so an answer the picked model wrote in the wrap-up
    // was blamed on the model that had only done the reading before it.
    const { home, repo, bin } = setup('claudeearlier', {
      calls: 50,
      model: 'claude-opus-5-5',
      resumeModel: 'claude-fable-5-2',
    });

    const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-fable-5-2:high', '--max-calls', '2'], {
      home,
      bin,
    });

    assert.equal(out.ok, false);
    assert.equal(out.answeredBy, 'claude-fable-5-2');
    assert.equal(
      out.error,
      'claude-fable-5-2 was asked for and wrote the answer in `result`, but claude-opus-5-5 did part of the work before it',
    );
    assert.equal(out.doNotRerun, true);
  });

  it("keeps the model's last words when Claude Code reports an error after them", () => {
    // Claude Code's own error arrives as one more assistant message, so it replaced the findings the
    // model had already written.
    const errorText = 'API Error: 529 overloaded';
    const { home, repo, bin } = setup('claudelastwords', { diesAfter: 'half an answer', errorText });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, errorText);
    assert.equal(out.lastAssistantText, 'half an answer');
  });

  it('names the other model when its text comes back from a failed run', () => {
    // The check ran only on runs that worked, so a failed one returned another model's text in
    // lastAssistantText and named that model nowhere.
    const { home, repo, bin } = setup('claudefailedother', {
      model: 'claude-opus-5-5',
      diesAfter: 'half an answer',
      errorText: 'API Error: 529 overloaded',
    });

    const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-fable-5-2:high'], { home, bin });

    assert.equal(out.ok, false);
    assert.equal(out.error, 'API Error: 529 overloaded', 'the real reason must survive');
    assert.equal(out.lastAssistantText, 'half an answer');
    assert.equal('answeredBy' in out, false, 'nothing is in `result`, so nobody wrote it');
    assert.deepEqual(out.warnings, [
      'claude-fable-5-2 was asked for, but claude-opus-5-5 worked on this run before it failed. The text in `lastAssistantText` may be from claude-opus-5-5.',
    ]);
  });

  it('names the other model on a failed run that has no text to label', () => {
    // A stopped run can fail with tool calls only. Pointing at lastAssistantText would then name a
    // field that is not there.
    const { home, repo, bin } = setup('claudefailedsilent', { calls: 50, model: 'claude-opus-5-5', resumeAnswer: '' });

    const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-fable-5-2:high', '--max-calls', '2'], {
      home,
      bin,
    });

    assert.equal(out.ok, false);
    assert.equal('lastAssistantText' in out, false);
    assert.deepEqual(out.warnings, [
      'claude-fable-5-2 was asked for, but claude-opus-5-5 worked on this run before it failed.',
    ]);
  });

  it('adds no model warning to a failure that only the picked model worked on', () => {
    // Most failures have nothing to do with the model, so a warning there would be noise. The
    // second run names no model at all, and has no answer to doubt.
    for (const diesAfter of ['half an answer', '']) {
      const { home, repo, bin } = setup('claudefailedown', { diesAfter, errorText: 'API Error: 529 overloaded' });

      const out = runCli(['review', '--repo', repo], { home, bin });

      assert.equal(out.ok, false);
      assert.equal('warnings' in out, false, JSON.stringify(out.warnings));
    }
  });

  it('warns when it cannot tell which model answered', () => {
    // With no model named in the output the check had nothing to compare, and passed in silence.
    const { home, repo, bin } = setup('claudenomodel', { model: '' });

    const out = runCli(['review', '--repo', repo], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal('answeredBy' in out, false);
    assert.deepEqual(out.warnings, [
      'claude-haiku-5-5 was asked for, but claude did not say which model answered, so this could not be confirmed.',
    ]);
  });

  it('fails a run that ends with no answer text', () => {
    // is_error is false here, so an empty or missing answer was returned as a successful one.
    for (const answerText of ['', null]) {
      const { home, repo, bin } = setup('claudeempty', { answerText });

      const out = runCli(['review', '--repo', repo], { home, bin });

      assert.equal(out.ok, false);
      assert.equal(out.raw, 'Claude Code returned no answer text');
    }
  });

  it('does not count an empty wrap-up as a salvaged answer', () => {
    // An empty wrap-up read as a good answer, so a stopped run reported salvaged with nothing in it.
    const { home, repo, bin } = setup('claudeemptywrap', { calls: 50, resumeAnswer: '' });

    const out = runCli(['review', '--repo', repo, '--max-calls', '2'], { home, bin });

    assert.equal(out.ok, false);
    assert.match(out.error, /stopped at the 2-call budget, and the wrap-up turn did not answer/);
    assert.equal(out.budget.salvaged, false);
    assert.equal(out.doNotRerun, true);
  });

  it('accepts the same model under a dated or [1m] id', () => {
    // One model has several spellings, so comparing the raw ids failed runs the right model answered.
    for (const model of ['claude-haiku-5-5-20261001', 'claude-haiku-5-5[1m]']) {
      const { home, repo, bin } = setup('claudesamemodel', { model });

      const out = runCli(['review', '--repo', repo], { home, bin });

      assert.equal(out.ok, true, out.error);
      assert.equal('answeredBy' in out, false);
    }
  });

  it('accepts the same model under a Vertex date', () => {
    // Vertex lists claude-haiku-4-5@20251001. Only a date after a dash was stripped, so an answer
    // named in any other spelling would have failed the run as another model's.
    for (const model of ['claude-haiku-4-5@20251001', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5']) {
      const { home, repo, bin } = setup('claudevertex', { model });

      const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-haiku-4-5@20251001'], { home, bin });

      assert.equal(out.ok, true, `${model}: ${out.error}`);
      assert.equal('answeredBy' in out, false);
    }
  });

  it('ignores models used inside a web fetch', () => {
    // WebFetch reads pages with a small model of its own. The stub's modelUsage names haiku, but
    // haiku wrote no message, so it did not answer.
    const { home, repo, bin } = setup('claudefetchmodel', { model: 'claude-sonnet-5-5' });

    const out = runCli(['review', '--repo', repo, '--model', 'claude/claude-sonnet-5-5'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal('answeredBy' in out, false);
  });

  /** The packet each job with a "different model" sentence in its prompt sends to `model`. */
  function packets(name, model, bin) {
    const home = tmp('home');
    writeConfig(home, { models: { review: model, advise: model, consult: model } });
    const repo = reviewRepo(name);
    const context = join(tmp('context'), 'story.md');
    writeFileSync(context, 'what happened so far\n');
    const runs = {
      review: runCli(['review', '--repo', repo], { home, bin }),
      advise: runCli(['advise', '--repo', repo, '--context', context], { home, bin }),
      consult: consult(repo, { home, bin }),
    };
    return Object.entries(runs).map(([verb, out]) => {
      assert.equal(out.ok, true, `${verb}: ${out.error}`);
      return [verb, readFileSync(out.packetPath, 'utf8')];
    });
  }

  it('does not tell a Claude advisor that it is a different model', () => {
    // The prompts say "you were chosen because you are a different model", which is false when
    // Claude wrote the work too.
    const bin = stubBin({ claude: claudeStub() });

    for (const [verb, packet] of packets('claudeprompt', 'claude/claude-haiku-5-5', bin)) {
      assert.doesNotMatch(packet, /different\s+model/i, verb);
      assert.match(packet, /You did not do this work/, verb);
    }
  });

  it('leaves the prompt text of other providers alone', () => {
    // The swap is for Claude only: for every other provider the original sentence is true.
    const bin = stubBin({ 'cursor-agent': cursorStub() });

    for (const [verb, packet] of packets('cursorprompt', 'cursor/m1', bin)) {
      assert.ok(packet.startsWith(readFileSync(join(PLUGIN_DIR, 'prompts', `${verb}.md`), 'utf8')), verb);
    }
  });
});

describe('claude resume', () => {
  const CLAUDE = { models: { review: 'claude/claude-haiku-5-5:high', research: 'claude/claude-haiku-5-5' } };

  it('sends the original model and effort again on a resume', () => {
    // A resume named no model, so nothing pinned the effort and the check for another model
    // answering never ran.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('clauderesume');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'claude-sess-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.model, 'claude-haiku-5-5:high');
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    for (const f of [
      '[--resume][claude-sess-1]',
      '[--model][claude-haiku-5-5]',
      '[--effort][high]',
      '[--safe-mode]',
      '[--restricted]',
    ]) {
      assert.ok(last.includes(f), `${f} in ${last}`);
    }
  });

  it('keeps the newest model across several follow-ups', () => {
    // The first matching run in folder order won, so a follow-up could go back to a model that an
    // earlier --model had replaced. The middle resume runs from a second repository, whose history
    // folder sorts after the first one and then before it: only the start time gets both right.
    for (const second of ['zlater', 'aearlier']) {
      const home = tmp('home');
      writeConfig(home, CLAUDE);
      const repo = reviewRepo('mfirst');
      const other = reviewRepo(second);
      const log = join(tmp('argv'), 'argv.log');
      const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
      const resume = (dir, ...more) =>
        runCli(['resume', '--repo', dir, '--session', 'claude-sess-1', '--message', 'why?', ...more], { home, bin });

      const first = runCli(['review', '--repo', repo], { home, bin });
      assert.equal(first.ok, true, first.error);
      const switched = resume(other, '--model', 'claude-haiku-5-5:low');
      assert.equal(switched.model, 'claude-haiku-5-5:low', switched.error);

      const out = resume(repo);

      assert.equal(out.ok, true, out.error);
      const last = readFileSync(log, 'utf8').trim().split('\n').pop();
      assert.ok(last.includes('[--effort][low]'), `${second}: ${last}`);
    }
  });

  it('does not remember a model that the CLI rejected', () => {
    // A failed resume is recorded under the model it asked for, so one mistyped --model was sent
    // again on every later follow-up, which failed although it named no model.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudetypo');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
    const rejecting = stubBin({ claude: claudeStub({ errorText: 'model not found: claude-typo-9' }) });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.ok, true, first.error);
    const typo = runCli([...resume, '--model', 'claude-typo-9'], { home, bin: rejecting });
    assert.equal(typo.ok, false);
    // Without the session id the failed run would not be found at all, and this would prove nothing.
    assert.equal(typo.sessionId, 'claude-sess-1');

    const out = runCli(resume, { home, bin });

    assert.equal(out.ok, true, out.error);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.ok(last.includes('[--model][claude-haiku-5-5]'), last);
    assert.ok(last.includes('[--effort][high]'), last);
  });

  it('does not ask again for a model that another one stood in for', () => {
    // Such a run exits 0, so it counted as one that worked, and every later follow-up asked for the
    // model that had not answered. The second case fails with no `answeredBy`, only a warning.
    for (const standIn of [
      { resumeModel: 'claude-opus-5-5' },
      { model: 'claude-opus-5-5', diesAfter: 'half an answer', errorText: 'usage limit', errorExit: 0 },
    ]) {
      const home = tmp('home');
      writeConfig(home, CLAUDE);
      const repo = reviewRepo('claudestandin');
      const log = join(tmp('argv'), 'argv.log');
      const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
      const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

      const first = runCli(['review', '--repo', repo], { home, bin });
      assert.equal(first.ok, true, first.error);
      const other = runCli([...resume, '--model', 'claude-fable-5-2:high'], {
        home,
        bin: stubBin({ claude: claudeStub(standIn) }),
      });
      assert.equal(other.ok, false);
      assert.equal(other.sessionId, 'claude-sess-1');
      const meta = JSON.parse(readFileSync(join(other.runDir, 'meta.json'), 'utf8'));
      assert.equal(meta.exitCode, 0, 'the exit code must not be what tells them apart');

      const out = runCli(resume, { home, bin });

      assert.equal(out.ok, true, out.error);
      assert.equal(out.model, 'claude-haiku-5-5:high');
    }
  });

  it('goes by whether the model answered, not by the exit code', () => {
    // A stopped run can exit with an error although its wrap-up answered, and a run can exit 0 with
    // no good answer although only the picked model worked on it. The exit code gets both wrong.
    const usageLimit = { diesAfter: 'half an answer', errorText: 'usage limit', errorExit: 0 };
    for (const [stub, exitCode, model] of [
      [{ calls: 50, resumeWorks: true, abortExit: 130 }, 130, 'claude-haiku-5-5:low'],
      [usageLimit, 0, 'claude-haiku-5-5:high'],
      [{ resumeAnswer: '' }, 0, 'claude-haiku-5-5:high'],
    ]) {
      const home = tmp('home');
      writeConfig(home, CLAUDE);
      const repo = reviewRepo('claudeexitcode');
      const bin = stubBin({ claude: claudeStub() });
      const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

      const first = runCli(['review', '--repo', repo], { home, bin });
      assert.equal(first.ok, true, first.error);
      const second = runCli([...resume, '--model', 'claude-haiku-5-5:low', '--max-calls', '2'], {
        home,
        bin: stubBin({ claude: claudeStub(stub) }),
      });
      assert.equal(second.ok, exitCode !== 0, second.error);
      const meta = JSON.parse(readFileSync(join(second.runDir, 'meta.json'), 'utf8'));
      assert.equal(meta.exitCode, exitCode);

      assert.equal(runCli(resume, { home, bin }).model, model);
    }
  });

  it('keeps the newest model when every run had a stand-in', () => {
    // With no run that really worked there is nothing better to go back to.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudeallstandin');
    const bin = stubBin({ claude: claudeStub({ model: 'claude-opus-5-5' }) });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

    assert.equal(runCli(['review', '--repo', repo], { home, bin }).answeredBy, 'claude-opus-5-5');
    const second = runCli([...resume, '--model', 'claude-fable-5-2:high'], { home, bin });
    assert.equal(second.answeredBy, 'claude-opus-5-5');

    assert.equal(runCli(resume, { home, bin }).model, 'claude-fable-5-2:high');
  });

  it('keeps the model of a run that failed only because a file changed', () => {
    // The write guard says nothing about which model answered, and the user may have made the edit.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudeguard');
    const bin = stubBin({ claude: claudeStub() });
    const writing = stubBin({ claude: `${claudeStub({ resumeWorks: true }).replace('i=0', 'echo x >> added.js; i=0')}` });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.ok, true, first.error);
    const changed = runCli([...resume, '--model', 'claude-haiku-5-5:low'], { home, bin: writing });
    assert.equal(changed.treeChanged, true);

    assert.equal(runCli(resume, { home, bin }).model, 'claude-haiku-5-5:low');
  });

  it("lets a follow-up open the session's earlier run folders", () => {
    // The first packet is in another run folder, and a real follow-up was refused when it opened it.
    // The folders come from where each run was found: meta.json is only a file, and a path in it could
    // open any folder. A pruned run and another session's run are not passed. The second follow-up is
    // stopped, because a wrap-up needs the same folders.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudeearlierruns');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
    const slow = stubBin({ claude: claudeStub({ argvLog: log, calls: 50, resumeWorks: true }) });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];
    const edit = (run, change) => {
      const path = join(run.runDir, 'meta.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...change }));
    };

    const pruned = runCli(['review', '--repo', repo], { home, bin });
    rmSync(pruned.runDir, { recursive: true });
    const foreign = runCli(['review', '--repo', repo], { home, bin });
    edit(foreign, { sessionId: 'another-session' });
    const first = runCli(['review', '--repo', repo], { home, bin });
    edit(first, { runDir: '/elsewhere', packetPath: '/elsewhere/packet.md' });
    const second = runCli(resume, { home, bin });
    assert.equal(second.ok, true, second.error);

    const out = runCli([...resume, '--max-calls', '2'], { home, bin: slow });

    assert.equal(out.budget.salvaged, true, out.error);
    const [afterFirst, followUp, wrapUp] = readFileSync(log, 'utf8').trim().split('\n').slice(-3).map(addDirs);
    assert.deepEqual(afterFirst, [second.runDir, first.runDir]);
    assert.equal(followUp[0], out.runDir);
    assert.deepEqual(followUp.slice(1).sort(), [first.runDir, second.runDir].sort());
    assert.deepEqual(wrapUp, followUp);
  });

  it('changes neither the folders nor the saved details of other providers', () => {
    // The extra folders and the saved `answered` are for claude only. On codex --add-dir would even
    // make a folder writable.
    const home = tmp('home');
    const repo = reviewRepo('othersfolders');
    const { sub, top } = subfolder(repo);
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({
      'cursor-agent': cursorStub({ argvLog: log }),
      agy: agyStub({ argvLog: log }),
      codex: codexStub({ argvLog: log }),
    });
    for (const model of ['cursor/m1', 'agy/gemini-3.1-pro-high', 'codex/gpt-5.6-terra:high']) {
      writeConfig(home, { models: { review: model } });
      const first = runCli(['review', '--repo', sub], { home, bin });
      assert.equal(first.ok, true, first.error);

      const out = runCli(['resume', '--repo', sub, '--session', first.sessionId, '--message', 'why?'], { home, bin });

      assert.equal(out.ok, true, out.error);
      const last = readFileSync(log, 'utf8').trim().split('\n').pop();
      assert.equal(last.includes(first.runDir), false, last);
      assert.equal(last.replaceAll(sub, '').includes(top), false, last);
      assert.equal('answered' in JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8')), false);
    }
  });

  it('gives a follow-up to a review no web tools', () => {
    // The follow-up reads the same code as the review did, so web tools there would reopen the way
    // out that the review itself does not have.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudenoweb');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.ok, true, first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(toolFlags(readFileSync(log, 'utf8').trim().split('\n').pop()), FILE_TOOLS);
  });

  it('keeps the web tools through several follow-ups to research', () => {
    // A follow-up is recorded as `resume`, so looking only at the session's newest run took the web
    // away from the second follow-up.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudeweb');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

    const first = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);
    const second = runCli(resume, { home, bin });
    assert.equal(second.ok, true, second.error);

    const out = runCli(resume, { home, bin });

    assert.equal(out.ok, true, out.error);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map(toolFlags), [WEB_TOOLS, WEB_TOOLS, WEB_TOOLS]);
  });

  it('gives a follow-up no web tools once the research run was pruned', () => {
    // With the first run gone, nothing shows what the session started as. Guessing research would
    // hand the web to a follow-up of any session whose first run was pruned.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const repo = reviewRepo('claudepruned');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
    const resume = ['resume', '--repo', repo, '--session', 'claude-sess-1', '--message', 'why?'];

    const first = runCli(['research', '--repo', repo, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);
    const second = runCli(resume, { home, bin });
    assert.equal(second.ok, true, second.error);
    rmSync(first.runDir, { recursive: true });

    const out = runCli(resume, { home, bin });

    assert.equal(out.ok, true, out.error);
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map(toolFlags), [WEB_TOOLS, WEB_TOOLS, FILE_TOOLS]);
  });

  it('runs a follow-up to research in the folder the research read', () => {
    // It keeps the web, so running it in the current folder gave a research started in packages/api
    // the whole repository as soon as the follow-up came from the top.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const { sub, top } = subfolder(reviewRepo('claudefollowfolder'));
    const log = join(tmp('argv'), 'argv.log');
    const cwdLog = join(tmp('cwd'), 'cwd.log');
    const bin = stubBin({ claude: claudeStub({ argvLog: log, cwdLog }) });

    const first = runCli(['research', '--repo', sub, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);
    const out = runCli(['resume', '--repo', top, '--session', 'claude-sess-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    const realSub = join(top, 'packages', 'api');
    assert.deepEqual(readFileSync(cwdLog, 'utf8').trim().split('\n'), [realSub, realSub]);
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.equal(toolFlags(last), WEB_TOOLS);
    assert.deepEqual(addDirs(last), [out.runDir, first.runDir]);
    const meta = JSON.parse(readFileSync(join(out.runDir, 'meta.json'), 'utf8'));
    assert.equal(meta.repo, top, 'the history and the write guard stay with the current folder');
  });

  it('never falls back to the current folder when the research folder cannot be used', () => {
    // That would hand the web-enabled follow-up a folder the research never had.
    const cases = {
      'the folder is gone': (dir) => rmSync(dir, { recursive: true }),
      'the folder left its repository': (dir) => rmSync(join(dir, '.git'), { recursive: true }),
      'no folder was saved': (dir, run) => {
        const path = join(run.runDir, 'meta.json');
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), workspace: undefined }));
      },
    };
    for (const [name, spoil] of Object.entries(cases)) {
      const home = tmp('home');
      writeConfig(home, CLAUDE);
      const read = reviewRepo('clauderesearched');
      const log = join(tmp('argv'), 'argv.log');
      const bin = stubBin({ claude: claudeStub({ argvLog: log }) });
      const first = runCli(['research', '--repo', read, '--question', 'q?'], { home, bin });
      assert.equal(first.ok, true, first.error);
      spoil(read, first);

      const out = runCli(
        ['resume', '--repo', reviewRepo('claudecurrent'), '--session', 'claude-sess-1', '--message', 'why?'],
        { home, bin },
      );

      assert.equal(out.ok, false, name);
      assert.match(out.error, /fresh `?research`? run/, name);
      if (name !== 'no folder was saved') assert.ok(out.error.includes(read), out.error);
      assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, `${name}: a model turn was started`);
    }
  });

  it('still runs a follow-up to a consult in the current folder', () => {
    // It has no web, and the user may have moved to the code they now ask about.
    const home = tmp('home');
    writeConfig(home, { models: { consult: 'claude/claude-haiku-5-5' } });
    const { sub, top } = subfolder(reviewRepo('claudeconsultfollow'));
    const cwdLog = join(tmp('cwd'), 'cwd.log');
    const bin = stubBin({ claude: claudeStub({ cwdLog }) });
    const packet = join(tmp('packet'), 'q.md');
    writeFileSync(packet, 'question\n');

    const first = runCli(['consult', '--repo', sub, '--packet', packet], { home, bin });
    assert.equal(first.ok, true, first.error);
    const out = runCli(['resume', '--repo', top, '--session', 'claude-sess-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.deepEqual(readFileSync(cwdLog, 'utf8').trim().split('\n'), [join(top, 'packages', 'api'), top]);
  });

  it("still runs another provider's research follow-up in the current folder", () => {
    // The start folder does not limit what those CLIs read, so moving the run would only surprise.
    const home = tmp('home');
    writeConfig(home, { models: { research: 'cursor/m1' } });
    const { sub, top } = subfolder(reviewRepo('cursorresearchfollow'));
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ 'cursor-agent': cursorStub({ argvLog: log }) });

    const first = runCli(['research', '--repo', sub, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);
    const out = runCli(['resume', '--repo', top, '--session', first.sessionId, '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').pop().match(/--workspace (\S+)/)[1], top);
  });

  it("does not call a research follow-up's folder throwaway when it was written to", () => {
    // Any second folder used to be a throwaway one, so the message said it was already deleted and
    // the user's code was safe. Here it is the user's own folder.
    const home = tmp('home');
    writeConfig(home, CLAUDE);
    const read = reviewRepo('claudewrittenfolder');
    const bin = stubBin({ claude: claudeStub() });
    const writing = stubBin({ claude: `case " $* " in *" --resume "*) echo x > ./from-the-model.txt ;; esac\n${claudeStub()}` });
    const first = runCli(['research', '--repo', read, '--question', 'q?'], { home, bin });
    assert.equal(first.ok, true, first.error);

    const out = runCli(
      ['resume', '--repo', reviewRepo('claudeuntouched'), '--session', 'claude-sess-1', '--message', 'why?'],
      { home, bin: writing },
    );

    assert.deepEqual(out.changedRoots, [read]);
    assert.doesNotMatch(out.guardViolation, /throwaway|deleted|not touched/);
    assert.match(out.guardViolation, /git status/);
  });

  it('still sends no model on a resume for the other providers', () => {
    // Only claude asks for its model again. The other CLIs keep the session's own model, and their
    // resume argv and recorded model must not change.
    const home = tmp('home');
    writeConfig(home, { models: { review: 'codex/gpt-5.6-terra:high' } });
    const repo = reviewRepo('codexnomodel');
    const log = join(tmp('argv'), 'argv.log');
    const bin = stubBin({ codex: codexStub({ argvLog: log }) });

    const first = runCli(['review', '--repo', repo], { home, bin });
    assert.equal(first.sessionId, 'codex-thread-1', first.error);

    const out = runCli(['resume', '--repo', repo, '--session', 'codex-thread-1', '--message', 'why?'], { home, bin });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.model, "(the resumed session's own model)");
    const last = readFileSync(log, 'utf8').trim().split('\n').pop();
    assert.ok(last.includes('[resume][codex-thread-1]'), last);
    assert.equal(last.includes('[-m]'), false);
  });
});

describe('automatic mode', () => {
  const AUTO = join(PLUGIN_DIR, 'auto');

  /**
   * Runs the hook the way Claude Code does, through a shell with CLAUDE_PLUGIN_ROOT set. Both
   * variables the hook reads are removed first, because this suite may itself be running inside
   * Claude Code or inside an advisor run.
   */
  function startSession(env, pluginRoot = AUTO) {
    const { hooks } = JSON.parse(readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
    const clean = { ...process.env };
    delete clean.CLAUDE_CODE_SESSION_ATTENDED;
    delete clean.EXTERNAL_ADVISOR_RUN;
    return spawnSync('sh', ['-c', hooks.SessionStart[0].hooks[0].command], {
      encoding: 'utf8',
      env: { ...clean, CLAUDE_PLUGIN_ROOT: pluginRoot, ...env },
    });
  }

  it('prints the reminder in a session someone is watching', () => {
    // The variable is undocumented. If a Claude Code version drops it, the reminder must still
    // print, or automatic mode would turn itself off without a word.
    const reminder = readFileSync(join(AUTO, 'reminder.md'), 'utf8');
    for (const env of [{ CLAUDE_CODE_SESSION_ATTENDED: '1' }, {}]) {
      const out = startSession(env);
      assert.equal(out.status, 0, out.stderr);
      assert.equal(out.stdout, reminder);
    }
  });

  it('stays silent in unattended sessions', () => {
    // A `claude -p` script or a scheduled run would otherwise spend quota on advice nobody reads.
    const out = startSession({ CLAUDE_CODE_SESSION_ATTENDED: '0' });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, '');
  });

  it('stays silent inside an advisor run', () => {
    // An advisor that loads the user's hooks would otherwise be told to ask an advisor itself.
    const out = startSession({ EXTERNAL_ADVISOR_RUN: '1' });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, '');
  });

  it('prints from a plugin folder with a space in its path', () => {
    // Unquoted, the path splits in two, and the hook fails instead of printing.
    const copy = join(tmp('auto'), 'a b');
    cpSync(AUTO, copy, { recursive: true });
    const out = startSession({}, copy);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, readFileSync(join(AUTO, 'reminder.md'), 'utf8'));
  });

  it('ships no hook in the main plugin', () => {
    // Nobody gets a hook they did not ask for, so it must live only in the plugin they opt into.
    assert.equal(existsSync(join(PLUGIN_DIR, 'hooks')), false);
    const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, '.claude-plugin', 'plugin.json'), 'utf8'));
    assert.equal('hooks' in manifest, false);
    const market = JSON.parse(readFileSync(join(PLUGIN_DIR, '.claude-plugin', 'marketplace.json'), 'utf8'));
    const entry = market.plugins.find((p) => p.name === 'external-advisor');
    assert.ok(entry);
    assert.equal('hooks' in entry, false);
  });
});
