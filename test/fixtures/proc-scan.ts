/**
 * @fileoverview Every live process as Linux /proc reports it, for tests that prove a process TREE died
 * (a converter's forked child, not just the direct child). Linux only: callers skip where `/proc/self/stat`
 * is missing.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** One process as /proc reports it. */
export interface Proc {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  /** The PROCESS GROUP: `detached: true` puts a spawned converter in its own. */
  pgrp: number;
  cmdline: string;
}

/** Every live process, from /proc. A zombie counts as gone: it is dead, only not yet reaped. */
export function scanProc(): Proc[] {
  const out: Proc[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8');
      // Counted from the closing parenthesis, because `comm` can hold spaces.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const proc: Proc = {
        pid: Number(entry),
        comm: readFileSync(join('/proc', entry, 'comm'), 'utf8').trim(),
        state: fields[0] ?? '',
        ppid: Number(fields[1]),
        pgrp: Number(fields[2]),
        cmdline: readFileSync(join('/proc', entry, 'cmdline'), 'utf8')
          .replace(/\0/g, ' ')
          .trim(),
      };
      if (proc.state !== 'Z') out.push(proc);
    } catch {
      /* gone between the listing and the read */
    }
  }
  return out;
}
