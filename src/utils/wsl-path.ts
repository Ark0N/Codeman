/**
 * @fileoverview Normalize Windows drive, UNC WSL, and file:// paths on WSL hosts.
 *
 * Only active when Codeman itself runs on WSL (`/microsoft/i.test(os.release())`)
 * and the target session is local (not remote SSH, not Docker).
 */
import { release } from 'node:os';

const IS_WSL_HOST = /microsoft/i.test(release());
const WINDOWS_DRIVE_RE = /^([a-z]):[\\/](.*)$/i;
const WSL_UNC_RE = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.+)$/i;

export interface NormalizeWslPathOptions {
  remote?: unknown;
  docker?: unknown;
  forceWsl?: boolean;
}

export function isWslHost(): boolean {
  return IS_WSL_HOST;
}

export function normalizeWslLocalPath(rawPath: string, options: NormalizeWslPathOptions = {}): string {
  if (typeof rawPath !== 'string' || !rawPath) return rawPath;
  const wsl = options.forceWsl ?? IS_WSL_HOST;
  if (!wsl || options.remote || options.docker) return rawPath;

  let value = rawPath.trim();
  if (/^file:\/\/(?:localhost)?(?=\/|[a-z]:[\\/])/i.test(value)) {
    value = value.replace(/^file:\/\/(?:localhost)?/i, '');
    try {
      value = decodeURIComponent(value);
    } catch {
      // Preserve literal percent signs
    }
    value = value.replace(/^\/([a-z]:[\\/])/i, '$1');
  }

  const unc = WSL_UNC_RE.exec(value);
  if (unc) {
    return unc[1].replace(/\\/g, '/');
  }

  const drive = WINDOWS_DRIVE_RE.exec(value);
  if (drive) {
    const rest = drive[2].replace(/\\/g, '/').replace(/^\/+/, '');
    return rest ? `/mnt/${drive[1].toLowerCase()}/${rest}` : `/mnt/${drive[1].toLowerCase()}`;
  }

  if (!value.startsWith('/') && !value.startsWith('\\\\') && value.includes('\\')) {
    return value.replace(/\\/g, '/');
  }

  return value;
}
