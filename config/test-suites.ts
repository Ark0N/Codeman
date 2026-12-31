/**
 * The test suites that `npm test` deliberately does NOT run, in one place.
 *
 * Why this file exists: the exclusion list used to live only in
 * config/vitest.ci.config.ts, as literals. Anything excluded there was
 * therefore reachable only by running the everything-config by hand and reading
 * past its failures — and a newly excluded file was reachable by nothing at
 * all, silently, because nothing pointed at it. Both configs now derive their
 * globs from the arrays below, so adding a suite here puts it in exactly one
 * runner and takes it out of exactly one gate.
 *
 * Adding a new test that cannot run in CI: put its glob in the array that
 * describes WHY it cannot, not in whichever one is shortest.
 */

/**
 * Playwright-driven: needs chromium and, in most cases, a live Codeman server
 * on a real port. Deterministic where the environment provides both, which is
 * why these are a runnable suite (`npm run test:browser`) rather than skipped.
 */
export const BROWSER_TEST_GLOBS = [
  'test/custom-model-launch.browser.test.ts',
  'test/wrapped-file-paths.browser.test.ts',
  'test/command-palette-agent-arrows.browser.test.ts',
  'test/voice-input.browser.test.ts',
  'test/tmux-capture-sgr.browser.test.ts',
  'test/tab-rail-resize.browser.test.ts',
  'test/tab-activation.browser.test.ts',
  'test/tab-layout-editing.browser.test.ts',
  'test/tab-rail-search.browser.test.ts',
  'test/tab-focus.browser.test.ts',
  'test/dialog-focus-return.browser.test.ts',
  'test/session-sidebar-ux.browser.test.ts',
  'test/header-divider.browser.test.ts',
  'test/tab-strip-corner.browser.test.ts',
  'test/strip-retitle.browser.test.ts',
  'test/header-host-sensors.browser.test.ts',
  'test/session-options-responsive.browser.test.ts',
  'test/inline-rename.test.ts',
  'test/opencode-resize.test.ts',
  'test/webgl-fallback.test.ts',
  'test/terminal-copy-shortcut.test.ts',
  'test/terminal-keycode229-recovery.browser.test.ts',
  'test/ios-native-input.browser.test.ts',
  'test/capture-load-window.browser.test.ts',
  'test/history-gap-repair.browser.test.ts',
  'test/capture-geometry-retry.browser.test.ts',
  'test/codex-predictive-echo.test.ts', // also needs a real codex binary
  'test/split-pane-terminal.browser.test.ts',
  'test/terminal-tile-scroll.browser.test.ts',
  'test/codex-wheel-routing.browser.test.ts',
  'test/terminal-touch-paging.browser.test.ts',
  'test/shift-enter-keypress.browser.test.ts',
  'test/key-tester.browser.test.ts',
  'test/webhook-settings.browser.test.ts',
  'test/case-custom-path.browser.test.ts',
  'test/doctor-settings.browser.test.ts',
  'test/git-status.browser.test.ts',
  'test/edit-history.browser.test.ts',
  'test/sync-case-state.browser.test.ts',
  'test/split-pane-orchestration.browser.test.ts',
  'test/split-pane-auto-collapse.browser.test.ts',
  'test/spreadsheet-preview.browser.test.ts',
  'test/mobile-ime-preview.browser.test.ts',
  'test/run-mode-menu-scroll.browser.test.ts',
  'test/markdown-anchor-links.browser.test.ts',
  'test/fullscreen-tab-switch-capture.browser.test.ts',
  'test/terminal-touch-swipe-axis.browser.test.ts',
  'test/phone-press-feedback.browser.test.ts',
  'test/desktop-connect-page.browser.test.ts', // no server: the page is served by request interception
  'test/desktop-tabs-pages.browser.test.ts', // no server: the pages are served by request interception
  'test/local-model-ui.browser.test.ts',
  'test/home-breakpoint-swap.browser.test.ts',
  'test/log-viewer-reconnect.browser.test.ts',
  'test/terminal-osc8-links.browser.test.ts',
  'test/popout-desktop-link.browser.test.ts',
  'test/file-preview-tab.browser.test.ts',
  'test/popup-close.browser.test.ts',
  'test/cjk-terminal-paste.browser.test.ts',
];

/**
 * Wall-clock benchmarks. They assert on durations, so a loaded shared runner
 * fails them for reasons that have nothing to do with the diff under test.
 */
export const PERF_TEST_GLOBS = ['test/perf-*.test.ts'];

/**
 * Browser + visual regression: chromium AND environment-specific PNG baselines
 * that are generated per machine. Has its own config
 * (test/mobile/vitest.config.ts) because it needs serial execution, a longer
 * timeout and the `pretest:mobile` vendor step — run it with
 * `npm run test:mobile`, not through the configs here.
 */
export const MOBILE_TEST_GLOBS = ['test/mobile/**'];

/** Everything `npm test` skips. */
export const NON_CI_TEST_GLOBS = [...MOBILE_TEST_GLOBS, ...PERF_TEST_GLOBS, ...BROWSER_TEST_GLOBS];
