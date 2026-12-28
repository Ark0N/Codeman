/**
 * @fileoverview CLI management (docs/cli-enable-disable-plan.md) — "PR C" from the
 * original #343 review, done in phases with the trust-model scope decided up front
 * (see that doc's "Decisions" section) rather than folded into a large diff.
 *
 * Phase 2: `GET /api/clis` — read-only list, ungated (reading is cheap, not the risky part).
 * Phase 3: `PUT /api/clis/:id` — enable/disable an EXISTING entry, stock or custom; 404 for an
 *   id that does not exist, so this endpoint can never become a backdoor for creating an entry
 *   (that's Phase 5's job).
 * Phase 4: `POST /api/clis/:id/install` — runs a STOCK entry's already-vetted install command
 *   (never a custom entry's — Decision 3). Never auto-enables; Phase 3's endpoint is still
 *   the only thing that flips `enabled`.
 * Phase 5: `POST /api/clis` (create) / `PUT /api/clis/custom/:id` (update) / `DELETE
 *   /api/clis/:id` (custom only) — a deliberately separate write surface from Phase 3's, so
 *   "stock entries can only have `enabled` toggled, custom entries can be fully edited"
 *   stays structurally true rather than depending on every caller remembering the rule.
 *
 * Every registry mutation runs through `mutateRegistryFile()` (registry-writer.ts): one at a
 * time, the existence/duplicate checks inside the same serialized step as the write, and a
 * `clis.json` that is corrupt or has unsafe permissions refused with 409 rather than
 * overwritten.
 *
 * Every write endpoint answers the SAME way when `cliManagementEnabled` is off: 403
 * FORBIDDEN with a message naming the setting, via `requireCliManagementGate()`.
 *
 * Mirrors `custom-model-routes.ts`'s shape for the closest existing precedent: same
 * admin-gating pattern, same `readXEnabled()` helper shape reading `settings.json`
 * directly rather than threading the setting through every caller, same tmp+rename+0600
 * write path (`registry-writer.ts` mirrors `custom-model-hosts.ts`).
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiErrorCode, createErrorResponse, type ApiResponse } from '../../types.js';
import { getAuthUser, isAdmin, parseBody, readJsonConfig, SETTINGS_PATH } from '../route-helpers.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { deepMerge, listClis, resolveInstallCommandForPlatform } from '../../config/cli-registry/registry.js';
import { mutateRegistryFile, RegistryWriteRefusedError } from '../../config/cli-registry/registry-writer.js';
import { CliEntrySchema } from '../../config/cli-registry/schema.js';
import { STOCK_CLIS } from '../../config/cli-registry/stock.js';
import type { ArgSpec, CliEntry } from '../../config/cli-registry/types.js';
import { CliCustomEntrySchema, CliEnableSchema } from '../schemas.js';
import { appendAdminAudit } from '../admin-audit.js';
import { isCliEntryInstalled, probeStockCliAvailability } from '../../utils/cli-installed-probes.js';
import {
  CLI_INSTALL_TIMEOUT_MS,
  forgetResolvedCli,
  runInstallCommand,
  tryBeginCliInstall,
  type CliInstallResult,
} from '../../cli-install-runner.js';

// The install runner lives in src/cli-install-runner.ts, shared with the local model install
// job. These two stay importable from here, where the route's tests take them from.
export { installEnv, npmGlobalPrefixWritable } from '../../cli-install-runner.js';

/**
 * `cliManagementEnabled` defaults OFF, same reasoning as
 * `readCustomModelEndpointsEnabled` in custom-model-routes.ts: this gate gets
 * checked by every WRITE endpoint (Phases 3-5), so it needs its own reader
 * rather than threading the setting value through every route handler.
 */
export async function readCliManagementEnabled(): Promise<boolean> {
  const settings = await readJsonConfig<Record<string, unknown>>(SETTINGS_PATH, 'settings.json', {});
  return settings.cliManagementEnabled === true;
}

export interface CliListItem {
  id: string;
  label: string;
  shortBadge: string;
  order: number;
  kind: CliEntry['kind'];
  enabled: boolean;
  stock: boolean;
  installed: boolean;
  /**
   * The command `POST /api/clis/:id/install` would run, for a STOCK entry only, so the
   * Settings UI can name it in the confirm dialog before anything executes. The same
   * display text `missingCliMessage()` already prints in "CLI not found. Install with: …";
   * absent for a custom entry, whose install command is never executed (Decision 3).
   */
  installCommand?: string;
}

const STOCK_IDS = new Set(STOCK_CLIS.map((e) => e.id as string));

/**
 * A `kind: 'shell'` entry can never be disabled — enforced here, not just in the UI (a
 * frontend-only guard is bypassable with curl). Keyed on KIND, never on an id, per the
 * registry's no-id-branching rule. Revised from Decision 4's original "shell/claude" scope
 * (2026-09-23): `claude` is now a normal toggleable entry like any other CLI. Internal
 * session creation (tmux-manager.ts, session.ts, Ralph, plan-orchestrator) resolves a CLI
 * via `getCli()`, which does NOT check `enabled` at all, so disabling `claude` only affects
 * the Run menu and the HTTP-facing `sessionModeSchema()` (new session requests via the
 * normal API) — identical in kind to disabling any other CLI, never a break to an internal
 * fallback path. The shell keeps the harder guarantee because it is the one non-agent mode
 * several code paths assume always exists as a raw-terminal fallback.
 */
function isUndisableable(entry: CliEntry): boolean {
  return entry.kind === 'shell';
}

/** A write `mutateRegistryFile()` refused (corrupt or unsafe `clis.json`) becomes a 409 naming the fix. */
function refusedWriteResponse(err: unknown): ApiResponse<never> {
  if (err instanceof RegistryWriteRefusedError) {
    return createErrorResponse(ApiErrorCode.CONFLICT, err.message);
  }
  throw err;
}

/**
 * Every write endpoint (Phases 3-5) answers the SAME way when the feature is off or the
 * caller is a non-admin in multi-user mode: 403 FORBIDDEN. Decided once here rather than
 * per-route, per docs/cli-enable-disable-plan.md Phase 1's own checklist item ("decide
 * exact behavior... before Phase 3 starts, so all three write endpoints answer the same way").
 */
async function requireCliManagementGate(req: FastifyRequest): Promise<ApiResponse<never> | null> {
  if (isMultiUserMode() && !isAdmin(req)) {
    return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Admin only in multi-user mode');
  }
  if (!(await readCliManagementEnabled())) {
    return createErrorResponse(ApiErrorCode.FORBIDDEN, 'CLI management is disabled. Enable it in Settings first.');
  }
  return null;
}

/**
 * Assembles a full, schema-valid `CliEntry` from Phase 5's deliberately minimal request
 * shape (id/label/shortBadge/binaries/a simple launch variant — nothing else exposed in
 * v1), filling every other required field with conservative, safe defaults: no hooks, no
 * mux-optional fallback, no privileged params, no install command (Decision 3: a custom
 * entry's install text stays display-only, and there IS none here to display), no custom
 * model injection. `CliEntrySchema` re-validates the WHOLE thing below — this function
 * only shapes the object, it is not itself the safety layer.
 */
function buildCustomCliEntry(
  input: { id: string; label: string; shortBadge: string; binaries: string[]; argv: string[]; enabled: boolean },
  order: number
): unknown {
  return {
    id: input.id,
    label: input.label,
    shortBadge: input.shortBadge,
    accent: '#6b7280',
    enabled: input.enabled,
    stock: false,
    order,
    kind: 'agent',
    discovery: {
      binaries: input.binaries,
      searchDirs: [],
      install: { command: {} },
    },
    launch: {
      params: {},
      variants: formLaunchVariants(input.argv),
    },
    env: {
      exports: [],
      unset: [],
      tmuxSetenvKeys: [],
      dockerExecEnvNames: [],
      allowedPrefixes: [],
      allowedKeys: [],
    },
    capabilities: {
      external: true,
      requiresMux: true,
      hooks: 'none',
      transcript: 'none',
      altScreen: 'strip-mux-only',
      echo: { policy: 'buffer', anchor: { kind: 'none' } },
      wheelForward: { mode: 'never' },
      keyboardAccessory: 'agent',
      privilegedCommandGate: false,
      startMode: 'interactive',
      stripInkBloat: false,
      ralph: false,
      respawn: false,
      effort: false,
      agentSkillInjection: false,
      statusLineTelemetry: false,
      model: { source: 'none' },
      privilegedParams: [],
      privilegedEnvKeys: [],
      gates: {},
      customModelInjection: { kind: 'unsupported' },
    },
    overlays: {},
  };
}

/** The one launch variant the Settings form's argv describes: bare literal tokens, nothing else. */
const formLaunchVariants = (argv: string[]) => [{ id: 'default', args: argv.map((lit) => ({ lit })) }];

/** The words one stored arg adds to the argv, or null when it is more than plain words. */
function plainArgWords(arg: ArgSpec): string[] | null {
  if ('valueFrom' in arg || 'quote' in arg || arg.when !== undefined) return null;
  if ('lit' in arg) return [arg.lit];
  return 'value' in arg ? [arg.flag, arg.value] : [arg.flag];
}

/**
 * Whether a stored launch is one the form's argv describes in full: no launch params and one
 * unconditional variant of plain words the form could have sent. Anything more was written by hand
 * in clis.json (a copy of stock pi feeds `--model` from its `model` param), and the form's argv
 * would drop it while the capabilities that rely on it stayed.
 */
function launchIsFormShaped({ params, variants }: CliEntry['launch']): boolean {
  if (Object.keys(params).length > 0 || variants.length !== 1 || variants[0].when !== undefined) return false;
  const words = variants[0].args.map(plainArgWords);
  return words.length === 0 || CliCustomEntrySchema.shape.argv.safeParse(words.flat()).success;
}

function nextOrder(): number {
  const orders = listClis().map((e) => e.order);
  return (orders.length ? Math.max(...orders) : 0) + 10;
}

export function registerCliRegistryRoutes(app: FastifyInstance): void {
  // ---- Phase 2: read ----------------------------------------------------
  // GET /api/clis — every registry entry, disabled ones included (this is an
  // admin/settings surface; every SPAWN-time caller elsewhere uses
  // enabledClis() instead). Deliberately excludes launch/env/capabilities/
  // overlays/discovery — the same rule every other catalogue-export surface in
  // this codebase follows, with one deliberate exception: the page catalog
  // (`window.__codemanCliCatalog`, server.ts) carries `capabilities.external`,
  // which Session Options reads to keep Claude's Respawn and Ralph tabs.
  //
  // NOT gated on cliManagementEnabled: reading the list is cheap and is not
  // the risky part. The Settings UI section simply never fetches this while
  // the flag is off (Phase 6).
  app.get('/api/clis', async (req: FastifyRequest): Promise<{ success: true; data: CliListItem[] }> => {
    if (isMultiUserMode() && !isAdmin(req)) {
      return { success: true, data: [] };
    }
    const stockAvailability = await probeStockCliAvailability();
    const data = listClis().map((entry) => ({
      id: entry.id as string,
      label: entry.label,
      shortBadge: entry.shortBadge,
      order: entry.order,
      kind: entry.kind,
      enabled: entry.enabled,
      stock: entry.stock,
      installed: isCliEntryInstalled(entry, stockAvailability),
      ...(entry.stock ? { installCommand: resolveInstallCommandForPlatform(entry) } : {}),
    }));
    return { success: true, data };
  });

  // ---- Phase 3: enable/disable (stock OR custom) -------------------------
  // PUT /api/clis/:id — body { enabled }. Toggles an EXISTING entry's
  // `enabled` flag, stock or custom alike; a not-yet-existing id is 404,
  // never a backdoor into CREATING one (Phase 5 owns creation via its own
  // endpoint, POST /api/clis). This is deliberately the one simple toggle
  // both kinds of entry share — full custom-entry editing is a SEPARATE path
  // (PUT /api/clis/custom/:id) precisely so a caller can flip `enabled`
  // without first knowing the rest of a custom entry's shape (its binaries,
  // its argv), which the Settings UI list row never carries.
  app.put('/api/clis/:id', async (req, reply): Promise<ApiResponse<{ id: string; enabled: boolean }>> => {
    const denied = await requireCliManagementGate(req);
    if (denied) {
      reply.code(403);
      return denied;
    }
    const { id } = req.params as { id: string };
    const body = parseBody(CliEnableSchema, req.body);

    try {
      return await mutateRegistryFile<ApiResponse<{ id: string; enabled: boolean }>>((file) => {
        const entry = listClis().find((e) => (e.id as string) === id);
        if (!entry) {
          return { result: createErrorResponse(ApiErrorCode.NOT_FOUND, `"${id}" does not exist`) };
        }
        if (isUndisableable(entry) && !body.enabled) {
          return { result: createErrorResponse(ApiErrorCode.INVALID_INPUT, `"${id}" cannot be disabled`) };
        }
        const existingOverride = (file.clis[id] as Record<string, unknown> | undefined) ?? {};
        file.clis = { ...file.clis, [id]: { ...existingOverride, enabled: body.enabled } };
        return { file, result: { success: true as const, data: { id, enabled: body.enabled } } };
      });
    } catch (err) {
      return refusedWriteResponse(err);
    }
  });

  // ---- Phase 4: auto-install (stock only) --------------------------------
  // One install per id at a time (409 otherwise), and the script never sees CODEMAN_* env.
  // Bounded execution (`CLI_INSTALL_TIMEOUT_MS`), output capped, process GROUP killed on
  // timeout: all of that is `runInstallCommand()` in src/cli-install-runner.ts.
  // POST /api/clis/:id/install — runs the entry's already-vetted install
  // command. Separate endpoint from Phase 3's toggle: installing is a bigger
  // action than a boolean flip and gets its own audit entry. Never auto-
  // enables — Phase 3's endpoint is still the only thing that flips `enabled`.
  app.post(
    '/api/clis/:id/install',
    async (req, reply): Promise<ApiResponse<{ id: string; code: number | null; output: string }>> => {
      const denied = await requireCliManagementGate(req);
      if (denied) {
        reply.code(403);
        return denied;
      }
      const { id } = req.params as { id: string };
      if (!STOCK_IDS.has(id)) {
        // Decision 3: a custom entry's install command is NEVER executed, full
        // stop — this guard is what makes that true independent of anything
        // Phase 5 does, even if a caller invents an id that happens to match
        // a custom entry's.
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Auto-install is only available for stock CLIs');
      }
      const entry = listClis().find((e) => (e.id as string) === id);
      if (!entry) return createErrorResponse(ApiErrorCode.NOT_FOUND, `"${id}" is not a stock CLI`);
      const command = resolveInstallCommandForPlatform(entry);
      if (!command) {
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `"${id}" has no install command for this platform`);
      }

      // ONE slot per id, shared with the local model install job (src/cli-install-runner.ts).
      const release = tryBeginCliInstall(id);
      if (!release) {
        return createErrorResponse(ApiErrorCode.CONFLICT, `"${id}" is already being installed`);
      }
      let result: CliInstallResult;
      try {
        result = await runInstallCommand(command);
      } finally {
        release();
      }
      // Even a failed or timed-out install may have left a binary behind, so forget the
      // cached lookups either way: the next Run click or badge read probes afresh
      // instead of replaying a pre-install miss for up to the 5-minute backoff.
      forgetResolvedCli(id, entry.discovery.binaries);
      const admin = getAuthUser(req).username;
      void appendAdminAudit({
        admin,
        action: 'cli_install',
        target: id,
        ip: req.ip,
        detail: { command, exitCode: result.code, timedOut: result.timedOut },
      });

      if (result.code !== 0) {
        const detail = result.timedOut
          ? `timed out after ${Math.round(CLI_INSTALL_TIMEOUT_MS / 1000)}s`
          : result.output.slice(-1000).trim() || 'no output';
        return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Installing "${id}" failed: ${detail}`);
      }
      return { success: true, data: { id, code: result.code, output: result.output.slice(-4000) } };
    }
  );

  // ---- Phase 5: custom CLI entries ----------------------------------------
  // POST /api/clis — create a custom entry. Deliberately separate from Phase
  // 3's PUT: that endpoint can only ever toggle an EXISTING stock entry, this
  // one can only ever create a NEW custom one, so the two write surfaces
  // cannot be confused for each other by a caller.
  app.post('/api/clis', async (req, reply): Promise<ApiResponse<{ id: string }>> => {
    const denied = await requireCliManagementGate(req);
    if (denied) {
      reply.code(403);
      return denied;
    }
    const body = parseBody(CliCustomEntrySchema, req.body);
    if (STOCK_IDS.has(body.id)) {
      return createErrorResponse(
        ApiErrorCode.ALREADY_EXISTS,
        `"${body.id}" is a stock CLI id and cannot be used for a custom entry`
      );
    }
    let outcome: ApiResponse<{ id: string }>;
    try {
      outcome = await mutateRegistryFile<ApiResponse<{ id: string }>>((file) => {
        if (Object.prototype.hasOwnProperty.call(file.clis, body.id)) {
          return {
            result: createErrorResponse(ApiErrorCode.ALREADY_EXISTS, `A custom CLI "${body.id}" already exists`),
          };
        }
        const candidate = buildCustomCliEntry({ ...body, enabled: body.enabled ?? true }, nextOrder());
        const parsed = CliEntrySchema.safeParse(candidate);
        if (!parsed.success) {
          return { result: createErrorResponse(ApiErrorCode.INVALID_INPUT, parsed.error.message) };
        }
        // Stored WITHOUT id/stock — those are forced back in by resolveRegistry() on every
        // read, so the override file never duplicates what the key and provenance already say.
        const { id: _id, stock: _stock, ...toStore } = parsed.data;
        file.clis = { ...file.clis, [body.id]: toStore };
        return { file, result: { success: true as const, data: { id: body.id } } };
      });
    } catch (err) {
      return refusedWriteResponse(err);
    }
    if (!outcome.success) return outcome;
    // A resolver may already exist for this id (a same-named entry deleted earlier in
    // this process) and would keep probing that entry's binaries.
    forgetResolvedCli(body.id, body.binaries);
    return outcome;
  });

  // PUT /api/clis/custom/:id: replaces the fields the Settings form edits on an
  // EXISTING custom entry and keeps every other stored field. A
  // separate path from Phase 3's PUT /api/clis/:id on purpose: that one is
  // structurally stock-only (404s any id it doesn't recognise as stock), so
  // there is no shared route where "which fields this id may change" depends
  // on a runtime check a caller could get wrong.
  app.put('/api/clis/custom/:id', async (req, reply): Promise<ApiResponse<{ id: string }>> => {
    const denied = await requireCliManagementGate(req);
    if (denied) {
      reply.code(403);
      return denied;
    }
    const { id } = req.params as { id: string };
    if (STOCK_IDS.has(id)) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `"${id}" is a stock CLI; use PUT /api/clis/${id} instead`);
    }
    const body = parseBody(CliCustomEntrySchema, { ...(req.body as object), id });
    let previousBinaries: readonly string[] = [];
    let outcome: ApiResponse<{ id: string }>;
    try {
      outcome = await mutateRegistryFile<ApiResponse<{ id: string }>>((file) => {
        if (!Object.prototype.hasOwnProperty.call(file.clis, id)) {
          return { result: createErrorResponse(ApiErrorCode.NOT_FOUND, `No custom CLI "${id}"`) };
        }
        const existing = listClis().find((e) => (e.id as string) === id);
        previousBinaries = existing?.discovery.binaries ?? [];
        // Replace only what the form shows and keep the rest of the STORED entry (the file, not the
        // memoized registry, so a hand edit not yet reloaded survives): rebuilding from the create
        // defaults reset a hand-set `altScreen` or `wheelForward` on every save. An absent `enabled`
        // keeps the stored state, so editing a disabled CLI does not quietly re-enable it.
        const candidate = deepMerge(file.clis[id], {
          label: body.label,
          shortBadge: body.shortBadge,
          enabled: body.enabled,
          discovery: { binaries: body.binaries },
        });
        // Validated with the stored launch still in place, or replacing it would hide a typo there.
        const parsed = CliEntrySchema.safeParse({ ...(candidate as object), id, stock: false });
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
            .join('; ');
          return {
            result: createErrorResponse(
              ApiErrorCode.INVALID_INPUT,
              `"${id}" was not saved because its entry in clis.json is not valid: ${issues}. Correct it there, since this form does not show every field`
            ),
          };
        }
        const entry = parsed.data as CliEntry;
        if (!launchIsFormShaped(entry.launch)) {
          return {
            result: createErrorResponse(
              ApiErrorCode.INVALID_INPUT,
              `The launch of "${id}" was written in clis.json with more than this form can show (launch params, a flag fed by a param, a quote style, a condition, several variants, more than 16 words, or a word over 256 characters); edit it there, since this form would drop it`
            ),
          };
        }
        // The merge keeps a hand-set `kind`, so the toggle route's guard applies here too.
        if (body.enabled === false && isUndisableable(entry)) {
          return { result: createErrorResponse(ApiErrorCode.INVALID_INPUT, `"${id}" cannot be disabled`) };
        }
        const {
          id: _id,
          stock: _stock,
          ...toStore
        } = CliEntrySchema.parse({
          ...entry,
          launch: { ...entry.launch, variants: formLaunchVariants(body.argv) },
        });
        file.clis = { ...file.clis, [id]: toStore };
        return { file, result: { success: true as const, data: { id } } };
      });
    } catch (err) {
      return refusedWriteResponse(err);
    }
    if (!outcome.success) return outcome;
    // The generic resolver captured the OLD binaries when first built; without this a
    // session spawn kept launching the previous binary until a restart.
    forgetResolvedCli(id, [...previousBinaries, ...body.binaries]);
    return outcome;
  });

  // DELETE /api/clis/:id — refuses any STOCK id outright; deleting only ever
  // removes a CUSTOM entry's override.
  app.delete('/api/clis/:id', async (req, reply): Promise<ApiResponse<{ id: string }>> => {
    const denied = await requireCliManagementGate(req);
    if (denied) {
      reply.code(403);
      return denied;
    }
    const { id } = req.params as { id: string };
    if (STOCK_IDS.has(id)) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `"${id}" is a stock CLI and cannot be deleted`);
    }
    let previousBinaries: readonly string[] = [];
    let outcome: ApiResponse<{ id: string }>;
    try {
      outcome = await mutateRegistryFile<ApiResponse<{ id: string }>>((file) => {
        if (!Object.prototype.hasOwnProperty.call(file.clis, id)) {
          return { result: createErrorResponse(ApiErrorCode.NOT_FOUND, `No custom CLI "${id}"`) };
        }
        previousBinaries = listClis().find((e) => (e.id as string) === id)?.discovery.binaries ?? [];
        const { [id]: _removed, ...rest } = file.clis;
        file.clis = rest;
        return { file, result: { success: true as const, data: { id } } };
      });
    } catch (err) {
      return refusedWriteResponse(err);
    }
    if (!outcome.success) return outcome;
    forgetResolvedCli(id, previousBinaries);
    return outcome;
  });
}
