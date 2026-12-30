/**
 * @fileoverview Read the Codeman service environment and use it to resolve CLIs for `codeman doctor`.
 *
 * Doctor usually runs in an interactive shell, whose PATH says nothing about the service's.
 * The environment is read from, in order of what can be trusted:
 *
 * - Linux: the running service process (`/proc/<pid>/environ`), because the unit file alone is
 *   not the answer: drop-ins, an `EnvironmentFile=` and systemd's own quoting all change it.
 * - macOS: the LaunchAgent file, over launchd's fixed default PATH.
 *
 * Anything else is `null`, "unknown", and doctor then claims no problem.
 *
 * @module utils/service-cli-host
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { EXEC_TIMEOUT_MS } from '../config/exec-timeout.js';
import { SYSTEMD_UNIT } from '../config/service-names.js';
import { unitPathFor } from '../service-installer.js';
import {
  createProductionCliResolverHost,
  type CliResolverCommandRunner,
  type CliResolverHost,
  type ProductionCliResolverHostOptions,
} from './cli-executable-resolver.js';
import { resolveLocalShell } from './shell-resolver.js';

const LAUNCHD_DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
/** What launchd gives every job besides PATH, and what is the same in doctor's own shell. */
const LAUNCHD_INHERITED = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR'];

/** The IO behind `readServiceEnv()`. Each reader throws when it cannot answer. */
export interface ServiceEnvIo {
  platform: NodeJS.Platform;
  /** The systemd service's main pid as printed, `0` when it is not running. */
  mainPid(): string;
  readFile(path: string): string;
  exeOf(pid: number): string;
  ownEnv: NodeJS.ProcessEnv;
}

const REAL_IO: ServiceEnvIo = {
  platform: process.platform,
  mainPid: () =>
    execFileSync('systemctl', ['--user', 'show', SYSTEMD_UNIT, '--property=MainPID', '--value'], {
      encoding: 'utf-8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      killSignal: 'SIGKILL',
    }),
  readFile: (path) => readFileSync(path, 'utf-8'),
  exeOf: (pid) => readlinkSync(`/proc/${pid}/exe`),
  ownEnv: process.env,
};

/** Read string entries from the EnvironmentVariables dictionary in an XML LaunchAgent. */
function readLaunchdEnvironment(text: string): Record<string, string> | null {
  // A binary plist can contain XML-looking strings as data.
  if (text.startsWith('bplist')) return null;
  const xml = text.replace(/<!--[\s\S]*?(-->|$)/g, (_comment, close: string) => (close ? '' : '<!--'));
  if (xml.includes('<!--') || !/<plist(?:\s[^<>]*)?>\s*<dict\s*\/?>/.test(xml)) return null;

  const key = /<key>\s*EnvironmentVariables\s*<\/key>/.exec(xml);
  if (!key) return {};
  const dict = /^\s*<dict\s*(?:\/>|>([\s\S]*?)<\/dict\s*>)/.exec(xml.slice(key.index + key[0].length));
  if (!dict) return null;

  const body = dict[1]?.trim() ?? '';
  const entry = /\s*<key>([^<]+)<\/key>\s*<string(?:\s*\/>|>([^<]*)<\/string>)/y;
  const env = new Map<string, string>();
  while (entry.lastIndex < body.length) {
    const match = entry.exec(body);
    if (!match) return null;
    const [, name, value = ''] = match;
    if (!/^[a-z_][a-z0-9_]*$/i.test(name) || /&(?!(?:lt|gt|quot|apos|amp);)/.test(value)) return null;
    env.set(
      name,
      value
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
    );
  }
  return Object.fromEntries(env);
}

/** The environment the Codeman service runs with, or null when it cannot be known. */
export function readServiceEnv(io?: ServiceEnvIo): Record<string, string> | null {
  if (!io && process.env.VITEST) return null; // a suite must not depend on this machine's service
  const { platform, mainPid, readFile, exeOf, ownEnv } = io ?? REAL_IO;
  try {
    if (platform === 'darwin') {
      const configuredEnv = readLaunchdEnvironment(readFile(unitPathFor('launchd')));
      if (configuredEnv === null) return null;
      const env: Record<string, string> = { PATH: LAUNCHD_DEFAULT_PATH };
      for (const key of LAUNCHD_INHERITED) {
        const value = ownEnv[key];
        if (value) env[key] = value;
      }
      return { ...env, ...configuredEnv };
    }
    if (platform !== 'linux') return null;

    const pid = Number(mainPid().trim());
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    // A hand-written unit may start node through a wrapper, whose PATH is not the server's.
    if (!/^node(?:js)?(?: \(deleted\))?$/.test(basename(exeOf(pid)))) return null;
    const env = Object.fromEntries(
      readFile(`/proc/${pid}/environ`)
        .split('\0')
        .filter((entry) => entry.indexOf('=') > 0)
        .map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)])
    );
    return env.PATH ? env : null;
  } catch {
    return null;
  }
}

/**
 * The lookup the service's own CLI resolver does, for a service running with `env`.
 *
 * Unlike the server's host, `findInLoginShell` THROWS when the shell failed or timed out:
 * that is "unknown" to doctor, not "not found". It then keeps throwing without another
 * attempt, so a hanging shell profile costs doctor one timeout and not one per CLI.
 */
export function createServiceCliHost(
  env: Record<string, string>,
  io: Pick<ProductionCliResolverHostOptions, 'runCommand' | 'isExecutableFile'> = {}
): CliResolverHost {
  const runCommand: CliResolverCommandRunner =
    io.runCommand ?? ((file, args, options) => execFileSync(file, args, options));
  let shellFailed = false;
  const host = createProductionCliResolverHost({
    processPath: env.PATH,
    shellPath: resolveLocalShell(env.SHELL ?? ''),
    isExecutableFile: io.isExecutableFile,
    runCommand: (file, args, options) => {
      // `detached` gives the interactive shell no terminal, as under the service. With one it
      // would take over the foreground of the terminal doctor was started from.
      const asService = { ...options, env, cwd: env.HOME || homedir(), detached: true };
      try {
        return runCommand(file, args, asService);
      } catch (err) {
        shellFailed = true;
        throw err;
      }
    },
  });
  return {
    ...host,
    findInLoginShell: (binary) => {
      const found = shellFailed ? null : host.findInLoginShell(binary);
      if (shellFailed) throw new Error('the login shell did not answer');
      return found;
    },
  };
}
