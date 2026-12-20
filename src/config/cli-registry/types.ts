/**
 * @fileoverview Type definitions for the CLI registry — the single source of truth for
 * which agent CLIs Codeman supports and how each one is discovered, launched and treated.
 *
 * This replaces the hard-coded `SessionMode` union and the ~123 per-mode branches that grew
 * out of it. The guiding rule: NO code may branch on a CLI's id. Behaviour that genuinely
 * differs between CLIs is expressed either as data here, or as a named PROFILE selected by
 * a capability field (see profiles.ts) — never as `mode === 'codex'`.
 *
 * @module config/cli-registry/types
 */

import type { TokenPattern } from './patterns.js';

/**
 * A CLI identifier. Branded so an arbitrary string cannot be passed where a validated id is
 * expected; construct with `asCliId()` at the API boundary.
 */
export type CliId = string & { readonly __cliId: unique symbol };

// ---------------------------------------------------------------------------
// Launch argv DSL
// ---------------------------------------------------------------------------

/** Values the ENGINE supplies. Config may reference these by name but never author them. */
export type EngineValue =
  | 'sessionId'
  | 'sessionName'
  | 'muxName'
  | 'effortLevel'
  | 'effortSettingsJson'
  /** The Discord bridge's startup hint, passed to Claude as `--append-system-prompt`. */
  | 'appendSystemPrompt'
  /** `sessionId` prefixed `codeman_<id>` — codex's unique per-pane rollout originator. */
  | 'codemanPrefixedSessionId'
  /**
   * For a launcher CLI (`discovery.launcherProfile`), the target to launch when the caller
   * named none — deepseek's default `dsh` profile. Resolved at spawn time, never frozen
   * into config, because it depends on what is installed on this machine right now.
   */
  | 'launcherDefaultTarget';

/**
 * A declared launch parameter. `token` params carry caller-supplied data and are therefore
 * the only ones that need a pattern; `engine` params are produced in code.
 */
export type ParamSpec =
  | {
      type: 'enum';
      values: string[];
      default?: string;
      /**
       * The value this param takes INSTEAD when the Codeman server process runs as uid 0 and
       * the launch is LOCAL (the CLI is then a child of that process, so it runs as root too).
       * Keyed by the value the param would otherwise resolve to, the default included; a
       * value with no key is launched as it is.
       *
       * For a value the CLI REFUSES under root, where the alternative is a pane that dies at
       * once. It is the host-level form of `overlays.docker.rootCommand`, which answers the
       * same refusal for a container whose exec user is uid 0. Remote and Docker launches
       * never read it: the server's uid says nothing about the account on the other side.
       * Applied by `applyRootValues()` (root-launch.ts); the schema requires every key and
       * every replacement to be one of `values`, and no replacement to be replaced again.
       */
      rootValue?: Record<string, string>;
    }
  | { type: 'bool' }
  | { type: 'token'; pattern: TokenPattern }
  | { type: 'engine'; source: EngineValue };

/** A boolean guard over parameter state. */
export type Cond =
  | { param: string; is: string | boolean }
  | { param: string; state: 'set' | 'unset' }
  | { allOf: Cond[] }
  | { anyOf: Cond[] }
  | { not: Cond }
  /** Names an entry in `capabilities.gates`. Fail-closed gates omit when version is unknown. */
  | { capabilityGate: string };

/**
 * How a token is quoted when emitted into the bash command string.
 *
 * This exists ONLY to preserve byte-identical output with the hand-written builders being
 * replaced (claude wraps its values in double quotes; the other builders emit bare words).
 * It is never a safety lever: `renderToken()` verifies the value is metacharacter-free
 * before honouring an explicit style, and falls back to single-quote escaping if it is not.
 * So the worst a wrong `quote` can do is make output uglier, never unsafe.
 */
export type QuoteStyle = 'auto' | 'bare' | 'double' | 'single';

/**
 * Workspace-relative directories an agent CLI scans for project skills. A closed list
 * rather than a free path: the value decides where the server WRITES, and
 * `~/.codeman/clis.json` can set it, so it must never be able to name `..` or an
 * absolute path.
 */
export type AgentSkillDir = '.claude/skills' | '.agents/skills';

/** One argv element. */
export type ArgSpec =
  /** A bare literal word, e.g. the base binary or codex's `resume` subcommand. */
  | { lit: string; when?: Cond }
  /** A valueless flag, e.g. `--no-approve`. */
  | { flag: string; when?: Cond }
  /** A flag with a fixed literal value. */
  | { flag: string; value: string; quote?: QuoteStyle; when?: Cond }
  /** A flag whose value comes from a declared param. */
  | { flag: string; valueFrom: string; quote?: QuoteStyle; when?: Cond }
  /** A bare positional value from a param, e.g. codex's `resume <id>`. */
  | { valueFrom: string; quote?: QuoteStyle; when?: Cond };

/** One alternative command form. */
export interface CliVariant {
  /** Stable name for diagnostics and tests, e.g. 'resume' / 'new'. */
  id: string;
  when?: Cond;
  args: ArgSpec[];
}

/** The newline chord a CLI's composer reads as "insert a line break" (see `CliCapabilities.newline`). */
export type NewlineSequence = 'line-feed' | 'esc-enter';

/** The config readers `capabilities.modelDetect.configResolver` may name (src/model-config-resolvers.ts). */
export type ModelConfigResolverName = 'deepseek-route';

/**
 * The synced App Settings keys `capabilities.launchDefaults` may name (src/web/launch-defaults.ts).
 * A closed list rather than any settings key, so a clis.json override cannot feed an
 * arbitrary setting onto a command line; each name must also be a `SettingsUpdateSchema`
 * key, which the resolver's typing enforces.
 */
export type LaunchDefaultSettingKey = 'codexModel' | 'codexReasoningEffort' | 'codexNetworkAccess';

/** The MCP config dialects `src/mcp-sync.ts` has an adapter for. */
export type McpConfigFormat =
  | 'claude-json'
  | 'gemini-json'
  | 'codex-toml'
  | 'opencode-json'
  | 'antigravity-json'
  | 'copilot-json';

export interface CliLaunch {
  params: Record<string, ParamSpec>;
  /**
   * 'first'    — emit the first variant whose `when` passes (the usual case).
   * 'fallback' — emit EVERY passing variant joined by the engine's own ` || `, which is how
   *              claude's `--resume X || --session-id Y` shell fallback is expressed without
   *              config ever containing shell text. The engine owns the operator.
   */
  chain?: 'first' | 'fallback';
  variants: CliVariant[];
  /**
   * Maps a declared param name to the field name it arrives under on the legacy
   * `POST /api/sessions` wire shape (`OpenCodeConfig.continueSession`, etc — the per-mode
   * config objects predate this registry and stay on the wire for compatibility). A param
   * with no entry here is looked up under its own name. This is what lets the spawn-command
   * bridge (`session-cli-registry-bridge.ts`) stay generic: it reads the raw legacy config
   * object through this DATA-declared alias table instead of a per-mode `if (mode === ...)`.
   */
  legacyConfigAliases?: Record<string, string>;
  /**
   * The field on the legacy spawn option bag holding this CLI's `<Mode>Config` object
   * (`openCodeConfig`, `codexConfig`, …). Those per-mode objects predate this registry and
   * stay on the wire for API compatibility, so SOMETHING has to know which one to read —
   * declaring it here as data is what keeps the bridge a generic reader instead of a
   * `switch (mode)`.
   *
   * ABSENT means this CLI's launch fields live at the TOP LEVEL of the option bag rather
   * than nested in a config object. That is claude, whose discrete `claudeMode` /
   * `allowedTools` / `model` / `resumeSessionId` fields predate the `<Mode>Config` pattern
   * entirely — so "read the option bag itself" is not a special case for it, it is just
   * the other shape.
   */
  legacyConfigField?: string;
  /**
   * How to APPEND a resume id onto an already-built base command, for the docker in-container
   * "tmux was re-created, resume the surviving transcript" path (`appendResumeFlag` in
   * tmux-manager.ts) — a narrower, append-only sibling of the full `variants` shape above,
   * which builds a whole command from scratch. Absent = this CLI has no resume flag to
   * append (shell, opencode: opencode's docker resume goes through its own config object).
   */
  resumeAppend?: { style: 'flag'; flag: string } | { style: 'positional'; token: string };
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface CliVersionProbe {
  arg: string;
  /** Serialized regex, applied to `--version` output only. See compileVersionRegex(). */
  regex?: string;
  /**
   * Treat a binary whose version output does not match as ABSENT rather than as
   * present-with-unknown-version. For CLIs with short, generic binary names (`pi`), where a
   * `which` hit is not by itself evidence the right program is installed.
   */
  requireVersionMatch?: boolean;
  /** Retry a failed probe with backoff instead of caching the failure (claude's behaviour). */
  retryOnTransientFailure?: boolean;
}

/**
 * An identity probe: proof that the binary we found is the program we meant, not an
 * unrelated one that happens to share the name.
 *
 * A version probe is not enough on its own. Debian ships a `dsh` (dancer's shell) that
 * answers `--version` perfectly happily, and npm carries squatters for `pi` and `grok`.
 * `requireVersionMatch` catches a binary whose version output has the WRONG SHAPE; this
 * catches one whose output has the right shape but names the wrong program.
 *
 * Ordering matters and belongs to the resolver, not to config: identity is checked FIRST,
 * so an impostor is rejected before its version string is ever parsed.
 */
export interface CliIdentityProbe {
  /** Argument that makes the binary describe itself, e.g. `--help`. */
  arg: string;
  /**
   * Serialized regex the output must match. Compiled through `compileVersionRegex()`, so
   * it inherits the same length cap and nested-quantifier rejection — this is the second
   * (and last) config-supplied regex in the registry, and it runs against truncated
   * command output exactly like the first.
   */
  regex: string;
}

export interface CliDiscovery {
  /**
   * Binary name(s), first hit wins.
   *
   * This is why the registry fixes a live bug: the mode name is NOT always the binary
   * name (`antigravity` runs `agy`), and `probeDockerCliVersion` assumed it was.
   */
  binaries: string[];
  /** Extra directories probed after `which`. A leading `~` expands to homedir; nothing else. */
  searchDirs: string[];
  version?: CliVersionProbe;
  /** Proof the binary is the right program, checked BEFORE the version probe. */
  identity?: CliIdentityProbe;
  /**
   * Names a LAUNCHER profile (profiles.ts): this CLI's binary is a launcher over some
   * further target, so two questions the registry normally answers from the binary alone
   * have to be asked of that target instead.
   *
   *   - Is it RUNNABLE? Stricter than "is the binary on disk?".
   *   - What is the DEFAULT target, when the caller names none?
   *
   * DeepSeek is why this exists and is its only user. `dsh` launches a profile from
   * `$DSH_HOME/profiles/<name>`, and the profiles DeepSeek itself ships (`web`,
   * `headless`) cannot drive a terminal pane — so a perfectly-installed `dsh` with no
   * third-party TUI profile is installed-but-NOT-runnable. The Run button gates on
   * runnability while the "add a profile" affordance gates on mere availability;
   * collapsing the two would either hide the affordance that fixes the problem or offer a
   * run that always fails.
   *
   * The default target reaches the launch spec as the `launcherDefaultTarget` engine
   * value, so it stays a runtime lookup rather than a value frozen into config.
   *
   * Absent (the normal case) means the binary IS the program, and its presence IS
   * runnability.
   */
  launcherProfile?: string;
  /**
   * The launch param naming the target a caller asked for, so the launcher profile can say
   * why THAT specific target will not start rather than only whether any will. Meaningless
   * without `launcherProfile`.
   */
  launcherTargetParam?: string;
  install: {
    /**
     * DISPLAY TEXT ONLY. Shown verbatim in "CLI not found. Install with: ...".
     *
     * ⚠️ NEVER executed by the server. That is a documented invariant, not an oversight:
     * running it would turn a config file into a code-execution surface. A proposal to
     * execute this on enable is deliberately deferred to its own change so the trust
     * model can be decided on its own merits rather than inside a refactor.
     */
    command: Partial<Record<'linux' | 'darwin' | 'wsl' | 'win32', string>>;
    /** Package name for an npm-installable CLI. Display/tooling metadata only. */
    npmPackage?: string;
    docsUrl?: string;
    /**
     * Present when the agent Docker image (`docker/agent.Dockerfile`) cannot install this
     * CLI in the shared `npm install -g` layer with the rest and needs its own hand-written
     * layer instead — a flag that would leak into the shared install (pi's `--ignore-scripts`),
     * a companion package (deepseek's `pnpm`), or not being on npm at all (antigravity, grok,
     * omp ship standalone installers). `reason` is REQUIRED, not decorative: it is what
     * `test/docker-agent-image-coverage.test.ts` prints when a layer for this id goes missing
     * from the Dockerfile, and it is what keeps this a data field rather than the id-keyed
     * table it replaced (`AGENT_IMAGE_SPECIAL_CASE_IDS` in `docker-hosts.ts`,
     * `AGENT_IMAGE_SPECIAL_CASES` in `scripts/lib/cli-catalog.mjs` — two copies kept in step by
     * hand, outside stock.ts, which is exactly what this registry exists to prevent).
     * `agentImageNpmPackages()` (docker-hosts.ts) and its `.mjs` mirror both filter on its
     * presence rather than an id, so the shared npm layer and the special-case layers can never
     * silently disagree about which CLI belongs in which.
     */
    agentImageLayer?: { kind: 'dedicated'; reason: string };
  };
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export interface CliEnv {
  /** `export K=V` in the bash prelude. Values are literals or engine values, never secrets. */
  exports: Array<{ name: string; value: string | { engine: EngineValue }; when?: Cond }>;
  /** `unset K` — e.g. claude's CLAUDECODE, the truecolor CLIs' NO_COLOR. */
  unset: string[];
  /**
   * NAMES ONLY. Values are read from the server's own process.env and pushed via
   * `tmux setenv`, so a secret is structurally unable to reach the command line.
   */
  tmuxSetenvKeys: string[];
  /** NAMES ONLY, forwarded as `docker exec -e NAME`. */
  dockerExecEnvNames: string[];
  /**
   * Env vars set via `tmux setenv` from a LAUNCH PARAM rather than from the server's own
   * environment — for a CLI whose switch is an env var instead of a flag.
   *
   * DeepSeek's `DSH_PERMISSION_MODE` is the case this exists for. Routing it through a
   * declared param (rather than a bespoke configure step) is what lets the ordinary
   * `privilegedParams` clamp apply to it: the clamp rewrites the param, and whatever the
   * param ends up as is what gets exported.
   *
   * ⚠️ Values are read from a declared, schema-validated param, never from free text, and
   * they reach the pane through `tmux setenv` rather than the command line.
   */
  configSetenv?: Array<{ name: string; fromParam: string }>;
  /** This entry's contribution to the env-override allowlist. Never widens BLOCKED_ENV_KEYS. */
  allowedPrefixes: string[];
  allowedKeys: string[];
  /**
   * Env var carrying a JSON config blob pushed via `tmux setenv` (opencode's
   * OPENCODE_CONFIG_CONTENT). Generic so it is not an opencode special case.
   */
  configContentVar?: string;
  /**
   * Names an entry in `SETENV_PROFILES` (profiles.ts): extra `tmux setenv` work that is
   * genuinely code-shaped rather than a list of key names.
   *
   * DeepSeek's status bridge is the only current user. It has to write an executable shim
   * to disk (`ensureDeepSeekStatusShim()`), then export the shim's path and this session's
   * pane id — a side effect and two computed values, none of which `tmuxSetenvKeys` (a
   * list of names forwarded from the server's own env) can express.
   *
   * Plain secret forwarding stays in `tmuxSetenvKeys` and must NOT move here.
   */
  setenvProfile?: string;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

/**
 * The closed set of behavioural switches. Each field replaces an id-check somewhere.
 *
 * `hooks`, `transcript` and `altScreen` are INDEPENDENT on purpose. The three predicates
 * they back (`hooksAvailableForMode`, `isExternalCliMode`, `isAltScreenStripMode`) describe
 * three different, deliberately unequal sets, and deriving any one from another has already
 * caused a real bug — a `shell` session has no hooks but is not an "external CLI", so
 * `!isExternalCliMode()` wrongly accepted `until=stop` on it and hung for the full timeout.
 * Keeping them as separate fields makes that invariant structural rather than commented.
 */
export interface CliCapabilities {
  /**
   * Non-Claude run mode that uses its own TUI and output format (`isExternalCliMode`):
   * no Claude transcript, no hooks, no Claude-format token/BashTool parsing. An explicit
   * field rather than derived from `hooks`/`kind`, precisely because it must stay
   * independent — see this interface's own doc comment.
   */
  external: boolean;
  /**
   * How to read this CLI's own TUI for whether it is mid-turn.
   *
   * Codeman infers a working agent from the pane, so the two strings it needs are the
   * ones that differ per CLI: the glyph on the composer row, and the status line the CLI
   * draws while a turn runs. Holding them here is what lets a non-Claude CLI report work
   * at all — `external` used to gate the whole detector, so every external CLI reported
   * itself permanently idle even mid-turn.
   *
   * `promptGlyph` only ARMS the idle confirmation and is never on its own evidence that a
   * turn ended, because a CLI redraws its composer throughout a turn. `workingLine` is
   * the evidence, and `_confirmIdle` consults it before believing the pane went quiet.
   *
   * An entry that omits this field keeps Codeman's historical behaviour: the Claude glyph
   * arms the confirmation and the Claude working line answers it. Leave it out for a CLI
   * whose TUI nobody has characterised, and its sessions report work exactly as before.
   */
  workDetect?: {
    /** The glyph this CLI draws on its composer row, e.g. Claude's `❯`, Codex's `›`. */
    promptGlyph: string;
    /** Source of a regex matching the status line this CLI draws while a turn runs. */
    workingLine: string;
    /**
     * Source of a regex matching the row this CLI draws while work it started in the
     * background is still running, e.g. Claude's `· 1 monitor ·` footer chip or Codex's
     * `1 background terminal running · /ps to view`. Capture group 1 is the label Codeman
     * shows, and the whole match stands in when the pattern declares no group. A CLI that
     * omits this reports no background work, which is what every CLI did before the field
     * existed.
     */
    watchingLine?: string;
    /**
     * How many rows at the FOOT of the screen that row can appear in, counting non-blank
     * rows only. Claude writes its chip on the last row and keeps the default; Codex pins
     * its own above the composer, which puts it third or fourth from the bottom (its hint
     * row comes and goes), so it declares more. Keep each number as small as that CLI's layout allows: every extra row is
     * another row an agent might be able to write, and the label is what silences an
     * alert. See `watchingLabel()` in `session-activity.ts`.
     */
    watchingLines?: number;
    /**
     * When true, also search up to `WATCHING_ABOVE_COMPOSER_ROWS` non-blank rows
     * immediately above the composer (`promptGlyph`) if the bottom `watchingLines`
     * window did not match. Needed for CLIs like Codex whose background-work row sits
     * above the composer while a wrapped status footer below it can exceed `watchingLines`
     * on narrow mobile terminals.
     */
    watchingAboveComposer?: boolean;
    /**
     * Source of a regex matching the row this CLI closes a turn with when it ended that
     * turn to WAIT for workers it started and will resume on its own once they finish,
     * e.g. Claude's `✻ Waiting for 1 dynamic workflow to finish`. A pane showing it counts
     * as working, not idle: nothing is being asked of the user, and the next turn starts
     * without them.
     *
     * Unlike `workingLine` this is never searched across the pane. The CLI prints the row
     * once and never updates it, so the copy from an earlier turn is still on screen after
     * the workers are done. Only the newest transcript row directly above the composer is
     * tested. See `isAwaitingWorkers()` in `session-activity.ts`.
     */
    awaitingLine?: string;
    /**
     * Source of a regex matching the dialog this CLI draws when it stops and waits for the
     * user to answer something (an approval, a question, a trust prompt): Codeman reads
     * such a pane as BLOCKED, with the same red "needs you" alert, push, webhook and
     * `blocked` wait signal a Claude `permission_prompt` hook raises. It is the source of
     * that state for a CLI with no hook of its own (`hooks: 'none'`); a CLI whose hooks
     * report it never consults the screen for it.
     *
     * Tested against the last `blockedLines` non-blank rows of a pane capture, joined
     * with `\n`, so the pattern can require several markers at once and anchor on the
     * end of the window (no `m` flag: `$` is the last row). It must anchor on chrome
     * only that CLI draws, at the FOOT of the screen, where a dialog replaces the
     * composer: the text above is the agent's own, and it can print anything. A forged
     * match may cost a false alert and nothing else, because Codeman never answers such a
     * dialog. See `isBlockedScreen()` in `session-activity.ts`.
     *
     * A CLI that omits it is never blocked from the screen, which is what every CLI was
     * before the field existed.
     */
    blockedLine?: string;
    /**
     * How many non-blank rows at the foot of the screen `blockedLine` sees. A dialog's
     * options wrap at narrow widths, which is what pushes its markers up the screen, so
     * this is sized for the narrowest pane the CLI was measured at. Default 1.
     */
    blockedLines?: number;
    /**
     * Source of a regex every non-blank row BELOW an idle composer must match (at most
     * three rows): the footer and hint rows this CLI draws there and nowhere else. It is
     * what lets the experimental guarded stage/submit routes (`agent-staging.ts`) prove
     * that the `promptGlyph` row they read is this CLI's own composer, at rest, and not
     * a dialog option or a transcript line the agent printed. A CLI that omits it never
     * takes guarded input: stage and submit refuse it. Tested one row at a time.
     */
    composerFooterLine?: string;
    /**
     * Source of a regex matching a row of a suggestion popup this CLI draws directly
     * ABOVE its composer (a slash-command list, a file or mention search, its key-hint
     * row). The footer below such a composer is unchanged, so without this guarded
     * stage/submit would read the popup frame as an idle composer, and Enter would
     * accept the highlighted entry instead of sending the draft. Tested one row at a
     * time against the contiguous block just above the composer row, never further
     * up the pane: a match there refuses the frame. See `readGuardedComposer()`.
     */
    composerPopupLine?: string;
    /**
     * Characters that, as the first character of a draft, make Enter run a command
     * rather than send a prompt (codex: `/` slash commands, `!` shell commands).
     * Guarded stage refuses such a message before typing; commands go through the
     * ordinary input route.
     */
    composerCommandPrefixes?: string;
    /**
     * Characters that, starting the word under the caret, open a completion popup
     * whose highlighted entry Enter accepts (codex: `@` file and mention search, `$`
     * skills). Guarded stage refuses a message whose LAST word starts with one,
     * before typing: the caret ends there, and the popup follows the caret.
     */
    composerCompletionSigils?: string;
  };
  /**
   * How many columns this CLI indents its transcript body by, so a copy taken from its
   * pane can drop that much and paste flush. Claude Code indents two and puts its own
   * markers in those columns.
   *
   * ⚠ DECLARED rather than measured off the pane, and two measured attempts are why.
   * Asking whether the pane painted real spaces across the unused part of each row
   * separates a TUI from a shell perfectly where it fires and never over-stripped; it
   * is also a function of pane WIDTH, because that padding exists only while a
   * rendered line stops short of the CLI's own layout width and Claude Code's prose
   * wraps to fill it. On one live transcript the share of padded rows ran 44%, 6%, 6%,
   * 7% and 87% at 123, 160, 198, 235 and 298 columns, so at any ordinary window size
   * the strip silently did nothing. Taking the narrowest indent on the surrounding
   * rows instead fires at every width and over-strips on roughly 1% of selections,
   * because a file listing inside the transcript can be the narrowest thing on screen.
   *
   * A declared width can do neither. The strip is the lesser of this and what every
   * selected line shares, so a block can only ever shift as a unit, and it can never
   * shift further than the CLI itself says its gutter is.
   *
   * Absent means no strip at all, the same fail-safe direction `workDetect` takes.
   */
  transcriptGutter?: number;
  /**
   * Literal text the TUI draws once its composer can take a prompt — what `codeman agent
   * spawn` waits for (a `wait-output` match) before it calls a worker ready.
   *
   * Deliberately NOT `workDetect.promptGlyph`: claude's `❯` also marks the selected row
   * of its workspace-trust dialog, which is exactly the screen a readiness wait must not
   * mistake for a composer, so claude declares its composer's own hint text instead.
   * Absent means no readiness wait: a spawn returns as soon as the session exists, and
   * the caller synchronizes on `wait-output` markers.
   */
  composerReadyMark?: string;
  /** No direct-PTY fallback: the CLI must run inside tmux (secrets ride tmux setenv). */
  requiresMux: boolean;
  /**
   * Whether `stop`/`blocked` wait signals can ever fire for this CLI.
   *
   * ⚠️ A TRI-STATE, not a boolean, because for one CLI this is a per-SESSION question:
   *   'none'       — no hook signals, ever (every external CLI, and `shell`). A CLI can
   *                  still report approval dialogs alone through `approvalHookFile` below.
   *   'always'     — the CLI installs Codeman's hooks (claude). Every consumer reads this
   *                  as Claude's FULL hook set: `stop`, `idle_prompt`, answerable inbox
   *                  items, and a `.claude/settings.local.json` block in the workspace.
   *   'supervised' — the CLI REPORTS its own idle/working/blocked state to a supervisor
   *                  over a generic env-gated contract, and Codeman is that supervisor
   *                  (deepseek, via deepseek-status-shim.ts). Definitive rather than
   *                  inferred, so it earns real signals — but the session can disarm the
   *                  bridge (`deepSeekConfig.statusReporting: false`), and a docker or
   *                  remote session cannot reach it at all.
   *
   * That last case is why `hooksAvailableForMode()` takes per-session options and why
   * every call site must pass `sessionHookOptions(session)`. Answering from the mode alone
   * would promise a `stop` that never arrives, which is the infinite-wait-dressed-as-a-
   * timeout the predicate exists to prevent.
   */
  hooks: 'none' | 'always' | 'supervised';
  /**
   * The hook MODULE Codeman installs into the workspace of a CLI that reports its
   * approval dialogs, and nothing else, through hooks. Independent of `hooks` above.
   *
   * omp is the case that exists today: it loads `<cwd>/.claude/hooks/pre/*.ts`, and the
   * installed module forwards `tool_approval_requested`/`tool_approval_resolved` to
   * `/api/hook-event` as `permission_prompt`/`elicitation_complete`. What that earns
   * (`approvalHookAvailableForMode()`): the `blocked` wait signal, a tab alert, a
   * notification and an ALERT-ONLY inbox item (`answerInTerminal`). Never `stop`, never
   * `idle_prompt`, never Approve/Deny keystrokes.
   *
   * Declared as data, not a branch on the id, so both create paths can ask
   * "does this CLI need a hook file installed?" (see cli-registry-no-id-branching).
   */
  approvalHookFile?: string;
  /**
   * Which transcript reader, if any, understands this CLI's on-disk history.
   *
   * `deepseek-zstd` is the odd one out: dsh writes zstd-compressed session files and
   * appends ONE FRAME PER WRITE, so it needs a reader that walks frame headers itself
   * rather than the stock decoder. It exists because the pane segmenter served dsh's
   * ASCII-art splash as the worker's first answer.
   */
  transcript: 'claude-jsonl' | 'codex-rollout' | 'deepseek-zstd' | 'omp-jsonl' | 'none';
  /**
   * What the server strips from this CLI's output stream before the browser sees it.
   * The value encodes three independent choices (predicates in session.ts):
   *
   * | value                 | alt-screen toggles  | `3J` (erase scrollback) | mouse DECSETs       |
   * |-----------------------|---------------------|-------------------------|---------------------|
   * | `strip-full`          | stripped            | stripped                | stripped            |
   * | `strip-mux-and-mouse` | stripped under tmux | kept                    | stripped under tmux |
   * | `strip-mux-only`      | stripped under tmux | kept                    | kept                |
   * | `preserve`            | stripped under tmux | kept                    | kept                |
   *
   * `strip-full` is `isAltScreenStripMode`; `strip-mux-and-mouse` is `isMuxMouseStripMode`;
   * every other value takes `isMuxAltScreenOnlyStripMode`, so at runtime `preserve` and
   * `strip-mux-only` are the same row — `preserve` only says what such a CLI's pane
   * holds (terminal-owned scrollback: a shell), not a different strip.
   *
   * - alt-screen: the tmux CLIENT emits `smcup` as its first bytes at attach, parking
   *   xterm in the scrollback-less alternate buffer; a pane program's own toggles never
   *   reach the client (tmux repaints instead). "Under tmux" means `useMux`: on a
   *   direct-PTY fallback the `?1049h` is the program's own and must stay.
   * - `3J`: a user's `clear` is a deliberate scrollback wipe; only an Ink TUI's
   *   redraw-driven `3J` (strip-full) is noise.
   * - mouse DECSETs: stripping them keeps a drag a local selection instead of a report
   *   to the TUI. The browser then hand-encodes clicks (`_sendSyntheticSgrTap`), gated
   *   on the `cliMouseTracking` the server records as it strips. Kept where a program's
   *   own mouse support must work in the pane (htop/vim in a shell).
   *
   * Stock CLIs: `strip-full` = claude, codex, gemini (Ink TUIs); `strip-mux-and-mouse` =
   * opencode, copilot and pi (full-screen TUIs that enable tracking themselves); `strip-mux-only` =
   * antigravity, grok, deepseek, omp; `preserve` = shell.
   *
   * A fourth combination is the point to split this into flags; three is still cheaper
   * as an enum.
   */
  altScreen: 'strip-full' | 'strip-mux-only' | 'strip-mux-and-mouse' | 'preserve';
  echo: {
    policy: 'buffer' | 'predict' | 'off';
    /** How the local-echo overlay locates the composer row. */
    anchor: { kind: 'glyph'; glyph: string; offset: number } | { kind: 'cursor' } | { kind: 'none' };
    /** Names a PREDICT_PROFILES key. Unknown or absent degrades to 'buffer', never to broken. */
    predictProfile?: string;
  };
  /**
   * Forwarding the wheel to the CLI's own transcript. 'never' keeps local scrollback;
   * 'version-gated' forwards from `minVersion` on; 'always' forwards at any version. Either
   * forwarding mode applies only while the CLI has mouse tracking on (`cliMouseTracking`).
   * Read by the browser's gate (`_shouldForwardWheelToApp` in terminal-ui.js) through
   * `window.__codemanWheelForward`, which the server builds from this field for every CLI
   * whose mode is not `never`, disabled ones included (their running sessions stay open).
   *
   * ⚠️ 'version-gated' needs the session's `cliVersion`, and the server probes a version only
   * for an entry that declares `capabilities.gates` (`cliNeedsVersionProbe`, session.ts). An
   * entry without gates never forwards under 'version-gated', silently, so it uses 'always'.
   *
   * ⚠️ `cliMouseTracking` is only ever set for a CLI whose mouse DECSETs the server strips
   * (`altScreen: 'strip-full'` or `'strip-mux-and-mouse'`), so a forwarding mode on any other
   * `altScreen` never forwards: xterm keeps the DECSETs and encodes the wheel itself, until a
   * replay drops its mouse mode.
   */
  wheelForward: { mode: 'never' | 'version-gated' | 'always'; minVersion?: string };
  /**
   * The CLI pages its OWN transcript on PageUp/PageDown, so a wheel or touch scroll over
   * a pane with no local history can be turned into those keys instead of doing nothing
   * (`_maybePageCliTranscript` in terminal-ui.js). Read by the frontend through
   * `window.__codemanTranscriptPageKeys`, which the server builds from this field.
   *
   * ⚠ NOT wheel forwarding. `wheelForward` above sends SGR mouse wheel REPORTS; this sends
   * plain keys, and only when the local buffer is hollow (normal buffer, `baseY === 0`).
   * A CLI can ignore one and honour the other: Codex without observed mouse tracking
   * uses this fallback, while fullscreen Codex 0.163.0 accepts SGR wheel reports.
   *
   * Absent means no paging, so a CLI nobody has measured keeps plain local scrolling.
   */
  transcriptPageKeys?: boolean;
  /**
   * `'inline'`: the CLI renders inline (its content stacks at the bottom of the
   * main screen), so while a phone's on-screen keyboard is up the browser keeps
   * the PTY's rows and scrolls the view instead of resizing (`keyboardHoldsRows`,
   * terminal-ui.js `_keyboardHoldEligible`). Read by the frontend through
   * `window.__codemanKeyboardHoldModes`, which the server builds from this field.
   *
   * Why it exists: every PTY height change makes Claude Code's inline renderer
   * clear the screen and reprint only the tail that fits (#672). Measured on
   * Claude Code 2.1.306 with tmux 3.2a, a fresh session already at the phone's
   * size printing 100 numbered lines: five keyboard open/close cycles (PTY
   * 62x38 to 62x15 and back, one SIGWINCH per transition) left 75 of the 100 in
   * `tmux capture-pane` history, the other 25 gone for good; with the rows held
   * the PTY stayed 62x38, no SIGWINCH reached the pane and all 100 remained.
   *
   * ⚠ Only for a renderer that is inline. A CLI that lays out the FULL height
   * (codex: banner at the top, composer pinned to the bottom) cannot fit both
   * ends above the keyboard and must be resized instead, so it stays absent.
   * Absent means resize, the safe default for an unmeasured CLI. Even when set,
   * the hold stands aside while the CLI reports mouse tracking (Claude's
   * fullscreen mode, which lays out the full height and has not been measured
   * losing lines, so it resizes as before), and for remote and docker sessions.
   */
  keyboardHold?: 'inline';
  /**
   * The CLI's TUI is a CLIENT of a per-user daemon that its first client starts and every
   * later session of the CLI shares (jcode). The daemon detaches into its own session and
   * process group, but stays a descendant of that first pane by parent pid, so a session
   * kill signals only the descendants still in the pane's process group
   * (`descendantsInPaneGroup()`, proc-tree.ts). Without it, closing the tab that happened
   * to start the daemon took it down and cut every other session of the CLI off.
   *
   * The flip side is that processes the agent started through that daemon (its tools run
   * there, not in the pane) outlive the tab; stopping them is the CLI's own business
   * (`jcode server stop`). Absent = every descendant is killed, as for every other CLI.
   */
  sharedDaemon?: boolean;
  keyboardAccessory: 'agent' | 'shell';
  /** Multi-user: this CLI is a raw shell, so its commands need the privileged gate. */
  privilegedCommandGate: boolean;
  startMode: 'interactive' | 'shell';
  stripInkBloat: boolean;
  ralph: boolean;
  respawn: boolean;
  effort: boolean;
  /**
   * Codeman may write its agent skill (`skills/codeman`) into this CLI's workspace and
   * seed its per-session preamble (behind the synced `agentSkillEnabled` setting,
   * add-only, marker-owned). Where it lands comes from `agentSkillDir` below.
   */
  agentSkillInjection: boolean;
  /**
   * The workspace-relative directory this CLI scans for project skills, so the skill
   * lands at `<workspace>/<agentSkillDir>/codeman/SKILL.md` where the CLI discovers it.
   * Measured per CLI. Absent with `agentSkillInjection: true` means Claude Code's
   * `.claude/skills`, which is what the boolean meant before this field existed, so a
   * `~/.codeman/clis.json` written against the old schema keeps its behaviour.
   */
  agentSkillDir?: AgentSkillDir;
  statusLineTelemetry: boolean;
  /** Where a model override is delivered. Claude uniquely writes settings.local.json. */
  model: { source: 'flag' | 'claude-settings-file' | 'none'; param?: string };
  /**
   * Where this CLI draws the model it is running, so a session header can name it
   * (`SessionState.displayModel`, src/session-display-model.ts).
   *
   * `screenLine` is the source of a regex with exactly ONE capture group, the model. It
   * runs over the last `screenLines` non-blank rows of the pane capture the idle/working
   * probe already takes (rows joined with `\n`, so a pattern may span them), which costs no
   * extra tmux call and re-reads the footer at every turn transition, so an in-session
   * `/model` switch is followed.
   *
   * ⚠ The rows are pane text and the agent writes most of a pane, so a pattern must anchor
   * on chrome only this CLI draws (the row under its own composer, an effort word in its
   * own footer format), never on a shape the agent could print in its transcript. Measured
   * on a live pane per CLI; absent means the CLI's screen is never read for a model and
   * the session shows its launch model, if any.
   *
   * `configResolver` names a reader (src/model-config-resolvers.ts) that resolves the
   * model the CLI's own config pins, the way that CLI resolves it for the session, for
   * while the screen names none (its status line switched off, or not drawn yet). Read
   * once per pane start, attach or relaunch, bounded and read-only; the screen still
   * wins whenever it names a model. A NAMED reader, like a launcher profile, so the
   * per-CLI behaviour stays data here and code in one module.
   */
  modelDetect?: {
    screenLine?: string;
    screenLines?: number;
    /**
     * Words the `screenLine` field can show when it is NOT the model (a footer whose model
     * field is switched off shows the next field there), compared lower-cased. A field
     * equal to the session's own working-directory basename is never the model either,
     * for every CLI; that rule is the shared reader's, not data.
     */
    rejectWords?: string[];
    configResolver?: ModelConfigResolverName;
  };
  /**
   * Synced App Settings that seed this CLI's launch params when the caller left them unset,
   * keyed by LAUNCH PARAM name (`{ model: 'codexModel' }`), never the legacy wire name; the
   * resolver translates through `launch.legacyConfigAliases` like every other `param`.
   *
   * Filled into the entry's `launch.legacyConfigField` object at create time by
   * `applyLaunchDefaults()` (src/web/launch-defaults.ts), which re-validates each value
   * with `SettingsUpdateSchema` and never overwrites a value the caller sent. Which
   * launches get it is the CALLER's decision (local ones only: never remote, Docker or a
   * custom model endpoint). `schema.ts` refuses an undeclared param, and an entry without
   * a `legacyConfigField`, whose params would otherwise be read off the request body itself.
   * Absent = no launch defaults.
   */
  launchDefaults?: Record<string, LaunchDefaultSettingKey>;
  /**
   * Params a non-granted multi-user owner may not set freely, and what they are forced to.
   * Data-driven so a CUSTOM CLI's bypass flag is clampable exactly like codex's.
   *
   * `materializeWhenAbsent` distinguishes two real shapes, not one:
   *   - only-if-sent (false/omitted; codex, antigravity, grok): the CLI's own
   *     absent-config default already spawns safe, so the clamp should only touch
   *     a config the caller actually sent.
   *   - materialize (true; gemini, pi): the absent-config default is ITSELF unsafe
   *     for a non-granted owner (gemini defaults to `yolo`; pi's absent default is
   *     an interactive trust prompt the session user could just answer "yes" to),
   *     so the clamp must CREATE a config object even when none was sent.
   *
   * ⚠️ `param` names the LAUNCH PARAM, like every other `param` in this file — never the
   * legacy wire field. The clamp translates it through `legacyConfigAliases` on the way out,
   * the same hop `env.configSetenv` makes. The two names coincide for most entries and
   * DELIBERATELY do not for codex (`bypassApprovals` here, `dangerouslyBypassApprovals` on
   * the wire), which is what keeps the distinction visible. `schema.ts` rejects an entry
   * naming a param it never declared, because getting this wrong is a SILENT no-op: no load
   * error, no failing test, the clamp just stops clamping.
   */
  privilegedParams: Array<{ param: string; clampTo: boolean | string; materializeWhenAbsent?: boolean }>;
  /**
   * Env var names a non-granted multi-user owner may not set at all, DROPPED from
   * `envOverrides` before spawn.
   *
   * ⚠️ This is a second, structurally different privileged surface from `privilegedParams`
   * above, and one cannot substitute for the other. `privilegedParams` clamps a field on a
   * per-CLI config object, which reaches the CLI as an argv flag. These clamp env vars,
   * which reach it through `tmux setenv` — a path no argv clamp can see.
   *
   * DeepSeek is why this exists. Its permission switch IS an env var
   * (`DSH_PERMISSION_MODE`), not a flag, so a config-level clamp alone leaves a real
   * multi-user control with nothing enforcing it. Worse, `DSH_*` is an allowlisted
   * `envOverrides` prefix and `applyEnvOverrides()` runs AFTER the per-CLI env configure
   * step, so a non-granted owner sending that key on the SAME request would land last and
   * hand back exactly the privilege the config clamp just removed.
   *
   * Dropping (rather than rewriting) is deliberate: the value then falls through to what
   * the CLI's own env configuration exports, which is already the clamped one.
   *
   * The other two DeepSeek keys are here for reasons worth keeping written down:
   *   - `DSH_HOME` points the launcher at a profile tree whose plugin code runs at BOOT,
   *     before any approval row could apply.
   *   - `DEEPSEEK_BASE_URL` would redirect the server's OWN forwarded `DEEPSEEK_API_KEY`
   *     to a host of the caller's choosing.
   *
   * Every other CLI's bypass is a command-line flag reachable only through its config
   * object, which is why `privilegedParams` alone is the whole gate for them.
   */
  privilegedEnvKeys: string[];
  /** Version gates referenced by `capabilityGate` conditions. */
  gates: Record<string, { minVersion: string; failClosed: boolean }>;
  /** Cap on a single terminal frame, when this CLI needs a tighter one than the default. */
  maxFrameBytes?: number;
  /**
   * The bytes the web UI types into this CLI's pane for Shift+Enter (the `send-key` route).
   * `line-feed` (`0x0a`, also what Ctrl+Enter sends) is what Claude Code's Ink input and most TUIs
   * read as "insert a newline"; `esc-enter` (`ESC` `CR`, the same chord as Option/Alt+Enter and
   * the mobile ⌥Enter key) is for a TUI that ignores a bare line feed. Absent = `line-feed`.
   * Data, not a branch on the CLI id, so supporting another CLI's quirk is one line here.
   */
  newline?: NewlineSequence;
  /**
   * Where this CLI keeps its user-level MCP server list, for MCP sync (`src/mcp-sync.ts`).
   * `path` is relative to the home directory. `format` names the file dialect the sync
   * adapter reads and writes. Absent = no known/verified MCP config file, so the CLI is
   * skipped by sync rather than guessed at.
   *
   * `relocation` names the env var the CLI itself reads to move that file (codex's
   * `CODEX_HOME`, claude's `CLAUDE_CONFIG_DIR`, opencode's `XDG_CONFIG_HOME`). When the SERVER
   * process env (what the CLIs Codeman spawns inherit) sets it to an absolute directory, the
   * file is `<that dir>/<relocation.path>` instead; set to anything else, the target is
   * reported `skipped` rather than written somewhere the CLI never reads. Absent = the file
   * only follows `$HOME`.
   */
  mcpConfig?: {
    path: string;
    altPath?: string;
    format: McpConfigFormat;
    relocation?: { envVar: string; path: string };
  };
  /**
   * How this CLI is pointed at a user-supplied custom OpenAI-compatible
   * endpoint (local, e.g. llama.cpp, or cloud, e.g. Azure AI Foundry) — the
   * Custom Model Endpoint Profiles feature (`docs/custom-model-endpoints-plan.md`). Declared
   * per entry, never branched on id, same as every other capability here.
   *
   * `env`: plain env vars (claude's `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`/
   * `ANTHROPIC_DEFAULT_*_MODEL`). `configContentEnv`: a full config blob
   * carried in one env var (opencode's `OPENCODE_CONFIG_CONTENT`).
   * `configDir`: a generated config file under an isolated, dir-redirect-env-
   * pointed directory so the user's real CLI config is never touched
   * (codex's `CODEX_HOME`/`config.toml`, pi/omp's `PI_CONFIG_DIR`, grok's
   * `GROK_HOME`/`config.toml`). `unsupported`: no known mechanism
   * (antigravity) — the toolbar entry stays disabled for this CLI.
   *
   * ⚠️ grok was ORIGINALLY declared as `env` kind (`GROK_BASE_URL`/
   * `GROK_MODEL`/`XAI_API_KEY`) — that recipe was WRONG, not just unverified:
   * live-tested against a real grok binary, it produced "Not signed in",
   * because those env vars are not grok's real custom-endpoint mechanism at
   * all. The real one is a `[model.<name>]` block in a `config.toml` under
   * `GROK_HOME` (verified against xAI's own docs), same shape as codex/pi/
   * omp — this is why the confidence table in docs/custom-model-endpoints-plan.md exists:
   * "researched" web docs can still be plausible-sounding and wrong.
   *
   * Every env var name this introduces that can redirect a session's
   * traffic MUST also appear in `privilegedEnvKeys` above, exactly like
   * `DEEPSEEK_BASE_URL` — a non-granted multi-user owner redirecting a
   * session to their own endpoint is a credential-exfiltration path, not
   * just a mischief redirect.
   *
   * `launchModel` is the value the entry's own `model` launch param must carry
   * for the CLI to SELECT the injected provider, as a template where
   * `{modelId}` is the chosen model id. Writing the config file is not enough
   * for pi and omp (`--model custom/<id>`, or the CLI stays on its own default
   * provider and reports "No API key found for the selected model") or for
   * grok (`--model codeman-custom`, the `[model.<name>]` block the config
   * declares), and codex carries its bare selected id (`{modelId}`, an id the
   * entry's `model` token pattern must be able to carry). Absent = the config
   * alone selects the model (claude's env vars, opencode's blob). Applied by
   * the session's respawn options through the entry's `legacyConfigField`,
   * never by id.
   *
   * `contextLengthVar` (env kind only): the env var a discovered per-model context-window
   * size is written to when known (claude's `CLAUDE_CODE_MAX_CONTEXT_TOKENS`) — without it,
   * a CLI that assumes a large default window for an unrecognized model name keeps sending
   * full-size prompts against a much smaller local server and eventually overflows its real
   * context (verified: a 33.7K-token system prompt against a 16384-token llama-swap model).
   * Absent when the CLI has no such override, or the value is unknown for this model.
   *
   * `configDirVar` (env kind only): the env var that redirects this session's config/
   * credential directory to an isolated, per-session one (claude's `CLAUDE_CONFIG_DIR`), so
   * an injected API key never coexists with a stored claude.ai OAuth session in the same
   * directory — the CLI still warns "both claude.ai and ANTHROPIC_API_KEY set" when they
   * share a directory even though the API key wins for actual requests. Isolating it trades
   * that cosmetic warning for a documented side effect: a relocated config directory writes
   * transcripts outside `~/.claude/projects`, blinding the response viewer, subagent
   * windows, and Read My Mind for that session (see docs/wiki/Agent-CLIs.md).
   *
   * `apiKeyTrustFile` (env kind only, alongside configDirVar): an isolated config directory
   * has none of a real profile's prior "detected a custom API key, use it?" approvals, so
   * without this the CLI stops and asks interactively on every single launch — with no one
   * at a TTY to answer, that's a hang, not a warning (confirmed live: claude's own default
   * answer, "No", would silently refuse to use the very key this feature just injected).
   * `relPath`/`shape` name the file (claude's `.claude.json`) and its
   * `customApiKeyResponses.approved` field this pre-seeds — the exact field a real answered
   * prompt itself writes to, so this isn't bypassing the check, just answering it the same
   * way a one-off prior approval on a shared profile already would.
   *
   * `skipFirstRunPrompts` (env kind only, alongside apiKeyTrustFile): an isolated config
   * directory is not just missing API-key approvals — it is a brand-new profile as far as
   * the CLI is concerned, so it also replays its ENTIRE first-run sequence on every launch:
   * the theme picker, the security-notes screen, the per-project "trust this folder?"
   * dialog, and (running with a bypass-permissions flag) a one-time warning about it —
   * confirmed live, none of which a real, long-used profile ever shows again. `true`
   * pre-seeds the same state a real profile accumulates from having answered all of that
   * once: `hasCompletedOnboarding` and the launching session's own project entry in the
   * `apiKeyTrustFile` (claude's `.claude.json`), plus `skipDangerousModePermissionPrompt`
   * in claude's `settings.json` — see `seedFirstRunState`/`seedSkipBypassPermissionsPrompt`
   * in custom-model-injection-apply.ts. Requires `apiKeyTrustFile` to be set too, since it
   * reuses that file.
   *
   * `appendV1Suffix` (env kind only): the raw `endpoint.baseUrl` gets `withV1Suffix()`
   * applied before being written to `baseUrlVar`, instead of being used verbatim. Only
   * copilot declares it: its OpenAI-style route is `<base>/v1/chat/completions`, and a
   * gateway saves the bare root. claude/gemini must NOT get it: Claude Code's own SDK was
   * confirmed working end-to-end against the RAW `baseUrl`, so appending a suffix there
   * would be wrong, not just redundant. The per-session config-file recipes do not need
   * this flag at all: `renderConfigFile()` applies the suffix inside every template
   * (deepseek's patch included), so no configDir entry carries a raw base URL.
   */
  customModelInjection:
    | {
        kind: 'env';
        baseUrlVar: string;
        apiKeyVar: string;
        modelVars: string[];
        launchModel?: string;
        contextLengthVar?: string;
        apiKeyTrustFile?: { relPath: string; shape: 'claude-api-key-responses' };
        configDirVar?: string;
        skipFirstRunPrompts?: boolean;
        appendV1Suffix?: boolean;
      }
    | { kind: 'configContentEnv'; envVar: string; template: 'opencode-json'; launchModel?: string }
    | {
        kind: 'configDir';
        dirEnvVar: string;
        fileName: string;
        template: 'codex-toml' | 'pi-models-json' | 'omp-models-yml' | 'grok-toml' | 'deepseek-patch-json';
        launchModel?: string;
        /**
         * Names of entries under this CLI's REAL home that must be symlinked into the
         * isolated directory after the generated file is written: the same trick
         * `linkSharedProjectsDir()` plays for claude's `projects`. Declared for CLIs whose
         * home carries state that must survive the redirect (deepseek's `sessions` transcript
         * root and `profiles` bundles, plus `settings.yaml`, which would otherwise stop
         * applying and, for `sessions`, get deleted by `removeConfigDir` on clear/close).
         * A CLI that saves a linked file by rename replaces the link: dsh does, so the first
         * in-session settings write turns `settings.yaml` into a local file.
         * Never include `fileName` itself: the generated file owns that name in the isolated
         * directory, and a link there would write THROUGH into the user's real file.
         * Consumed generically by custom-model-injection-apply.ts.
         */
        linkFromRealHome?: string[];
        /**
         * Which of `linkFromRealHome` are DIRECTORIES (`sessions`, `profiles`) rather than
         * files (`settings.yaml`). A missing directory target is created (mode 0700, what
         * dsh does itself on a first turn) before linking: linking a nonexistent directory
         * leaves a dangling symlink the CLI's own `mkdir` under it fails on with ENOENT on
         * EVERY turn. A missing FILE target is skipped instead of linked (dangling-file
         * links serve no purpose the CLI could not do itself). Must be a subset of
         * `linkFromRealHome`; entries absent from it are treated as files.
         * Consumed generically by custom-model-injection-apply.ts.
         */
        linkFromRealHomeDirs?: string[];
        /**
         * Fallback location of the CLI's real home, relative to the user's home directory
         * (deepseek's `.dsh`), used only when neither the session's own `dirEnvVar` override
         * nor the server's environment sets it. Required whenever `linkFromRealHome` is
         * declared, so no consumer has to hardcode a per-CLI default of its own.
         */
        realHomeFallback?: string;
      }
    | { kind: 'unsupported' };
}

// ---------------------------------------------------------------------------
// Location overlays (remote SSH / docker)
// ---------------------------------------------------------------------------

/** Docker credential seeding policy — which host dirs are copied or shared into a container. */
export interface CliCredStore {
  rel: string;
  shareDirs?: string[];
  shareFiles?: string[];
  seedFiles?: string[];
  seedWhole?: boolean;
}

export interface CliOverlays {
  /**
   * The remote/docker DEFAULT pane command: just the CLI invocation (e.g. `claude
   * --dangerously-skip-permissions`), independent of each location's own wrapping
   * (remote: login-shell `-c`; docker: `exec`). Absent `command` = the bare
   * `discovery.binaries[0]`. `disabled: true` = this location has no story for this CLI at
   * all (docker for `shell`) — distinct from "no override", which still gets a default.
   */
  remote?: { command?: string } | { disabled: true };
  /**
   * `rootCommand` is the same invocation for a container whose exec user is uid 0. Only
   * declare it when the normal `command` would be REFUSED as root: claude's carries
   * `--dangerously-skip-permissions`, which Claude Code rejects outright under root, and
   * the rejection is visible only inside the container, so the pane dies with no clue on
   * the outside. Codeman's own base image runs a non-root user and never selects this; an
   * ADOPTED container belongs to its owner and is frequently root. Absent = use `command`.
   */
  docker?: { command?: string; rootCommand?: string } | { disabled: true };
  /**
   * ⚠️ DECLARED-FOR-LATER, unlike `remote`/`docker` above, which are live.
   *
   * The Docker credential-seeding path still reads its own `CRED_STORES` table in
   * `docker-hosts.ts`, because this shape cannot yet express that table: it allows ONE store
   * per CLI, and the live table needs two for gemini (`.gemini` for the CLI's own auth plus
   * `.config/gcloud` for Vertex), while deepseek's entry here declares none at all even
   * though `.dsh` is seeded. Wiring it therefore means making this an ARRAY and correcting
   * those two entries — a change to credential seeding, which is both the highest-consequence
   * thing in this file to get wrong and the least covered by tests, since every docker IO
   * path is no-op'd under vitest. It belongs in its own change, measured against a real
   * container.
   */
  credStore?: CliCredStore;
}

// ---------------------------------------------------------------------------
// The entry
// ---------------------------------------------------------------------------

/**
 * ⚠️ DECLARED-FOR-LATER: fields no code reads yet.
 *
 * `accent`, `overlays.credStore`, `capabilities.echo`, `capabilities.keyboardAccessory` and
 * `capabilities.maxFrameBytes` all describe FRONTEND
 * behaviour, and most of the frontend is deliberately untouched by the change that introduced
 * this registry — `app.js`, `terminal-ui.js`, `styles.css` and friends keep their own
 * hand-authored per-CLI rules, and moving them is its own piece of work with its own way of
 * being verified (a mobile/browser suite the CI gate cannot see). `shortBadge` graduated out of
 * this list (docs/cli-enable-disable-plan.md, Phase 2): `GET /api/clis` reads it for the
 * CLI-management Settings list, and so did `capabilities.wheelForward`, which the browser's wheel
 * gate reads through `window.__codemanWheelForward`.
 *
 * They are declared now because each entry should describe its CLI completely, and because
 * transcribing them while the hand-written source is still on screen is when the values are
 * actually known. But an unread field is a promise, not a fact: nothing enforces that
 * `echo.policy` here matches `_updateLocalEchoState`'s fallthrough, or that `accent` matches
 * the gradient CSS paints. Treat every value in this group as TRANSCRIBED, not authoritative,
 * and re-measure against the frontend before wiring one up.
 *
 * The rest of the interface is live: something reads it, and `test/cli-registry-*.test.ts`
 * pins what it does with it.
 */
export interface CliEntry {
  id: CliId;
  label: string;
  /** Two-ish character tab badge, e.g. 'OC'. */
  shortBadge: string;
  /**
   * Single hex colour, measured from the CLI's actual `.btn-toolbar.btn-run.mode-<id>`
   * gradient in styles.css (see stock.ts's comment above `CLAUDE` for the exact
   * methodology). DECLARED-FOR-LATER (above) — no code reads this yet; styles.css's
   * gradients are still hand-authored per id, not derived from this field via any
   * CSS custom property. There is no `--cli-accent` variable in the codebase.
   */
  accent: string;
  enabled: boolean;
  /** Set by the loader from the shipped catalog; a user entry can never claim it. */
  stock: boolean;
  order: number;
  /** 'shell' unlocks the raw-shell code paths; everything else is an agent CLI. */
  kind: 'agent' | 'shell';
  discovery: CliDiscovery;
  launch: CliLaunch;
  env: CliEnv;
  capabilities: CliCapabilities;
  overlays: CliOverlays;
}

/**
 * The on-disk shape of ~/.codeman/clis.json — overrides and custom entries only, never the
 * full catalog. Small and hand-readable by design.
 *
 * ⚠️ READ-ONLY in this build. Nothing here writes this file: there is no settings UI and no
 * write API yet, so there is nothing to persist. That also means importing the registry
 * (and therefore `schemas.ts`, which validates against it) performs no filesystem writes —
 * an import side effect worth not having.
 */
export interface CliRegistryFile {
  schemaVersion: number;
  /**
   * Stock ids already introduced to this install — the ratchet that lets one file both gain
   * newly-shipped CLIs on upgrade AND remember that the user disabled one.
   *
   * Read and IGNORED here, and never written: the ratchet only earns its keep once a CLI
   * can be disabled, which needs the write API. Declared now purely so a file written by a
   * later version still loads cleanly under this one instead of failing `.strict()`.
   */
  seededStockIds?: string[];
  /** Keyed by id: a partial override of a stock entry, or a complete custom entry. */
  clis: Record<string, unknown>;
}
