import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { UpdateStatus } from '../src/types/update.js';

const source = fileURLToPath(new URL('../scripts/self-update.sh', import.meta.url));
const systemPath = '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
const oldVersion = '1.1.0';
const newVersion = '1.2.0';
const tag = `codeman@${newVersion}`;
const updateId = 'fixture-update';
const bash = '/bin/bash';

interface Fixture {
  root: string;
  origin: string;
  repo: string;
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  runner: string;
  status: string;
  log: string;
  trace: string;
  previousSha: string;
  targetSha: string;
}

let fixture: Fixture;

function git(cwd: string, ...args: string[]): string {
  if (!cwd.startsWith(fixture.root + '/')) throw new Error('Git needs a temporary fixture cwd');
  return execFileSync(fixture.env.REAL_GIT!, args, {
    cwd,
    env: fixture.env,
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fake(name: string, body: string) {
  writeFileSync(join(fixture.bin, name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o755 });
}

beforeEach(() => {
  const root = mkdtempSync(join(homedir(), 'script-'));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo with spaces; literal');
  const home = join(root, 'home');
  const data = join(root, 'data');
  const bin = join(root, 'bin');
  const seed = join(root, 'seed');
  const runner = join(data, 'self-update-runner.sh');
  const status = join(data, 'update-status.json');
  const log = join(data, 'update.log');
  const trace = join(data, 'trace');
  for (const dir of [bin, home, data, seed, origin]) mkdirSync(dir);
  const realGit = execFileSync(bash, ['-c', 'command -v git'], {
    cwd: seed,
    env: { PATH: systemPath, HOME: home },
    encoding: 'utf8',
    timeout: 5_000,
  }).trim();
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${systemPath}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    CODEMAN_DATA_DIR: data,
    TMPDIR: root,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    REAL_GIT: realGit,
    REAL_NODE: process.execPath,
    FIXTURE_REPO: repo,
    FIXTURE_ORIGIN: origin,
    TRACE: trace,
    OLD_VERSION: oldVersion,
    NEW_VERSION: newVersion,
    FAIL_AT: '',
    SHELL_FIXTURES: join(root, 'shell-fixtures.sh'),
  };
  fixture = { root, origin, repo, home, bin, env, runner, status, log, trace, previousSha: '', targetSha: '' };
  git(origin, 'init', '--bare', '--initial-branch=local');
  git(seed, 'init', '--initial-branch=local');
  for (const release of [oldVersion, newVersion]) {
    writeFileSync(join(seed, 'release'), release + '\n');
    writeFileSync(join(seed, 'package.json'), JSON.stringify({ version: release }));
    writeFileSync(join(seed, 'package-lock.json'), JSON.stringify({ version: release }));
    writeFileSync(join(seed, '.gitignore'), '/dist/\n/node_modules/\n');
    if (release === newVersion) {
      writeFileSync(join(seed, 'new-in-release.txt'), 'release content\n');
      // Make the release index exceed the 1 KiB limit used by the checkout test.
      const indexFixture = join(seed, 'index-fixture');
      mkdirSync(indexFixture);
      for (let i = 0; i < 24; i++) writeFileSync(join(indexFixture, `file-${i}`), '');
      const nestedFixture = join(indexFixture, 'nested\n');
      mkdirSync(nestedFixture);
      writeFileSync(join(nestedFixture, 'file with spaces'), '');
      git(seed, 'add', 'new-in-release.txt', 'index-fixture');
    }
    git(seed, 'add', '.gitignore', 'release', 'package.json', 'package-lock.json');
    git(seed, 'commit', '-m', `Fixture release ${release}`);
    git(seed, 'tag', `codeman@${release}`);
    if (release === oldVersion) fixture.previousSha = git(seed, 'rev-parse', 'HEAD');
    else {
      fixture.targetSha = git(seed, 'rev-parse', 'HEAD');
      git(seed, 'tag', `aicodeman@${release}`);
    }
  }
  git(seed, 'push', origin, 'local', '--tags');
  git(seed, 'clone', '--no-tags', origin, repo);
  git(repo, 'reset', '--hard', fixture.previousSha);

  copyFileSync(source, runner);
  writeFileSync(
    status,
    JSON.stringify({
      updateId,
      phase: 'queued',
      message: 'Queued',
      fromVersion: oldVersion,
      toVersion: newVersion,
      startedAt: 123,
      updatedAt: 124,
    } satisfies UpdateStatus)
  );

  fake(
    'git',
    `
[[ "$PWD" == "$FIXTURE_REPO" ]] || exit 95
case "$1" in
  fetch)
    printf 'git:fetch\\n' >> "$TRACE"
    [[ "$FAIL_AT" != fetch ]] || exit 1
    if [[ "$FAIL_AT" == late-edit ]]; then printf 'late edit\\n' > release; fi
    if [[ "$FAIL_AT" == index-write-stash-late-edit ]]; then printf '# late edit\\n' >> .gitignore; fi
    [[ "$("$REAL_GIT" remote get-url origin)" == "$FIXTURE_ORIGIN" ]] || exit 95
    ;;
  stash)
    printf 'git:stash\\n' >> "$TRACE"
    [[ "$FAIL_AT" != stash ]] || exit 1
    if [[ "$FAIL_AT" == index-write-stash* && "$2" == push && "\${!#}" == codeman-failed-update-* ]]; then
      printf 'stash:rollback:failed\\n' >> "$TRACE"
      printf 'error: No space left on device\\n' >&2
      exit 1
    fi
    ;;
  -c|checkout)
    last="\${!#}"
    printf 'git:checkout:%s\\n' "$last" >> "$TRACE"
    if [[ "$FAIL_AT" == checkout && "$last" == *"@$NEW_VERSION" ]]; then exit 1; fi
    if [[ "$FAIL_AT" == checkout-late-edit && "$last" == "refs/tags/codeman@$NEW_VERSION" ]]; then
      printf '# late edit\\n' >> .gitignore
      exit 1
    fi
    if [[ "$FAIL_AT" == restore-checkout && "$last" == "$PREVIOUS_SHA" ]]; then exit 1; fi
    if [[ "$FAIL_AT" == index-write* && "$last" == "refs/tags/codeman@$NEW_VERSION" ]]; then
      # Limit only the release checkout. Small working files fit, but the index
      # write returns EFBIG. Ignoring SIGXFSZ lets Git report the write failure.
      if ( trap '' XFSZ; ulimit -f 1 && exec "$REAL_GIT" "$@" ); then exit 0; fi
      printf 'checkout:index-write:%s:%s\\n' "$("$REAL_GIT" rev-parse --verify HEAD)" "$(cat package.json)" >> "$TRACE"
      exit 1
    fi
    ;;
  restore)
    printf 'git:restore:%s\\n' "$*" >> "$TRACE"
    if [[ "$FAIL_AT" == index-write-stash && -e new-in-release.txt ]]; then
      echo "error: unable to write file: No space left on device" >&2
      exit 1
    fi
    ;;
  diff|rev-parse|status|symbolic-ref) ;;
  *) exit 95 ;;
esac
exec "$REAL_GIT" "$@"
`
  );
  fake(
    'npm',
    `
[[ "$PWD" == "$FIXTURE_REPO" ]] || exit 95
read -r release < release
case "$*" in
  'install --no-fund --no-audit --include=dev')
    printf 'npm:install:%s\\n' "$release" >> "$TRACE"
    mkdir -p node_modules
    if [[ "$FAIL_AT" == install && "$release" == "$NEW_VERSION" ]] ||
       [[ "$FAIL_AT" == restore-install && "$release" == "$OLD_VERSION" ]]; then
      printf 'partial\\n' > node_modules/release
      exit 1
    fi
    printf '%s\\n' "$release" > node_modules/release
    # npm can fail after writing usable dependencies.
    if [[ "$FAIL_AT" == build-restore-install && "$release" == "$OLD_VERSION" ]]; then exit 1; fi
    # A real install can rewrite the tracked lockfile.
    if [[ "$FAIL_AT" == build-dirty && "$release" == "$NEW_VERSION" ]]; then printf 'rewritten' > package-lock.json; fi
    ;;
  'run build')
    printf 'npm:build:%s\\n' "$release" >> "$TRACE"
    mkdir -p dist
    if [[ "$FAIL_AT" == build* && "$release" == "$NEW_VERSION" ]] ||
       [[ "$FAIL_AT" == restore-* ]]; then
      printf 'exit 1\\n' > dist/app
      exit 1
    fi
    printf '%s\\n' '#!/bin/sh' "test \\"\\$(cat node_modules/release)\\" = '$release' || exit 1" "printf '%s' '$release'" > dist/app
    ;;
  *) exit 95 ;;
esac
`
  );
  fake(
    'node',
    `
[[ "$#" == 2 && "$1" == -e && -n "\${PHASE:-}" && "$STATUS_FILE" == "$CODEMAN_DATA_DIR/update-status.json" ]] || exit 95
printf 'status:%s\\n' "$PHASE" >> "$TRACE"
if [[ "$PHASE" == stashing ]]; then printf 'message:stashing:%s\\n' "$MESSAGE" >> "$TRACE"; fi
[[ "$FAIL_AT:$PHASE" != marker:restarting ]] || exit 1
if [[ "$SUPERVISOR:$PHASE" == docker-compose:restarting ]]; then
  [[ -s "$HOME/.codeman/docker-build-source.json" ]] || exit 95
fi
exec "$REAL_NODE" "$@"
`
  );
  fake(
    'systemctl',
    `
printf 'systemctl:%s\\n' "$*" >> "$TRACE"
grep -Fq '"phase": "restarting"' "$CODEMAN_DATA_DIR/update-status.json" || exit 95
[[ "$FAIL_AT" != restart ]]
`
  );
  fake(
    'launchctl',
    `
printf 'launchctl:%s\\n' "$1" >> "$TRACE"
[[ "$1" != kickstart ]]
`
  );
  for (const name of ['docker', 'kill', 'pkill', 'killall', 'sudo', 'tmux', 'service', 'shutdown', 'reboot']) {
    fake(name, `printf '%s:unexpected\\n' "${name}" >> "$TRACE"\nexit 95\n`);
  }
  writeFileSync(
    env.SHELL_FIXTURES!,
    `
kill() {
  if [[ "$#" == 2 && "$1" == -0 && "$2" == "$!" && -n "$2" ]]; then
    [[ "$(jobs -pr)" == "$2" ]]
    return
  fi
  if [[ "$*" == "-0 9999999" ]]; then
    [[ "$FAIL_AT" == daemon-stuck ]]
    return
  fi
  printf 'kill:%s\\n' "$*" >> "$TRACE"
  if [[ "$*" == "-9 9999999" ]]; then return 0; fi
  [[ "$*" == 9999999 && "$FAIL_AT" != signal ]] &&
    grep -Fq '"phase": "restarting"' "$CODEMAN_DATA_DIR/update-status.json"
}
sleep() {
  if [[ "$1" == 3 && -n "$!" ]]; then
    wait "$!" || :
  elif [[ "$1" == 1 && "$FAIL_AT" == daemon-stuck ]]; then
    return 0
  else
    return 95
  fi
}
`
  );

  // Establish a known-good old install using only the two fake npm operations.
  for (const args of [
    ['install', '--no-fund', '--no-audit', '--include=dev'],
    ['run', 'build'],
  ]) {
    execFileSync(join(bin, 'npm'), args, { cwd: repo, env, timeout: 5_000 });
  }
  writeFileSync(trace, '');
});

afterEach(() => rmSync(fixture.root, { recursive: true, force: true }));

function currentStatus(): UpdateStatus {
  return JSON.parse(readFileSync(fixture.status, 'utf8')) as UpdateStatus;
}

function readTrace(): string[] {
  return readFileSync(fixture.trace, 'utf8').trim().split('\n').filter(Boolean);
}

function application() {
  return spawnSync('/bin/sh', ['dist/app'], { cwd: fixture.repo, env: fixture.env, encoding: 'utf8', timeout: 5_000 });
}

function run({
  failAt = '',
  supervisor = 'systemd',
  releaseTag = tag,
  extra = [],
  nodePath = join(fixture.bin, 'node'),
}: { failAt?: string; supervisor?: string; releaseTag?: string; extra?: string[]; nodePath?: string } = {}) {
  const { runner, repo, bin, env, previousSha, status, log } = fixture;
  const runEnv = { ...env, FAIL_AT: failAt, PREVIOUS_SHA: previousSha };
  // The runner prepends dirname(--node) to PATH. Check that exact resolution.
  const commands = [
    'git',
    'npm',
    'node',
    'systemctl',
    'launchctl',
    'docker',
    'pkill',
    'killall',
    'sudo',
    'tmux',
    'service',
    'shutdown',
    'reboot',
  ];
  const resolved = execFileSync(
    bash,
    [
      '-c',
      `
. "$SHELL_FIXTURES" || exit 95
export PATH="$(dirname "$1"):$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
shift
type -t kill
type -P kill
type -t sleep
for name in "$@"; do command -v "$name"; done
`,
      'preflight',
      nodePath,
      ...commands,
    ],
    { cwd: repo, env: runEnv, encoding: 'utf8', timeout: 5_000 }
  );
  expect(resolved.trim().split('\n')).toEqual([
    'function',
    join(bin, 'kill'),
    'function',
    ...commands.map((name) => join(bin, name)),
  ]);
  expect(nodePath.startsWith(bin + '/')).toBe(true);
  expect(git(repo, 'remote', 'get-url', 'origin')).toBe(fixture.origin);

  const result = spawnSync(
    bash,
    [
      '-c',
      '. "$SHELL_FIXTURES" || exit 95; [[ $(type -t kill) == function ]] || exit 95; runner="$1"; shift; . "$runner" "$@"',
      'self-update-fixture',
      runner,
      '--repo',
      repo,
      '--tag',
      releaseTag,
      '--supervisor',
      supervisor,
      '--status-file',
      status,
      '--update-id',
      updateId,
      '--from-version',
      oldVersion,
      '--node',
      nodePath,
      '--log',
      log,
      '--prev-sha',
      previousSha,
      '--server-pid',
      '9999999',
      ...extra,
    ],
    { cwd: repo, env: runEnv, encoding: 'utf8', timeout: 10_000 }
  );
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  return result.status;
}

function expectApplication(version: string) {
  const result = application();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(version);
}

it('fetches, checks out, installs, builds, then requests restart with a durable handoff', () => {
  expect(run()).toBe(0);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.targetSha);
  expectApplication(newVersion);
  expect(currentStatus()).toMatchObject({
    updateId,
    phase: 'restarting',
    message: 'Restarting Codeman\u2026',
    fromVersion: oldVersion,
    toVersion: newVersion,
    toTag: tag,
    prevSha: fixture.previousSha,
    startedAt: 123,
    stashRef: null,
    supervisor: 'systemd',
  });

  const trace = readTrace();
  for (const [phase, command] of [
    ['installing', 'install'],
    ['building', 'build'],
  ]) {
    const before = trace.indexOf(`status:${phase}`);
    expect(before).toBeGreaterThanOrEqual(0);
    expect(before).toBeLessThan(trace.indexOf(`npm:${command}:${newVersion}`));
  }
  expect(trace.filter((entry) => entry !== 'status:installing' && entry !== 'status:building')).toEqual([
    'status:preparing',
    'status:fetching',
    'git:fetch',
    'status:checkout',
    expect.stringMatching(/^git:checkout:/),
    `npm:install:${newVersion}`,
    `npm:build:${newVersion}`,
    'status:restarting',
    'systemctl:--user restart codeman-web.service',
  ]);
});

it.each([
  ['fetch', /Could not fetch/, false],
  ['checkout', /Could not check out/, false],
  ['install', /Dependency install failed.*rolled back/, true],
  ['build', /Build failed.*rolled back/, true],
])('preserves the working old release after %s fails', (step, message, rolledBack) => {
  expectApplication(oldVersion);
  expect(run({ failAt: step })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({ phase: 'failed', message: expect.stringMatching(message) });
  const trace = readTrace();
  expect(trace.at(-1)).toBe('status:failed');
  expect(trace).not.toContain('status:restarting');
  expect(trace.some((line) => line.startsWith('systemctl:'))).toBe(false);
  expect(trace.includes(`npm:build:${oldVersion}`)).toBe(rolledBack);
});

it.each([false, true])('reports the rollback stash after a failed build (pre-update edits: %s)', (preUpdateEdits) => {
  const preUpdateStash = `codeman-pre-update-${updateId}`;
  const rollbackStash = `codeman-failed-update-${updateId}`;
  if (preUpdateEdits) writeFileSync(join(fixture.repo, 'release'), 'local tracked edit\n');

  expect(run({ failAt: 'build-dirty' })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expectApplication(oldVersion);
  expect(git(fixture.repo, 'status', '--porcelain')).toBe('');
  const stashes = git(fixture.repo, 'stash', 'list', '--format=%s').split('\n');
  expect(stashes).toHaveLength(preUpdateEdits ? 2 : 1);
  expect(stashes[0]).toContain(rollbackStash);
  expect(git(fixture.repo, 'show', 'stash@{0}:package-lock.json')).toBe('rewritten');
  const status = currentStatus();
  expect(status).toMatchObject({
    phase: 'failed',
    message: expect.stringMatching(/Build failed.*rolled back/),
    error: expect.stringContaining(rollbackStash),
    stashRef: preUpdateEdits ? preUpdateStash : null,
  });
  if (preUpdateEdits) {
    expect(stashes[1]).toContain(preUpdateStash);
    expect(status.error).toContain(preUpdateStash);
    expect(git(fixture.repo, 'show', 'stash@{1}:release')).toBe('local tracked edit');
  }
});

it('rebuilds the previous version even when its dependency install fails', () => {
  expect(run({ failAt: 'build-restore-install' })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(readTrace().filter((entry) => entry.startsWith('npm:'))).toEqual([
    `npm:install:${newVersion}`,
    `npm:build:${newVersion}`,
    `npm:install:${oldVersion}`,
    `npm:build:${oldVersion}`,
  ]);
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: 'Build failed - rollback failed',
    error: 'Previous dependency install failed',
  });
  expect(readTrace()).not.toContain('status:restarting');
});

it.each([
  ['restore-checkout', 'Could not check out the previous commit'],
  ['restore-install', 'Previous dependency install and build failed'],
  ['restore-build', 'Previous build failed'],
])('reports an incomplete rollback when %s fails', (step, error) => {
  expect(run({ failAt: step })).toBe(1);
  expect(application().status).toBe(1);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: 'Build failed - rollback failed',
    error,
  });
  expect(readTrace()).not.toContain('status:restarting');
});

it('leaves the verified build staged and reports restart failure', () => {
  expect(run({ failAt: 'restart' })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.targetSha);
  expectApplication(newVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    error: 'systemctl restart',
    message: expect.stringContaining('Build succeeded but restart failed'),
  });
  expect(readTrace().slice(-3)).toEqual([
    'status:restarting',
    'systemctl:--user restart codeman-web.service',
    'status:failed',
  ]);
});

it('does not restart when the handoff marker cannot be written', () => {
  expect(run({ failAt: 'marker' })).toBe(1);
  expectApplication(newVersion);
  expect(currentStatus()).toMatchObject({ phase: 'failed', message: expect.stringMatching(/record.*restart/i) });
  expect(readTrace().some((entry) => entry.startsWith('systemctl:'))).toBe(false);
});

function editCheckout() {
  writeFileSync(join(fixture.repo, 'release'), 'local tracked edit\n');
  writeFileSync(join(fixture.repo, 'local.txt'), 'local untracked edit\n');
}

it.each([true, false])('keeps tracked and untracked work in the reported stash (stash flag %s)', (stashFlag) => {
  editCheckout();
  expect(run({ extra: stashFlag ? ['--stash'] : [] })).toBe(0);
  expect(readTrace()).toContain('message:stashing:Stashing local changes\u2026');
  expectApplication(newVersion);
  expect(currentStatus().stashRef).toBe(`codeman-pre-update-${updateId}`);
  expect(git(fixture.repo, 'stash', 'list')).toContain(`codeman-pre-update-${updateId}`);
  expect(git(fixture.repo, 'show', 'stash@{0}:release')).toBe('local tracked edit');
  expect(git(fixture.repo, 'show', 'stash@{0}^3:local.txt')).toBe('local untracked edit');
});

it.each([false, true])('keeps in-repo Docker data in place (tracked edits: %s)', (trackedEdits) => {
  const data = join(fixture.repo, '.codeman');
  const localFile = join(data, 'local.txt');
  const status = join(data, 'update-status.json');
  mkdirSync(data);
  writeFileSync(localFile, 'local untracked data\n');
  renameSync(fixture.status, status);
  fixture.status = status;
  fixture.env.CODEMAN_DATA_DIR = data;
  if (trackedEdits) writeFileSync(join(fixture.repo, 'release'), 'local tracked edit\n');

  expect(run({ supervisor: 'docker-compose', extra: ['--restart-by-exit', '1'] })).toBe(0);
  expectApplication(newVersion);
  expect(readFileSync(localFile, 'utf8')).toBe('local untracked data\n');
  expect(currentStatus()).toMatchObject({
    phase: 'restarting',
    startedAt: 123,
    stashRef: trackedEdits ? `codeman-pre-update-${updateId}` : null,
  });
  if (trackedEdits) {
    expect(git(fixture.repo, 'show', 'stash@{0}:release')).toBe('local tracked edit');
    expect(git(fixture.repo, 'rev-list', '--parents', '-n1', 'stash@{0}').split(' ')).toHaveLength(3);
  } else {
    expect(readTrace()).not.toContain('git:stash');
    expect(git(fixture.repo, 'stash', 'list')).toBe('');
  }
});

it('stops when stashing fails and leaves local edits in place', () => {
  editCheckout();
  expect(run({ failAt: 'stash', extra: ['--stash'] })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(readFileSync(join(fixture.repo, 'release'), 'utf8')).toBe('local tracked edit\n');
  expect(readFileSync(join(fixture.repo, 'local.txt'), 'utf8')).toBe('local untracked edit\n');
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({ phase: 'failed', error: expect.stringContaining('stash'), stashRef: null });
  expect(readTrace()).not.toContain('git:fetch');
});

it('checks out the tag even when a local branch has the same name', () => {
  git(fixture.repo, 'branch', tag);
  expect(run()).toBe(0);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.targetSha);
  expectApplication(newVersion);
  expect(git(fixture.repo, 'rev-parse', `refs/heads/${tag}`)).toBe(fixture.previousSha);
});

it.each(['--help', 'v1.2.0', 'codeman@1.2.0-rc.1', 'codeman@1.2.0; literal'])(
  'rejects unsupported tag %j before fetching',
  (releaseTag) => {
    expect(run({ releaseTag })).toBe(1);
    expect(readTrace()).toEqual(['status:failed']);
    expect(currentStatus()).toMatchObject({ phase: 'failed', toTag: releaseTag });
    expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
    expectApplication(oldVersion);
  }
);

it('falls back to the fake node on PATH when the server binary disappeared', () => {
  expect(
    run({ supervisor: 'none', releaseTag: `aicodeman@${newVersion}`, nodePath: join(fixture.bin, 'retired-node') })
  ).toBe(0);
  expect(currentStatus()).toMatchObject({
    phase: 'completed-needs-manual-restart',
    manualRestartCommand: expect.stringContaining('codeman web'),
  });
  expectApplication(newVersion);
});

it('uses the launchd fallback when kickstart fails', () => {
  expect(run({ supervisor: 'launchd' })).toBe(0);
  expect(currentStatus().phase).toBe('restarting');
  expect(readTrace().slice(-4)).toEqual([
    'status:restarting',
    'launchctl:kickstart',
    'launchctl:unload',
    'launchctl:load',
  ]);
});

it('writes the Docker build fingerprint and restart marker before signalling, then exits', () => {
  expect(run({ supervisor: 'docker-compose', extra: ['--restart-by-exit', '1'] })).toBe(0);
  expectApplication(newVersion);
  expect(currentStatus().phase).toBe('restarting');
  const lockfile = readFileSync(join(fixture.repo, 'package-lock.json'));
  expect(JSON.parse(readFileSync(join(fixture.home, '.codeman/docker-build-source.json'), 'utf8'))).toEqual({
    headCommit: fixture.targetSha,
    lockfileSha256: createHash('sha256').update(lockfile).digest('hex'),
  });
  const trace = readTrace();
  expect(trace.slice(trace.indexOf('status:restarting'))).toEqual(['status:restarting', 'kill:9999999']);
  expect(readFileSync(fixture.log, 'utf8')).not.toContain('restart issued');
});

it.each([
  ['unknown restart policy', '0', '', false],
  ['signal failure', '1', 'signal', true],
])('asks for a manual Docker restart after %s', (_description, restart, failAt, triedSignal) => {
  expect(run({ supervisor: 'docker-compose', extra: ['--restart-by-exit', restart], failAt })).toBe(0);
  expectApplication(newVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'completed-needs-manual-restart',
    manualRestartCommand: expect.stringContaining('docker restart'),
  });
  expect(readTrace().includes('kill:9999999')).toBe(triedSignal);
  expect(readTrace().some((entry) => entry.startsWith('docker:'))).toBe(false);
});

it('preserves an edit made while fetching if checkout would overwrite it', () => {
  expect(run({ failAt: 'late-edit' })).toBe(1);
  expect(readFileSync(join(fixture.repo, 'release'), 'utf8')).toBe('late edit\n');
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({ phase: 'failed', error: expect.stringMatching(/^git checkout: .*release/s) });
  expect(readTrace().filter((entry) => /^(git:stash|git:checkout:|npm:)/.test(entry))).toEqual([
    `git:checkout:refs/tags/${tag}`,
  ]);
});

it('preserves a pre-existing untracked file when a late edit triggers Compose checkout rollback', () => {
  const localFile = join(fixture.repo, 'new-in-release.txt');
  const previousIgnore = readFileSync(join(fixture.repo, '.gitignore'), 'utf8');
  writeFileSync(localFile, 'user file\n');

  expect(run({ failAt: 'checkout-late-edit', supervisor: 'docker-compose' })).toBe(1);

  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: `Could not check out ${tag} - rolled back to the previous version`,
    error: expect.stringContaining(`codeman-failed-update-${updateId}`),
  });
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(git(fixture.repo, 'show', 'stash@{0}:.gitignore')).toBe(`${previousIgnore}# late edit`);
  expect(readFileSync(localFile, 'utf8')).toBe('user file\n');
});

it.each([false, true])('rolls back a partial checkout after an index write failure (prior stash: %s)', (priorStash) => {
  if (priorStash) editCheckout();
  const oldPackage = JSON.stringify({ version: oldVersion });
  const newPackage = JSON.stringify({ version: newVersion });
  const rollbackStash = `codeman-failed-update-${updateId}`;
  const preUpdateStash = `codeman-pre-update-${updateId}`;

  expect(run({ failAt: 'index-write' })).toBe(1);

  const trace = readTrace();
  expect(trace).toContain(`checkout:index-write:${fixture.previousSha}:${newPackage}`);
  expect(readFileSync(fixture.log, 'utf8')).toMatch(/index\.lock.*File too large|unable to write new index file/i);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(readFileSync(join(fixture.repo, 'package.json'), 'utf8')).toBe(oldPackage);
  expect(existsSync(join(fixture.repo, 'new-in-release.txt'))).toBe(false);
  expect(existsSync(join(fixture.repo, 'index-fixture'))).toBe(false);
  expect(git(fixture.repo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  expect(git(fixture.repo, 'stash', 'list', '--format=%s')).toEqual(
    priorStash ? `On local: ${rollbackStash}\nOn local: ${preUpdateStash}` : `On local: ${rollbackStash}`
  );
  expect(git(fixture.repo, 'show', 'stash@{0}:package.json')).toBe(newPackage);
  expect(trace.filter((entry) => /^(git:stash|git:checkout:|npm:)/.test(entry))).toEqual([
    ...(priorStash ? ['git:stash'] : []),
    `git:checkout:refs/tags/${tag}`,
    'git:stash',
    `git:checkout:${fixture.previousSha}`,
    `npm:install:${oldVersion}`,
    `npm:build:${oldVersion}`,
  ]);
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: `Could not check out ${tag} - rolled back to the previous version`,
    error: expect.stringContaining(
      priorStash ? `${rollbackStash}, above ${preUpdateStash} in the stash stack` : rollbackStash
    ),
    stashRef: priorStash ? preUpdateStash : null,
  });
  expect(trace).not.toContain('status:restarting');
});

it('restores a partial checkout when the disk is still full and rollback stash fails', () => {
  const oldPackage = JSON.stringify({ version: oldVersion });
  const newPackage = JSON.stringify({ version: newVersion });

  expect(run({ failAt: 'index-write-stash' })).toBe(1);

  const trace = readTrace();
  expect(trace).toContain(`checkout:index-write:${fixture.previousSha}:${newPackage}`);
  expect(trace).toContain('stash:rollback:failed');
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(readFileSync(join(fixture.repo, 'package.json'), 'utf8')).toBe(oldPackage);
  expect(existsSync(join(fixture.repo, 'new-in-release.txt'))).toBe(false);
  expect(existsSync(join(fixture.repo, 'index-fixture'))).toBe(false);
  expect(git(fixture.repo, 'status', '--porcelain')).toBe('');
  expect(trace).toContain(`git:restore:restore --source=${fixture.previousSha} --worktree -- .`);
  expect(trace.filter((entry) => entry.startsWith('npm:'))).toEqual([]);
  expect(trace).not.toContain('status:restarting');
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: `Could not check out ${tag} - rollback failed`,
    error: 'Could not stash tracked changes. Restored tracked files to the previous commit',
  });
});

it('preserves a tracked edit made during fetch when partial checkout and rollback stash fail', () => {
  const ignore = join(fixture.repo, '.gitignore');
  const previousIgnore = readFileSync(ignore, 'utf8');
  const newPackage = JSON.stringify({ version: newVersion });

  expect(run({ failAt: 'index-write-stash-late-edit' })).toBe(1);

  const trace = readTrace();
  expect(trace).toContain(`checkout:index-write:${fixture.previousSha}:${newPackage}`);
  expect(trace).toContain('stash:rollback:failed');
  expect(readFileSync(ignore, 'utf8')).toBe(`${previousIgnore}# late edit\n`);
  expect(trace.some((entry) => entry.startsWith('git:restore:'))).toBe(false);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: `Could not check out ${tag} - rollback failed`,
    error: 'Could not stash tracked changes',
  });
});

it('removes release additions so a second Compose update succeeds after partial checkout', () => {
  const supervisor = 'docker-compose';
  const extra = ['--restart-by-exit', '1'];

  expect(run({ failAt: 'index-write', supervisor, extra })).toBe(1);
  expect(currentStatus().message).toBe(`Could not check out ${tag} - rolled back to the previous version`);
  expect(existsSync(join(fixture.repo, 'new-in-release.txt'))).toBe(false);
  expect(existsSync(join(fixture.repo, 'index-fixture'))).toBe(false);

  expect(run({ supervisor, extra })).toBe(0);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.targetSha);
  expectApplication(newVersion);
  expect(currentStatus().phase).toBe('restarting');
});

it.each([false, true])('handles a failed post-checkout hook (fails during rollback: %s)', (alwaysFails) => {
  writeFileSync(
    join(fixture.repo, '.git/hooks/post-checkout'),
    `#!/bin/bash
printf 'hook:post-checkout:%s:%s\\n' "$2" "$(cat package.json)" >> "$TRACE"
[[ "$2" != "${fixture.targetSha}" && "$FAIL_AT" != post-checkout ]]
`,
    { mode: 0o755 }
  );

  expect(run({ failAt: alwaysFails ? 'post-checkout' : '' })).toBe(1);

  const oldPackage = JSON.stringify({ version: oldVersion });
  const newPackage = JSON.stringify({ version: newVersion });
  const trace = readTrace();
  expect(trace).toContain(`hook:post-checkout:${fixture.targetSha}:${newPackage}`);
  expect(trace).toContain(`hook:post-checkout:${fixture.previousSha}:${oldPackage}`);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expect(readFileSync(join(fixture.repo, 'package.json'), 'utf8')).toBe(oldPackage);
  expect(git(fixture.repo, 'status', '--porcelain')).toBe('');
  expect(git(fixture.repo, 'stash', 'list')).toBe('');
  expect(trace.filter((entry) => entry.startsWith('npm:'))).toEqual(
    alwaysFails ? [] : [`npm:install:${oldVersion}`, `npm:build:${oldVersion}`]
  );
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    message: `Could not check out ${tag} - ${alwaysFails ? 'rollback failed' : 'rolled back to the previous version'}`,
    error: alwaysFails ? 'Could not check out the previous commit' : `Could not check out ${tag}`,
    stashRef: null,
  });
  expect(trace).not.toContain('status:restarting');
});

it('preserves an ignored local file that the release would overwrite', () => {
  writeFileSync(join(fixture.repo, '.git/info/exclude'), 'new-in-release.txt\n');
  const localFile = join(fixture.repo, 'new-in-release.txt');
  writeFileSync(localFile, 'local ignored data\n');
  expect(run()).toBe(1);
  expect(readFileSync(localFile, 'utf8')).toBe('local ignored data\n');
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({ phase: 'failed', error: expect.stringContaining('new-in-release.txt') });
});

it('snapshots the current commit before build even if the caller supplied an older SHA', () => {
  expect(run({ failAt: 'build', extra: ['--prev-sha', fixture.targetSha] })).toBe(1);
  expect(git(fixture.repo, 'rev-parse', 'HEAD')).toBe(fixture.previousSha);
  expectApplication(oldVersion);
  expect(currentStatus()).toMatchObject({
    phase: 'failed',
    prevSha: fixture.previousSha,
    message: expect.stringContaining('rolled back'),
  });
});

it('escalates a stuck launchd daemon without changing the restart marker', () => {
  expect(run({ supervisor: 'launchd-daemon', failAt: 'daemon-stuck' })).toBe(0);
  expect(currentStatus()).toMatchObject({ phase: 'restarting', supervisor: 'launchd-daemon' });
  expect(readTrace().slice(-3)).toEqual(['status:restarting', 'kill:9999999', 'kill:-9 9999999']);
  expectApplication(newVersion);
});
