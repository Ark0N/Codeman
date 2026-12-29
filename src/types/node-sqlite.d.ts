// Minimal ambient declaration for node:sqlite (DatabaseSync/StatementSync).
// Unflagged on Node 22.13+/24+; always accessed via dynamic `await import('node:sqlite')`
// wrapped in try/catch so callers degrade cleanly when unavailable. The pinned
// @types/node in this repo (^20.x) ships no coverage for this module (used by
// src/server-lock.ts).
declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array | ArrayBufferView;
  export type SQLOutputValue = null | number | bigint | string | Uint8Array;

  export interface DatabaseSyncOptions {
    open?: boolean;
    readOnly?: boolean;
    enableForeignKeyConstraints?: boolean;
    enableDoubleQuotedStringLiterals?: boolean;
    allowExtension?: boolean;
    timeout?: number;
    [key: string]: unknown;
  }

  export interface StatementResultingChanges {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  }

  export class StatementSync {
    all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
    get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
    run(...params: SQLInputValue[]): StatementResultingChanges;
    readonly sourceSQL: string;
    readonly expandedSQL: string;
  }

  export class DatabaseSync {
    constructor(location: string, options?: DatabaseSyncOptions);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
    open(): void;
    readonly isOpen: boolean;
  }
}
