import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertSandboxedHome, isUnderTestHome } from '../mocks/test-helpers.js';
import { createRouteTestHarness } from './_route-test-utils.js';
import { registerCliRegistryRoutes } from '../../src/web/routes/cli-registry-routes.js';
import { SETTINGS_PATH } from '../../src/web/route-helpers.js';
import { getCli, registryFilePath, reloadCliRegistry } from '../../src/config/cli-registry/registry.js';
import { CliEntrySchema } from '../../src/config/cli-registry/schema.js';
import type { ArgSpec, CliEntry } from '../../src/config/cli-registry/types.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';

type StoredEntry = Omit<CliEntry, 'id' | 'stock'>;

const id = 'test-keep-fields';
const originalArgv = ['orchard-runner', '--quiet', 'harvest'];
const form = {
  label: 'Updated CLI',
  shortBadge: 'UP',
  binaries: ['updated-cli', 'updated-cli-alt'],
  argv: ['updated-cli', '--model', 'large', '--verbose'],
};
const variants = [
  { id: 'default', args: [{ lit: 'updated-cli' }, { lit: '--model' }, { lit: 'large' }, { lit: '--verbose' }] },
];

// Fixture wiring: in production server.ts's preSerialization hook maps an error envelope to its
// HTTP status; the route harness does not install it, so mirror that mapping here.
function registerWithEnvelopeStatus(app: FastifyInstance): void {
  app.addHook('preSerialization', (_req, reply, payload: unknown, done) => {
    const p = payload as { success?: unknown; errorCode?: unknown } | null;
    if (p?.success === false && reply.statusCode === 200 && typeof p.errorCode === 'string') {
      reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
    }
    done(null, payload);
  });
  registerCliRegistryRoutes(app);
}

function enableCliManagement(): void {
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify({ cliManagementEnabled: true }));
}

function readEntry(): StoredEntry {
  return JSON.parse(readFileSync(registryFilePath(), 'utf-8')).clis[id];
}

function handEdit(entry: unknown): void {
  writeFileSync(registryFilePath(), JSON.stringify({ schemaVersion: 1, clis: { [id]: entry } }, null, 2) + '\n', {
    mode: 0o600,
  });
  chmodSync(registryFilePath(), 0o600);
}

function assertLoads(entry: StoredEntry): void {
  reloadCliRegistry();
  expect(getCli(id)).toEqual({ ...entry, id, stock: false });
}

function mergeFormFields(before: StoredEntry, enabled = before.enabled): StoredEntry {
  return {
    ...before,
    label: form.label,
    shortBadge: form.shortBadge,
    enabled,
    discovery: { ...before.discovery, binaries: form.binaries },
  };
}

function expectedUpdate(before: StoredEntry, enabled = before.enabled): StoredEntry {
  return { ...mergeFormFields(before, enabled), launch: { ...before.launch, variants } };
}

function assertUpdated(expected: StoredEntry): void {
  const stored = readEntry();
  expect.soft(stored).toEqual(expected);
  expect.soft(stored).not.toHaveProperty('id');
  expect.soft(stored).not.toHaveProperty('stock');
  // No explicit reload: a successful PUT must refresh the registry itself.
  expect.soft(getCli(id)).toEqual({ ...expected, id, stock: false });
}

describe('PUT /api/clis/custom/:id preserves fields outside the Settings form', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    assertSandboxedHome();
    expect(isUnderTestHome(registryFilePath())).toBe(true);
    expect(isUnderTestHome(SETTINGS_PATH)).toBe(true);
    rmSync(registryFilePath(), { force: true });
    reloadCliRegistry();
    enableCliManagement();
    ({ app } = await createRouteTestHarness(registerWithEnvelopeStatus));
    const create = await app.inject({
      method: 'POST',
      url: '/api/clis',
      payload: { id, label: 'Original CLI', shortBadge: 'OR', binaries: ['original-cli'], argv: originalArgv },
    });
    expect(create.statusCode).toBe(200);
    expect(create.json()).toEqual({ success: true, data: { id } });
  });

  afterEach(async () => {
    await app?.close();
    const path = registryFilePath();
    if (isUnderTestHome(path)) {
      rmSync(path, { force: true });
      reloadCliRegistry();
    }
    if (isUnderTestHome(SETTINGS_PATH)) rmSync(SETTINGS_PATH, { force: true });
  });

  it('POST still creates a new entry with the form defaults', () => {
    const stored = readEntry();
    expect(stored.label).toBe('Original CLI');
    expect(stored.shortBadge).toBe('OR');
    expect(stored.enabled).toBe(true);
    expect(stored.discovery.binaries).toEqual(['original-cli']);
    expect(stored.launch.variants).toEqual([
      { id: 'default', args: [{ lit: 'orchard-runner' }, { lit: '--quiet' }, { lit: 'harvest' }] },
    ]);
    expect(stored.accent).toBe('#6b7280');
    expect(stored.capabilities.altScreen).toBe('strip-mux-only');
    expect(stored.capabilities.wheelForward).toEqual({ mode: 'never' });
    expect(stored).not.toHaveProperty('id');
    expect(stored).not.toHaveProperty('stock');
    expect(getCli(id)).toEqual({ ...stored, id, stock: false });
  });

  it('keeps hand-set altScreen and wheelForward capabilities', async () => {
    const before = readEntry();
    before.capabilities.altScreen = 'strip-mux-and-mouse';
    before.capabilities.wheelForward = { mode: 'always' };
    handEdit(before);
    assertLoads(before);

    const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload: form });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, data: { id } });
    assertUpdated(expectedUpdate(before));
  });

  it('replaces form fields and whole arrays while preserving all other stored fields', async () => {
    const before = readEntry();
    before.accent = '#123abc';
    before.order = 37;
    before.kind = 'shell';
    before.discovery.binaries = ['old-cli', 'old-cli-alt', 'old-cli-third'];
    before.discovery.searchDirs = ['/opt/hand-cli/bin', '/srv/hand-cli/bin'];
    before.discovery.install = {
      command: { linux: 'npm install -g hand-cli', darwin: 'brew install hand-cli' },
      npmPackage: 'hand-cli',
      docsUrl: 'https://example.com/hand-cli',
    };
    before.launch.chain = 'fallback';
    before.launch.variants = [{ id: 'primary', args: [{ lit: 'old-cli' }, { lit: '--old' }] }];
    before.env = {
      exports: [
        { name: 'COLORTERM', value: 'truecolor' },
        { name: 'HAND_CLI_THEME', value: 'dark' },
      ],
      unset: ['NO_COLOR', 'OLD_THEME'],
      tmuxSetenvKeys: ['HAND_CLI_THEME'],
      dockerExecEnvNames: ['HAND_CLI_THEME'],
      allowedPrefixes: ['HAND_CLI_'],
      allowedKeys: ['COLORTERM'],
    };
    before.overlays = {
      remote: { command: 'hand-cli --remote', rootCommand: 'hand-cli --root' },
      docker: { disabled: true },
      credStore: { rel: '.hand-cli', shareFiles: ['config.json'], shareDirs: ['profiles'] },
    };
    handEdit(before);
    assertLoads(before);

    const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload: form });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, data: { id } });
    assertUpdated(expectedUpdate(before));
  });

  it.each([
    { name: 'absent enabled keeps false', stored: false, sent: undefined, expected: false },
    { name: 'absent enabled keeps true', stored: true, sent: undefined, expected: true },
    { name: 'explicit enabled true turns it on', stored: false, sent: true, expected: true },
    { name: 'explicit enabled false turns it off', stored: true, sent: false, expected: false },
  ])('$name', async ({ stored, sent, expected }) => {
    const before = readEntry();
    before.enabled = stored;
    handEdit(before);
    assertLoads(before);

    const response = await app.inject({
      method: 'PUT',
      url: `/api/clis/custom/${id}`,
      payload: sent === undefined ? form : { ...form, enabled: sent },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, data: { id } });
    assertUpdated(expectedUpdate(before, expected));
  });

  it('preserves a hand edit made after the registry was memoized without a reload', async () => {
    const original = readEntry();
    assertLoads(original);
    const before = structuredClone(original);
    before.accent = '#abcdef';
    before.enabled = false;
    before.discovery.searchDirs = ['/opt/recent-edit/bin'];
    before.launch.chain = 'fallback';
    before.capabilities.altScreen = 'strip-mux-and-mouse';
    before.capabilities.wheelForward = { mode: 'always' };
    handEdit(before);
    expect(readEntry()).toEqual(before);
    // Intentionally no reload between the hand edit and PUT.
    expect(getCli(id)).toEqual({ ...original, id, stock: false });

    const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload: form });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, data: { id } });
    assertUpdated(expectedUpdate(before));
  });

  it('repairs invalid stored form fields with the submitted values', async () => {
    const before = readEntry();
    handEdit({
      ...before,
      label: '',
      shortBadge: 'too-long',
      enabled: 'no',
      discovery: { ...before.discovery, binaries: ['two words'] },
    });

    const response = await app.inject({
      method: 'PUT',
      url: `/api/clis/custom/${id}`,
      payload: { ...form, enabled: false },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, data: { id } });
    assertUpdated(expectedUpdate(before, false));
  });

  async function assertInvalidEntry(paths?: string[], enabled?: boolean, literalError?: string): Promise<void> {
    const merged = { ...mergeFormFields(readEntry(), enabled), id, stock: false };
    const parsed = CliEntrySchema.safeParse(merged);
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error('Expected an invalid stored entry');
    if (paths) expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toEqual(paths);
    const issues = parsed.error.issues
      .map(({ path, message }) => (path.length ? `${path.join('.')}: ${message}` : message))
      .join('; ');
    const expectedError =
      `"${id}" was not saved because its entry in clis.json is not valid: ${issues}. ` +
      'Correct it there, since this form does not show every field';
    if (literalError !== undefined) expect.soft(expectedError).toBe(literalError);
    const bytesBefore = readFileSync(registryFilePath());

    const payload = enabled === undefined ? form : { ...form, enabled };
    const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload });

    expect.soft(response.statusCode).toBe(400);
    expect.soft(readFileSync(registryFilePath())).toEqual(bytesBefore);
    const body = response.json();
    expect(body).toEqual({
      success: false,
      error: literalError ?? expectedError,
      errorCode: 'INVALID_INPUT',
    });
    expect.soft(body.error).not.toContain('[{');
    expect.soft(body.error).not.toMatch(/[\r\n]/);
  }

  it.each([
    {
      name: 'an unknown top-level altScreen alone',
      fields: {},
      paths: [''],
      error:
        '"test-keep-fields" was not saved because its entry in clis.json is not valid: ' +
        'Unrecognized key: "altScreen". Correct it there, since this form does not show every field',
    },
    {
      name: 'an invalid capabilities.altScreen followed by an unknown top-level altScreen',
      fields: { altScreen: 'invalid-screen-mode' },
      paths: ['capabilities.altScreen', ''],
      error:
        '"test-keep-fields" was not saved because its entry in clis.json is not valid: ' +
        'capabilities.altScreen: Invalid option: expected one of ' +
        '"strip-full"|"strip-mux-only"|"strip-mux-and-mouse"|"preserve"; ' +
        'Unrecognized key: "altScreen". Correct it there, since this form does not show every field',
    },
  ])('reports $name without changing the file', async ({ fields, paths, error }) => {
    const before = readEntry();
    handEdit({ ...before, altScreen: 'strip-mux-and-mouse', capabilities: { ...before.capabilities, ...fields } });
    await assertInvalidEntry(paths, undefined, error);
  });

  it.each([
    {
      name: 'altScreen',
      fields: { altScreen: 'invalid-screen-mode' },
      paths: ['capabilities.altScreen'],
    },
    {
      name: 'altScreen and wheelForward',
      fields: { altScreen: 'invalid-screen-mode', wheelForward: { mode: 'nope' } },
      paths: ['capabilities.altScreen', 'capabilities.wheelForward.mode'],
    },
  ])('reports all issues for invalid stored $name without changing the file', async ({ fields, paths }) => {
    const before = readEntry();
    handEdit({ ...before, capabilities: { ...before.capabilities, ...fields } });
    await assertInvalidEntry(paths);
  });

  it('reports invalid stored enabled when omitted even for a valid launch with several variants', async () => {
    const before = readEntry();
    before.launch.variants.push({ id: 'backup', args: [{ lit: 'backup-cli' }] });
    handEdit({ ...before, enabled: 'no' });
    await assertInvalidEntry(['enabled']);
  });

  it('reports both invalid launch and altScreen after merging the submitted enabled value', async () => {
    const before = readEntry();
    handEdit({
      ...before,
      enabled: 'no',
      launch: { ...before.launch, variants: [{ id: 'primary', args: [{ lit: 'probe-cli' }, null] }] },
      capabilities: { ...before.capabilities, altScreen: 'invalid-screen-mode' },
    });
    await assertInvalidEntry(['launch.variants.0.args.1', 'capabilities.altScreen'], false);
  });

  describe('stored launches and plain argv', () => {
    const literals = Array.from({ length: 16 }, (_, i) => ({ lit: `word-${i}` }));
    const flagsWithValues = Array.from({ length: 8 }, (_, i) => ({ flag: `--option-${i}`, value: `value-${i}` }));
    const launchError = {
      success: false,
      error:
        `The launch of "${id}" was written in clis.json with more than this form can show (launch params, ` +
        'a flag fed by a param, a quote style, a condition, several variants, more than 16 words, or a word over ' +
        '256 characters); edit it there, since this form would drop it',
      errorCode: 'INVALID_INPUT',
    };

    async function assertLaunchRejected(payload: typeof form & { enabled?: boolean } = form): Promise<void> {
      const textBefore = readFileSync(registryFilePath(), 'utf-8');
      const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload });

      expect.soft(response.statusCode).toBe(400);
      expect.soft(response.json()).toEqual(launchError);
      expect.soft(readFileSync(registryFilePath(), 'utf-8')).toBe(textBefore);
    }

    it.each<{ name: string; args: ArgSpec[] }>([
      { name: 'zero args', args: [] },
      { name: 'a bare flag arg', args: [{ lit: 'original-cli' }, { flag: '--verbose' }] },
      { name: 'a flag with a fixed value', args: [{ flag: '--model', value: 'small' }] },
      {
        name: 'mixed literals, bare flags and flags with values',
        args: [{ lit: 'probe-cli' }, { flag: '-v' }, { flag: '--dir', value: '/srv/app' }, { lit: 'start' }],
      },
      { name: '16 literal words', args: literals },
      { name: '16 words from flags with values', args: flagsWithValues },
      { name: '16 words ending in a bare flag', args: [...literals.slice(0, 15), { flag: '-v' }] },
      {
        name: '256-character words',
        args: [{ lit: 'a'.repeat(256) }, { flag: '--' + 'b'.repeat(254), value: 'c'.repeat(256) }],
      },
    ])('replaces $name with the submitted literal argv', async ({ args }) => {
      const before = readEntry();
      before.launch.variants = [{ id: 'primary', args }];
      handEdit(before);
      assertLoads(before);

      const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload: form });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true, data: { id } });
      assertUpdated(expectedUpdate(before));
    });

    it.each<{ name: string; args: ArgSpec[] }>([
      {
        name: 'a fixed flag value with an explicit quote style',
        args: [{ lit: 'probe-cli' }, { flag: '--model', value: 'small', quote: 'auto' }],
      },
      {
        name: 'a conditional bare flag',
        args: [{ lit: 'probe-cli' }, { flag: '--verbose', when: { param: 'model', state: 'unset' } }],
      },
      {
        name: 'a conditional flag with a fixed value',
        args: [{ lit: 'probe-cli' }, { flag: '--dir', value: '/srv/app', when: { param: 'model', state: 'unset' } }],
      },
      { name: '17 literal words', args: [...literals, { lit: 'end' }] },
      { name: '17 words from a literal and eight flags with values', args: [{ lit: 'probe-cli' }, ...flagsWithValues] },
      { name: '17 words ending in a bare flag', args: [...literals, { flag: '-v' }] },
      { name: 'a 257-character flag', args: [{ flag: '--' + 'x'.repeat(255) }] },
    ])('rejects $name without changing the file', async ({ args }) => {
      const before = readEntry();
      before.launch.variants[0].args = args;
      handEdit(before);
      assertLoads(before);
      await assertLaunchRejected();
    });

    it.each<{ name: string; edit: (entry: StoredEntry) => void }>([
      {
        name: 'launch params with an unchanged literal variant',
        edit: (entry) => {
          entry.launch.params = { verbose: { type: 'bool' } };
        },
      },
      {
        name: 'a flag fed by a declared model param',
        edit: (entry) => {
          entry.launch.params = { model: { type: 'enum', values: ['small', 'large'] } };
          entry.launch.variants[0].args.push({ flag: '--model', valueFrom: 'model' });
        },
      },
      {
        name: 'a conditional variant',
        edit: (entry) => {
          entry.launch.variants[0].when = { param: 'model', state: 'unset' };
        },
      },
      {
        name: 'a conditional literal arg',
        edit: (entry) => {
          entry.launch.variants[0].args.push({ lit: '--verbose', when: { param: 'model', state: 'unset' } });
        },
      },
      {
        name: 'two bare-literal variants',
        edit: (entry) => {
          entry.launch.variants.push({ id: 'backup', args: [{ lit: 'backup-cli' }] });
        },
      },
    ])('rejects $name without changing the file', async ({ edit }) => {
      const before = readEntry();
      edit(before);
      handEdit(before);
      assertLoads(before);
      await assertLaunchRejected();
    });

    it.each([
      { name: 'missing launch', launch: undefined },
      { name: 'string variants', launch: { params: {}, variants: 'x' } },
      { name: 'no variants', launch: { params: {}, variants: [] } },
      { name: 'a null variant', launch: { params: {}, variants: [null] } },
      {
        name: 'a variant with a misspelled whenn key',
        launch: { params: {}, variants: [{ id: 'primary', args: [], whenn: { param: 'model', state: 'unset' } }] },
      },
      { name: 'a variant without id', launch: { params: {}, variants: [{ args: [] }] } },
      { name: 'a variant without args', launch: { params: {}, variants: [{ id: 'primary' }] } },
    ])('reports $name as invalid without changing the file', async ({ launch }) => {
      handEdit({ ...readEntry(), launch });
      await assertInvalidEntry();
    });

    it.each([
      { name: 'string args', args: 'probe-cli' },
      { name: 'a null arg', args: [null] },
      { name: 'an empty arg object', args: [{}] },
      { name: 'an extra key on a literal', args: [{ lit: 'probe-cli', extra: false }] },
      { name: 'a flag fed by an undeclared param', args: [{ flag: '--model', valueFrom: 'model' }] },
      { name: 'a positional value from an undeclared param', args: [{ valueFrom: 'model' }] },
      { name: 'an empty literal', args: [{ lit: '' }] },
      { name: 'a literal containing a space', args: [{ lit: 'two words' }] },
      { name: 'a 257-character literal', args: [{ lit: 'x'.repeat(257) }] },
      { name: 'a non-flag word as a flag', args: [{ flag: 'verbose' }] },
      { name: 'a flag containing an underscore', args: [{ flag: '--bad_flag' }] },
      { name: 'a non-word flag value', args: [{ flag: '--model', value: 'two words' }] },
      { name: 'a 257-character flag value', args: [{ flag: '--model', value: 'x'.repeat(257) }] },
    ])('reports $name as invalid without changing the file', async ({ args }) => {
      const before = readEntry();
      handEdit({ ...before, launch: { ...before.launch, variants: [{ id: 'default', args }] } });
      await assertInvalidEntry();
    });

    it('rejects a non-form launch added after memoization even when argv is unchanged', async () => {
      const original = readEntry();
      const before = structuredClone(original);
      before.launch.variants[0].when = { param: 'model', state: 'unset' };
      handEdit(before);
      assertLoads(before);
      handEdit(original);
      assertLoads(original);
      handEdit(before);
      expect(getCli(id)).toEqual({ ...original, id, stock: false });
      await assertLaunchRejected({ ...form, argv: originalArgv, enabled: true });
    });

    it.each<{ name: string; launch: Partial<StoredEntry['launch']> }>([
      { name: 'chain first', launch: { chain: 'first' } },
      { name: 'flag resumeAppend', launch: { resumeAppend: { style: 'flag', flag: '--resume' } } },
      { name: 'positional resumeAppend', launch: { resumeAppend: { style: 'positional', token: 'resume' } } },
    ])('preserves $name on a form-shaped launch', async ({ launch }) => {
      const before = readEntry();
      Object.assign(before.launch, launch);
      handEdit(before);
      assertLoads(before);

      const response = await app.inject({ method: 'PUT', url: `/api/clis/custom/${id}`, payload: form });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true, data: { id } });
      assertUpdated(expectedUpdate(before));
    });
  });

  describe('keeps custom shell entries enabled', () => {
    it('refuses enabled false for a shell without changing the file', async () => {
      const before = readEntry();
      before.kind = 'shell';
      before.enabled = true;
      handEdit(before);
      assertLoads(before);
      const textBefore = readFileSync(registryFilePath(), 'utf-8');

      const response = await app.inject({
        method: 'PUT',
        url: `/api/clis/custom/${id}`,
        payload: { ...form, enabled: false },
      });

      expect.soft(response.statusCode).toBe(400);
      expect.soft(response.json()).toEqual({
        success: false,
        error: `"${id}" cannot be disabled`,
        errorCode: 'INVALID_INPUT',
      });
      expect.soft(readFileSync(registryFilePath(), 'utf-8')).toBe(textBefore);
    });

    it.each<{ name: string; kind: StoredEntry['kind']; enabled?: boolean; expected: boolean }>([
      { name: 'shell with enabled omitted', kind: 'shell', expected: true },
      { name: 'shell with enabled true', kind: 'shell', enabled: true, expected: true },
      { name: 'agent with enabled false', kind: 'agent', enabled: false, expected: false },
    ])('allows $name and preserves the other fields', async ({ kind, enabled, expected }) => {
      const before = readEntry();
      before.kind = kind;
      before.enabled = true;
      handEdit(before);
      assertLoads(before);

      const response = await app.inject({
        method: 'PUT',
        url: `/api/clis/custom/${id}`,
        payload: enabled === undefined ? form : { ...form, enabled },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ success: true, data: { id } });
      assertUpdated(expectedUpdate(before, expected));
    });
  });
});
