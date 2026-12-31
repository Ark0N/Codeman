import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateStatus } from '../src/types/update.js';

const boundary = vi.hoisted(() => ({
  exec: vi.fn<(command: string, args: string[], options: { cwd?: string; timeout: number }) => string>(),
  spawn: vi.fn(),
  modulePath: '',
  daemonPlist: '',
  dockerenv: false,
}));

vi.mock('node:child_process', () => ({ execFileSync: boundary.exec, spawn: boundary.spawn }));
vi.mock('../src/utils/git-availability.js', () => ({ gitSpawnAllowed: () => true }));
vi.mock('node:url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:url')>();
  return {
    ...actual,
    fileURLToPath: (url: string | URL) =>
      String(url).endsWith('/src/web/self-update.ts') && boundary.modulePath
        ? boundary.modulePath
        : actual.fileURLToPath(url),
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) => {
      if (path === '/.dockerenv') return boundary.dockerenv;
      if (typeof path === 'string' && path.startsWith('/Library/LaunchDaemons/')) {
        return actual.existsSync(boundary.daemonPlist);
      }
      return actual.existsSync(path);
    },
  };
});

const version = '900.1.0';
const nextVersion = '900.2.0';
const nextTag = `aicodeman@${nextVersion}`;
const previousSha = 'd'.repeat(40);
const remoteUrl = 'git@github.com:example/sample.git';
const releaseUrl = 'https://api.github.com/repos/example/sample/releases/latest';
const now = 1_800_000_000_000;
const expiredTime = now - 16 * 60_000;
const runnerText = '# inert runner fixture\n';

let root: string;
let repo: string;
let data: string;
let statusPath: string;
let updater: typeof import('../src/web/self-update.js');
let child: EventEmitter & { unref: ReturnType<typeof vi.fn> };
const fetchRelease = vi.fn<typeof fetch>();
const hostPlatform = process.platform;

function usePlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform });
}

function release(tag = nextTag, fields: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ tag_name: tag, ...fields }));
}

function savedStatus(fields: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    updateId: 'fixture-update',
    fromVersion: version,
    toVersion: nextVersion,
    phase: 'building',
    message: 'Building',
    startedAt: now - 100,
    updatedAt: now - 100,
    ...fields,
  };
}

function gitReplies(replies: Record<string, string> = {}, commands: Record<string, string | undefined> = {}) {
  boundary.exec.mockImplementation((command, args, options) => {
    if (command === 'git') expect(options.cwd).toBe(repo);
    const key = [command, ...args].join(' ');
    const output = {
      'git rev-parse --abbrev-ref HEAD': 'local\n',
      'git status --porcelain': '',
      'git remote get-url origin': remoteUrl,
      'git rev-parse HEAD': previousSha,
      ...Object.fromEntries(Object.entries(replies).map(([args, result]) => [`git ${args}`, result])),
      ...commands,
    }[key];
    if (output === undefined) throw new Error(`Unavailable fixture command: ${key}`);
    return output;
  });
}

beforeEach(async () => {
  root = mkdtempSync(join(homedir(), 'operations-'));
  repo = join(root, 'repo with spaces');
  data = join(root, 'data');
  statusPath = join(data, 'update-status.json');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, 'scripts'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(repo, 'scripts/self-update.sh'), runnerText);

  vi.resetModules();
  boundary.modulePath = join(repo, 'src/web/self-update.ts');
  boundary.daemonPlist = join(root, 'daemon.plist');
  boundary.dockerenv = false;
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEMAN_DATA_DIR', data);
  vi.stubEnv('CODEMAN_IN_CONTAINER', undefined);
  vi.stubEnv('CODEMAN_DISABLE_SELF_UPDATE', undefined);
  vi.stubEnv('CODEMAN_RESTART_BY_EXIT', undefined);
  vi.stubEnv('INVOCATION_ID', undefined);
  vi.stubEnv('XDG_RUNTIME_DIR', undefined);
  vi.stubEnv('HOSTNAME', 'fixture-container');
  usePlatform('linux');
  vi.setSystemTime(now);

  // Keep the real createRequire for every package except the module's version.
  vi.doMock('node:module', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:module')>();
    return {
      ...actual,
      createRequire: (url: string | URL) =>
        actual.createRequire(String(url).endsWith('/src/web/self-update.ts') ? boundary.modulePath : url),
    };
  });
  updater = await import('../src/web/self-update.js');
  child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  boundary.spawn.mockReset().mockReturnValue(child);
  fetchRelease.mockReset().mockRejectedValue(new Error('offline fixture'));
  vi.stubGlobal('fetch', fetchRelease);
  gitReplies();
});

afterEach(() => {
  usePlatform(hostPlatform);
  vi.doUnmock('node:module');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('install discovery', () => {
  it('reports the branch, dirtiness, version, and active Linux supervisor', () => {
    vi.stubEnv('INVOCATION_ID', 'fixture-invocation');
    gitReplies(
      { 'status --porcelain': ' M package.json\n' },
      { 'systemctl --user is-active codeman-web.service': 'active\n' }
    );
    expect(updater.getInstallInfo()).toEqual({
      installDir: repo,
      installKind: 'git',
      branch: 'local',
      dirty: true,
      supervisor: 'systemd',
      currentVersion: version,
      selfUpdateEnabled: true,
    });

    vi.stubEnv('INVOCATION_ID', undefined);
    gitReplies({}, { 'systemctl --user is-active codeman-web.service': 'inactive\n' });
    expect(updater.getInstallInfo()).toMatchObject({ dirty: false, supervisor: 'none' });
  });

  it('identifies a Compose checkout and baked source even without a Docker marker', () => {
    vi.stubEnv('CODEMAN_IN_CONTAINER', '1');
    expect(updater.getInstallInfo()).toMatchObject({
      installKind: 'docker-compose',
      supervisor: 'docker-compose',
      branch: undefined,
      dirty: false,
    });
    expect(boundary.exec).not.toHaveBeenCalled();

    rmSync(join(repo, '.git'), { recursive: true });
    expect(updater.getInstallInfo().installKind).toBe('unknown');
    vi.stubEnv('CODEMAN_IN_CONTAINER', undefined);
    boundary.dockerenv = true;
    expect(updater.detectSupervisor()).toBe('docker-compose');
  });

  it('prefers a user LaunchAgent and requires a loaded KeepAlive system daemon', () => {
    usePlatform('darwin');
    const agent = join(root, 'Library/LaunchAgents/com.codeman.web.plist');
    mkdirSync(join(root, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(agent, '');
    writeFileSync(boundary.daemonPlist, '');
    const daemonCommands = {
      'launchctl print system/com.codeman.web': 'loaded',
      [`plutil -extract KeepAlive raw -o - ${join('/Library/LaunchDaemons', 'com.codeman.web.plist')}`]: 'true\n',
    };
    gitReplies({}, daemonCommands);

    expect(updater.detectSupervisor()).toBe('launchd');
    expect(boundary.exec).not.toHaveBeenCalled();
    rmSync(agent);
    expect(updater.detectSupervisor()).toBe('launchd-daemon');
    gitReplies({}, { ...daemonCommands, 'launchctl print system/com.codeman.web': undefined });
    expect(updater.detectSupervisor()).toBe('none');
  });

  it.each([
    ['archive', /re-run the installer/i],
    ['npm', /not a git install/i],
    ['unknown', /no repository mounted/i],
  ])('reports %s as non-updatable without checking a remote', async (kind, hint) => {
    rmSync(join(repo, '.git'), { recursive: true });
    if (kind === 'archive') writeFileSync(join(repo, updater.ARCHIVE_INSTALL_MARKER), '');
    if (kind === 'npm') rmSync(join(repo, 'src'), { recursive: true });
    if (kind === 'unknown') vi.stubEnv('CODEMAN_IN_CONTAINER', '1');
    expect(updater.getInstallInfo().installKind).toBe(kind);
    expect(await updater.checkForUpdate()).toMatchObject({
      source: 'none',
      updateAvailable: false,
      error: expect.stringMatching(hint),
    });
    expect(fetchRelease).not.toHaveBeenCalled();
  });
});

describe('release checks', () => {
  it.each([
    [nextVersion, true],
    [version, false],
    ['900.0.0', false],
  ])('reports a GitHub release of %s with availability %s', async (latestVersion, updateAvailable) => {
    const tag = `aicodeman@${latestVersion}`;
    fetchRelease.mockResolvedValueOnce(
      release(tag, { body: 'Release notes', html_url: 'https://github.com/example/sample/releases/tag/release' })
    );
    expect(await updater.checkForUpdate()).toMatchObject({
      currentVersion: version,
      latestVersion,
      latestTag: tag,
      updateAvailable,
      source: 'github-api',
      notes: 'Release notes',
      htmlUrl: 'https://github.com/example/sample/releases/tag/release',
      checkedAt: now,
    });
    expect(fetchRelease).toHaveBeenCalledWith(releaseUrl, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it.each([
    ['prerelease', () => release('aicodeman@901.0.0-rc1')],
    ['non-OK status', () => new Response(null, { status: 503 })],
    ['malformed JSON', () => new Response('{')],
    ['wrong tag type', () => new Response('{"tag_name":42}')],
    ['missing tag', () => new Response('{}')],
    ['oversized tag', () => release('x'.repeat(4096) + 'aicodeman@901.0.0')],
    ['oversized body', () => release('aicodeman@901.0.0', { body: 'x'.repeat(2 * 1024 * 1024) })],
  ])('falls back to Git tags after a %s response', async (_name, response) => {
    fetchRelease.mockResolvedValueOnce(response());
    gitReplies({ 'ls-remote --tags origin': `1\trefs/tags/aicodeman@901.0.0-rc1\n2\trefs/tags/${nextTag}\n` });
    expect(await updater.checkForUpdate()).toMatchObject({
      latestTag: nextTag,
      updateAvailable: true,
      source: 'git-ls-remote',
    });
  });

  it('enumerates Git tags directly for a non-GitHub remote', async () => {
    gitReplies({
      'remote get-url origin': 'https://example.invalid/local/sample.git',
      'ls-remote --tags origin': `1\trefs/tags/aicodeman@${version}\n2\trefs/tags/aicodeman@950.0.0-rc1\n`,
    });
    expect(await updater.checkForUpdate()).toMatchObject({
      latestVersion: version,
      source: 'git-ls-remote',
      updateAvailable: false,
    });
    expect(fetchRelease).not.toHaveBeenCalled();
  });

  it('reports a network failure when both sources are unavailable', async () => {
    expect(await updater.checkForUpdate()).toMatchObject({
      latestTag: null,
      source: 'none',
      updateAvailable: false,
      error: expect.stringContaining('Could not reach'),
    });
  });

  it('aborts a response whose body stalls and falls back', async () => {
    vi.useFakeTimers();
    const bodyStarted = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    fetchRelease.mockImplementation(async (_url, options) => {
      signal = options?.signal ?? undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            signal?.addEventListener('abort', () => controller.error(signal?.reason), { once: true });
            bodyStarted.resolve();
          },
        })
      );
    });
    gitReplies({ 'ls-remote --tags origin': `1\trefs/tags/${nextTag}` });

    const check = updater.checkForUpdate();
    await bodyStarted.promise;
    await vi.advanceTimersByTimeAsync(12_000);
    expect(signal?.aborted).toBe(true);
    expect(await check).toMatchObject({ latestTag: nextTag, source: 'git-ls-remote' });
  });

  it('checks again after a failure and again after a success', async () => {
    fetchRelease.mockRejectedValueOnce(new Error('offline'));
    fetchRelease.mockResolvedValueOnce(release()).mockResolvedValueOnce(release('aicodeman@900.3.0'));
    expect(await updater.checkForUpdate()).toMatchObject({ source: 'none' });
    expect((await updater.checkForUpdate()).latestTag).toBe(nextTag);
    expect((await updater.checkForUpdate()).latestTag).toBe('aicodeman@900.3.0');
  });
});

const dockerfile = 'FROM scratch\n';
const composeFile = 'services: {}\n';
const gateFiles = {
  'docker/server.Dockerfile': dockerfile,
  'docker/docker-compose.yaml': composeFile,
  'docker/.env.example': 'PRESENT=\nNEW_SETTING=\n# OPTIONAL=\n',
};

function composeCheckout({
  policy = 'unless-stopped',
  tagged = true,
  changed = false,
}: { policy?: string; tagged?: boolean; changed?: boolean } = {}) {
  vi.stubEnv('CODEMAN_IN_CONTAINER', '1');
  const contents = {
    ...gateFiles,
    ...(changed
      ? { 'docker/server.Dockerfile': 'FROM different\n', 'docker/docker-compose.yaml': 'services: {new: {}}\n' }
      : {}),
  };
  const replies = Object.fromEntries(
    Object.entries(contents).map(([path, contents]) => [`show refs/tags/${nextTag}:${path}`, contents])
  );
  if (tagged) replies[`rev-parse --verify --quiet refs/tags/${nextTag}^{commit}`] = previousSha;
  else replies[`fetch --tags --force origin refs/tags/${nextTag}:refs/tags/${nextTag}`] = '';
  gitReplies(replies, { 'docker inspect --format {{.HostConfig.RestartPolicy.Name}} fixture-container': policy });
  const bytesHash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  writeFileSync(
    join(data, 'docker-env-applied.json'),
    JSON.stringify({
      dockerfileSha256: bytesHash(dockerfile),
      composeSha256: bytesHash(composeFile),
    })
  );
  mkdirSync(join(repo, 'docker'));
  writeFileSync(join(repo, 'docker/.env'), changed ? 'PRESENT=\n' : 'PRESENT=\nNEW_SETTING=\n');
  fetchRelease.mockImplementation(async () => release());
}

describe('Compose gate', () => {
  it('fetches a missing tag and reports all changes from the release without checking it out', async () => {
    composeCheckout({ tagged: false, changed: true, policy: 'no' });
    const check = await updater.checkForUpdate();
    expect(check.environment).toEqual({
      checked: true,
      hostCommand: 'docker/Start-Codeman.sh',
      blockers: [
        expect.objectContaining({ kind: 'dockerfile-changed' }),
        expect.objectContaining({ kind: 'compose-changed' }),
        expect.objectContaining({ kind: 'env-keys-missing', details: ['NEW_SETTING'] }),
        expect.objectContaining({ kind: 'no-auto-restart' }),
      ],
    });
    const gitCalls = boundary.exec.mock.calls.filter(([command]) => command === 'git').map(([, args]) => args);
    const fetchIndex = gitCalls.findIndex(([operation]) => operation === 'fetch');
    const firstShow = gitCalls.findIndex(([operation]) => operation === 'show');
    expect(fetchIndex).toBeGreaterThanOrEqual(0);
    expect(firstShow).toBeGreaterThan(fetchIndex);
    expect(gitCalls.map(([operation]) => operation)).not.toContain('checkout');
  });

  it('blocks on-failure because the server exits successfully after SIGTERM', async () => {
    composeCheckout({ policy: 'on-failure' });
    expect((await updater.checkForUpdate()).environment?.blockers).toEqual([
      expect.objectContaining({ kind: 'no-auto-restart', message: expect.stringContaining('on-failure') }),
    ]);
    expect(await updater.startUpdate()).toMatchObject({ ok: false, code: 'env-blocked' });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('recognizes unchanged files including their final newlines', async () => {
    composeCheckout();
    expect((await updater.checkForUpdate()).environment).toMatchObject({ checked: true, blockers: [] });
    expect(boundary.exec.mock.calls.some(([, [operation]]) => operation === 'fetch')).toBe(false);
  });

  it('reports an unknown gate for an unavailable target and tolerates an older install without a baseline', () => {
    expect(updater.evaluateEnvironmentGate(repo, nextTag)).toMatchObject({ checked: false, blockers: [] });
    composeCheckout({ policy: '' });
    rmSync(join(repo, 'docker/.env'));
    writeFileSync(join(data, 'docker-env-applied.json'), '{');
    expect(updater.evaluateEnvironmentGate(repo, nextTag)).toMatchObject({ checked: true, blockers: [] });
  });
});

describe('startUpdate', () => {
  it('refuses a disabled install even with an update available', async () => {
    vi.stubEnv('CODEMAN_DISABLE_SELF_UPDATE', '1');
    fetchRelease.mockResolvedValueOnce(release());
    expect(updater.getInstallInfo().selfUpdateEnabled).toBe(false);
    expect(await updater.startUpdate()).toMatchObject({ ok: false, code: 'disabled' });
    expect(fetchRelease).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('refuses archives and points to the installer', async () => {
    rmSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, updater.ARCHIVE_INSTALL_MARKER), '');
    expect(await updater.startUpdate()).toMatchObject({
      ok: false,
      code: 'not-git',
      message: expect.stringMatching(/re-run the installer/i),
    });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('refuses an in-progress update before making a release request', async () => {
    updater.writeUpdateStatusAtomic(savedStatus());
    expect(await updater.startUpdate()).toMatchObject({ ok: false, code: 'in-flight' });
    expect(fetchRelease).not.toHaveBeenCalled();
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['same version', version, 'up-to-date'],
    ['unrecognized release tag', 'v900.2.0', 'bad-tag'],
    ['network failure', null, 'error'],
  ])('refuses to launch for %s', async (_name, tag, code) => {
    if (tag) fetchRelease.mockResolvedValueOnce(release(tag.startsWith('v') ? tag : `aicodeman@${tag}`));
    expect(await updater.startUpdate()).toMatchObject({ ok: false, code });
    expect(updater.getUpdateStatusForApi().phase).toBe('idle');
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('rechecks the environment on POST and refuses a now-blocked release', async () => {
    composeCheckout();
    expect((await updater.checkForUpdate()).environment?.blockers).toEqual([]);
    const runCommand = boundary.exec.getMockImplementation()!;
    let policiesRead = 0;
    boundary.exec.mockImplementation((command, args, options) => {
      if (command === 'docker' && ++policiesRead === 2) return 'no';
      return runCommand(command, args, options);
    });
    expect(await updater.startUpdate()).toMatchObject({
      ok: false,
      code: 'env-blocked',
      message: expect.stringContaining('docker/Start-Codeman.sh'),
    });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('reports that the runner is missing', async () => {
    rmSync(join(repo, 'scripts/self-update.sh'));
    fetchRelease.mockResolvedValueOnce(release());
    expect(await updater.startUpdate()).toMatchObject({
      ok: false,
      code: 'error',
      message: expect.stringContaining('not found'),
    });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('stages a runnable copy and queues status before handing off a dirty checkout', async () => {
    const runner = join(data, 'self-update-runner.sh');
    vi.stubEnv('XDG_RUNTIME_DIR', join(root, 'runtime'));
    gitReplies(
      { 'status --porcelain': ' M package.json\n' },
      {
        'sh -c command -v systemd-run': '/fixture/systemd-run',
        'systemctl --user is-active codeman-web.service': 'active',
      }
    );
    updater.writeUpdateStatusAtomic(savedStatus({ updatedAt: expiredTime }));
    fetchRelease.mockResolvedValueOnce(release());
    boundary.spawn.mockImplementationOnce(() => {
      expect(updater.readUpdateStatus()?.phase).toBe('queued');
      return child;
    });

    const result = await updater.startUpdate();
    expect(result).toMatchObject({ ok: true, toTag: nextTag, toVersion: nextVersion });
    if (!result.ok) throw new Error(result.message);
    expect(updater.getUpdateStatusForApi()).toMatchObject({
      updateId: result.updateId,
      phase: 'queued',
      fromVersion: version,
      toTag: nextTag,
      prevSha: previousSha,
      stashRef: null,
      supervisor: 'systemd',
      startedAt: now,
    });
    expect(readFileSync(runner, 'utf8')).toBe(runnerText);
    expect(statSync(runner).mode & 0o777).toBe(0o755);
    expect(boundary.spawn).toHaveBeenCalledWith(
      'systemd-run',
      [
        '--user',
        '--scope',
        '--collect',
        '--quiet',
        'bash',
        runner,
        '--repo',
        repo,
        '--tag',
        nextTag,
        '--supervisor',
        'systemd',
        '--status-file',
        statusPath,
        '--update-id',
        result.updateId,
        '--from-version',
        version,
        '--node',
        process.execPath,
        '--log',
        expect.stringContaining(result.updateId),
        '--server-pid',
        String(process.pid),
        '--prev-sha',
        previousSha,
        '--stash',
      ],
      expect.objectContaining({ detached: true, stdio: 'ignore' })
    );
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it.each([
    ['', undefined, '0'],
    ['always', undefined, '1'],
    ['', '1', '1'],
  ])('passes the Compose signal decision for policy %j and declaration %j', async (policy, declaration, decision) => {
    composeCheckout({ policy });
    vi.stubEnv('CODEMAN_RESTART_BY_EXIT', declaration);
    expect(await updater.startUpdate()).toMatchObject({ ok: true });
    const [command, args] = boundary.spawn.mock.calls[0] as [string, string[]];
    expect(command).toBe('bash');
    expect(args).toContain('--restart-by-exit');
    expect(args[args.indexOf('--restart-by-exit') + 1]).toBe(decision);
  });

  it('publishes spawn failure through the polling status', async () => {
    gitReplies({}, { 'sh -c command -v setsid': '/fixture/setsid' });
    fetchRelease.mockResolvedValueOnce(release());
    const result = await updater.startUpdate();
    expect(result).toMatchObject({ ok: true });
    child.emit('error', new Error('fixture spawn failed'));
    expect(updater.getUpdateStatusForApi()).toMatchObject({
      phase: 'failed',
      error: 'spawn setsid failed',
    });
  });

  it('survives an unwritable spawn failure status and expires the queued update', async () => {
    fetchRelease.mockResolvedValueOnce(release());
    expect(await updater.startUpdate()).toMatchObject({ ok: true });
    mkdirSync(`${statusPath}.tmp-${process.pid}`);
    expect(() => child.emit('error', new Error('fixture error'))).not.toThrow();
    vi.setSystemTime(now + 16 * 60_000);
    expect(updater.getUpdateStatusForApi().phase).toBe('failed');
  });

  it('does not let an old child error fail a different update', async () => {
    fetchRelease.mockResolvedValueOnce(release());
    expect(await updater.startUpdate()).toMatchObject({ ok: true });
    const later = savedStatus({ updateId: 'later-update' });
    updater.writeUpdateStatusAtomic(later);
    child.emit('error', new Error('late fixture error'));
    expect(updater.getUpdateStatusForApi()).toEqual(later);
  });

  it('refuses to launch if it cannot record the queued status', async () => {
    mkdirSync(statusPath);
    fetchRelease.mockResolvedValueOnce(release());
    expect(await updater.startUpdate()).toMatchObject({ ok: false, code: 'error' });
    expect(boundary.spawn).not.toHaveBeenCalled();
  });

  it('lets only one request launch while both are awaiting the release', async () => {
    const pending = Promise.withResolvers<void>();
    fetchRelease.mockImplementation(async () => {
      await pending.promise;
      return release();
    });
    const requests = [updater.startUpdate(), updater.startUpdate()];
    expect(fetchRelease).toHaveBeenCalledTimes(2);
    pending.resolve();
    const results = await Promise.all(requests);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: true }),
        expect.objectContaining({ ok: false, code: 'in-flight' }),
      ])
    );
    expect(boundary.spawn).toHaveBeenCalledOnce();
  });
});

describe('status on disk', () => {
  it('reports idle for a missing, torn, or malformed status file', () => {
    const idle = { updateId: '', phase: 'idle', fromVersion: version, updatedAt: 0 };
    expect(updater.getUpdateStatusForApi()).toMatchObject(idle);
    for (const damaged of ['{"phase":', '[]', '{"phase":"queued","startedAt":"invalid"}']) {
      writeFileSync(statusPath, damaged);
      expect(updater.getUpdateStatusForApi()).toMatchObject(idle);
    }
  });

  it('expires a legacy queued record that has no heartbeat timestamp', () => {
    const { updatedAt: _updatedAt, ...legacy } = savedStatus({ phase: 'queued', startedAt: expiredTime });
    writeFileSync(statusPath, JSON.stringify(legacy));
    expect(updater.getUpdateStatusForApi()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('queued'),
    });
  });

  it('expires a stalled heartbeat on read and persists the failure', () => {
    updater.writeUpdateStatusAtomic(savedStatus({ updatedAt: expiredTime }));
    expect(updater.getUpdateStatusForApi()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('building'),
      updatedAt: now,
    });
    expect(updater.readUpdateStatus()?.phase).toBe('failed');
  });

  it('reports a stalled status even when it cannot write the status file', () => {
    const stalled = savedStatus({ updatedAt: expiredTime });
    updater.writeUpdateStatusAtomic(stalled);
    mkdirSync(`${statusPath}.tmp-${process.pid}`);
    expect(updater.getUpdateStatusForApi().phase).toBe('failed');
    expect(updater.readUpdateStatus()).toEqual(stalled);
  });

  it.each([
    ['new version booted', savedStatus({ phase: 'restarting', toVersion: version }), 'completed', undefined],
    ['old version booted', savedStatus({ phase: 'restarting' }), 'failed', /expected 900.2.0/],
    [
      'runner killed earlier',
      savedStatus({ phase: 'building', startedAt: expiredTime, updatedAt: expiredTime }),
      'failed',
      /abandoned during "building"/,
    ],
  ])('reconciles %s in the status file', (_name, previous, phase, error) => {
    updater.writeUpdateStatusAtomic(previous);
    updater.reconcileUpdateOnBoot(now);
    expect(updater.readUpdateStatus()).toEqual({
      ...previous,
      phase,
      message: expect.any(String),
      updatedAt: now,
      ...(error && { error: expect.stringMatching(error) }),
    });
  });

  it('leaves the runner reported failure intact on the next boot', () => {
    const failed = savedStatus({ phase: 'failed', error: 'fixture build failure' });
    updater.writeUpdateStatusAtomic(failed);
    updater.reconcileUpdateOnBoot(now);
    expect(updater.readUpdateStatus()).toEqual(failed);
  });

  it('continues boot when a restart marker cannot be reconciled on disk', () => {
    const restarting = savedStatus({ phase: 'restarting' });
    updater.writeUpdateStatusAtomic(restarting);
    mkdirSync(`${statusPath}.tmp-${process.pid}`);
    expect(() => updater.reconcileUpdateOnBoot(now)).not.toThrow();
    expect(updater.readUpdateStatus()).toEqual(restarting);
  });
});
