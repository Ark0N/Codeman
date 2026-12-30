/**
 * @fileoverview scripts/postinstall.js starts a server after an npm install, but not when a
 * Codeman service is installed: that server would hold the data directory lock and keep the
 * service from starting. Runs the real script in a copy laid out like the npm package (no
 * src/), with a stub dist/index.js that only records that it was started.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const mac = process.platform === 'darwin';
const serviceFile = (home: string, instance = '') =>
  mac
    ? join(home, 'Library/LaunchAgents', `com.codeman${instance && `.${instance}`}.web.plist`)
    : join(home, '.config/systemd/user', `codeman-web${instance && `-${instance}`}.service`);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

describe('postinstall auto-start', () => {
  let root: string;
  let home: string;
  let marker: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codeman-postinstall-'));
    home = join(root, 'home');
    marker = join(root, 'started');
    mkdirSync(home);
    for (const dir of ['scripts', 'dist']) mkdirSync(join(root, 'pkg', dir), { recursive: true });
    writeFileSync(join(root, 'pkg/package.json'), '{"type":"module"}');
    copyFileSync(resolve('scripts/postinstall.js'), join(root, 'pkg/scripts/postinstall.js'));
    // The stub answers on the port, which is what the script waits for, then goes away.
    writeFileSync(
      join(root, 'pkg/dist/index.js'),
      `import { createServer } from 'node:net';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, process.argv[2]);
createServer((s) => s.end()).listen(Number(process.env.PORT), '127.0.0.1');
setTimeout(() => process.exit(), 3000);`
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function run(env: Record<string, string> = {}): Promise<string> {
    const result = spawnSync(process.execPath, [join(root, 'pkg/scripts/postinstall.js')], {
      cwd: join(root, 'pkg'),
      encoding: 'utf8',
      timeout: 25_000,
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: home,
        NO_COLOR: '1',
        PORT: String(await freePort()),
        ...env,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  function installService(instance = ''): void {
    const file = serviceFile(home, instance);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }

  it('starts the server when no service is installed', async () => {
    expect(await run()).toContain('Codeman is running');
    expect(readFileSync(marker, 'utf8')).toBe('web');
  });

  it('leaves the start to an installed service and names the restart command', async () => {
    installService();
    const out = await run();
    expect(out).toContain('Codeman runs as a service');
    expect(out).toContain(mac ? 'launchctl kickstart -k gui/' : 'systemctl --user restart codeman-web.service');
    expect(existsSync(marker)).toBe(false);
  });

  it('looks for the service of its own instance', async () => {
    installService('beta');
    expect(await run({ CODEMAN_INSTANCE: 'beta' })).toContain('Codeman runs as a service');
    expect(existsSync(marker)).toBe(false);
    expect(await run()).toContain('Codeman is running');
  });
});
