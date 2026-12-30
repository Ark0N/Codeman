import { describe, expect, it } from 'vitest';
import { dropUnanchoredRows, maskSecrets, terminalExcerpt } from '../src/terminal-title-excerpt.js';

describe('terminal title excerpt', () => {
  it('keeps useful head and tail rows in order, with a bounded excerpt', () => {
    const rows = terminalExcerpt([
      '\x1b[32m$ npm run build\x1b[0m\r\n┌────┐\r\nCompiling\r\nCompiling\r\nalice@host:~/app$',
      Array.from({ length: 100 }, (_, i) => 'Compile source ' + i + ' ' + 'module '.repeat(65)).join('\n'),
      'Build complete',
    ]);
    expect(rows.slice(0, 2)).toEqual(['$ npm run build', 'Compiling']);
    expect(rows.at(-1)).toBe('Build complete');
    expect(rows.every((line) => line.length <= 300)).toBe(true);
    expect(rows.join('').length).toBeLessThanOrEqual(12_000);
  });

  it.each([80, 120])('masks a secret split at column %i, including an unlabeled fragment', (width) => {
    const prefix = '$ curl https://api.example.test/' + 'r'.repeat(width - 57) + ' -H "Authorization: ';
    const line = prefix + 'Basic am9obm55OnBhc3N3b3Jk suffix violet';
    const wrapped = line.slice(0, width) + '\n' + line.slice(width);
    const rows = terminalExcerpt([wrapped + '\n$ npm run build']).join('\n');
    expect(rows).toContain('[hidden]');
    expect(rows).not.toMatch(/am9o|OnBhc3|suffix violet/);
    expect(rows).toContain('$ npm run build');
  });

  it('masks a secret name split across bordered rows', () => {
    const rows = terminalExcerpt([
      '│ $ export ' + ' '.repeat(28) + 'MY_API_KE │\n│ Y=hiddenwordjoined │\n$ npm run build',
    ]).join('\n');
    expect(rows).toContain('[hidden]');
    expect(rows).not.toContain('hiddenwordjoined');
  });

  it.each([
    ['quoted -p', '$ mysql "-p" "soft lavender dusk" inventory'],
    ['quoted combined -p', "$ mysql '-psoft lavender dusk' inventory"],
    ['mysql options before -p', '$ mysql --port 3307 -h db-prod -psoft_lavender_dusk inventory'],
    ['sshpass -p', "$ sshpass -p 'soft lavender dusk' ssh host"],
    ['docker login -p', '$ docker login -u app -p "soft lavender dusk" registry.example.test'],
    ['docker login with attached -p', '$ docker login -psoft_lavender_dusk registry.example.test'],
    ['docker login --password', '$ docker login --password "soft lavender dusk" registry.example.test'],
    ['docker login --password=', '$ docker login --password=soft_lavender_dusk registry.example.test'],
    ['wrapped docker login -p', '$ docker login registry.example.test -p soft\nlavender dusk'],
    ['redis-cli -a', '$ redis-cli -h cache.example.test -a "soft lavender dusk" PING'],
    ['wrapped redis-cli -a', '$ redis-cli -h cache.example.test -a\nsoft lavender dusk PING'],
    ['vault login token', '$ vault login soft_lavender_dusk'],
    ['vault login with flags', '$ vault login -no-print "soft lavender dusk"'],
    ['ENCRYPTION_KEY assignment', '$ export ENCRYPTION_KEY="soft lavender dusk"'],
    ['DB_KEY assignment', 'DB_KEY=soft_lavender_dusk node server.js'],
    ['wrapped app key assignment', '$ export INVOICE_SIGNING_KEY=soft\nlavender dusk'],
    ['curl quoted basic auth', '$ curl -u user:"soft lavender dusk" https://example.test'],
    ['entire named value', '$ export DB_PASSWORD=soft lavender dusk'],
    ['assigned JSON value', '{"api_key":"soft lavender dusk"}'],
    ['password input', 'Password:\nsoft lavender dusk'],
  ])('masks %s', (_, text) => {
    const masked = maskSecrets(text);
    expect(masked).toContain('[hidden]');
    expect(masked).not.toMatch(/soft|lavender|dusk/);
  });

  it('scans a new command immediately after a bare Password prompt', () => {
    const masked = maskSecrets('Password:\n(venv) dev@host:~/app$ export PGPASSWORD="badger velvet"\n$ npm run build');
    expect(masked).toContain('Password:\n(venv) dev@host:~/app$ export PGPASSWORD=');
    expect(masked).not.toContain('badger velvet');
    expect(masked).toContain('$ npm run build');
  });

  it.each([
    ['attached -u', '-ubob:password'],
    ['attached double-quoted -u', '-u"bob:password"'],
    ['attached single-quoted -u', "-u'bob:password'"],
    ['space after -u', '-u bob:password'],
    ['space after --user', '--user bob:password'],
    ['equals after --user', '--user=bob:password'],
    ['quoted value after --user=', '--user="bob:password with spaces"'],
  ])('masks curl basic auth with %s', (_, auth) => {
    const masked = maskSecrets('$ curl ' + auth + ' https://example.com');
    expect(masked).toContain('bob:[hidden]');
    expect(masked).not.toMatch(/password|with spaces/);
  });

  it.each([
    ['bullet and tree branch', '\u2022 You ran cat fake.pgpass', '  \u2514 ', '\u203a Check the build'],
    ['indented bullet', '  \u2022 You ran cat fake.pgpass', '', '\u2022 Build finished'],
    ['plain header', 'You ran cat fake.pgpass', '', '\u203a Check the build'],
  ])('masks multiline You ran output with %s', (_, header, margin, next) => {
    const text = [
      header,
      margin + 'server:5432:billing:bob:silk meadow violet',
      '    linen cloud amber',
      '  \u2514 \u2022 printed data',
      next,
      'Compiling invoice templates',
    ].join('\n');
    const masked = maskSecrets(text);
    expect(masked).toContain('[hidden]');
    expect(masked).not.toMatch(/silk meadow violet|linen cloud amber|printed data/);
    expect(masked).toContain(next + '\nCompiling invoice templates');
  });

  it.each([
    ['chevron', '\u203a', ' '],
    ['heavy chevron', '\u276f', '\t'],
    ['greater-than sign', '>', ' '],
    ['chevron without a space', '\u203a', ''],
  ])('masks agent bang command output after a %s', (_, glyph, space) => {
    const next = glyph + ' Check the build\nCompiling invoice templates';
    const text = glyph + space + '!cat fake.pgpass\n  \u2514 server:5432:billing:bob:silk meadow violet\n' + next;
    const masked = maskSecrets(text);
    expect(masked).toContain('[hidden]');
    expect(masked).not.toContain('silk meadow violet');
    expect(masked).toContain(next);
  });

  it.each([
    ['(venv) dev@host:~/app$', '(venv) dev@host:~/app$'],
    ['[dev@host repo]#', '[dev@host repo]#'],
    ['~/repo %', '~/repo %'],
    ['12:04 ~/repo $', '12:15 ~/repo $'],
    ['❯', '❯'],
    ['\u203a', '\u203a'],
  ])('masks printed secrets until the %s prompt returns', (prompt, returned) => {
    const text = [
      prompt + ' ssh db "cat ~/.pgpass"',
      'plain violet value',
      '$ printed data rather than the prompt',
      ...Array.from({ length: 55 }, (_, i) => 'sensitive printed row ' + i),
      returned + ' npm run build',
      'Compiling invoice templates',
    ];
    // A bare dollar line is indistinguishable from a bare dollar prompt. These
    // cases use other prompt shapes to exercise the return signature.
    const masked = maskSecrets(text.join('\n'));
    expect(masked).not.toMatch(/plain violet value|printed data|sensitive printed row/);
    expect(masked).toContain('npm run build');
    expect(masked).toContain('Compiling invoice templates');
  });

  it('masks private keys even when an opening or closing marker is absent', () => {
    const secretRow = 'syntheticprivatekeybase64material';
    for (const text of [
      '-----BEGIN OPENSSH PRIVATE KEY-----\n' + secretRow,
      secretRow + '\n-----END OPENSSH PRIVATE KEY-----',
    ]) {
      const masked = maskSecrets(text);
      expect(masked).toContain('[hidden]');
      expect(masked).not.toContain(secretRow);
    }
  });

  it.each(['[bob@h a]$', 'bash-5.2$', '(venv) user@host:~$', '~/app %', 'user@host:~$', '$', '>', '❯'])(
    'uses %s to recover from a clipped capture and to end a wrapped secret',
    (prompt) => {
      const build = `${prompt} npm run build\nCompiling`;
      const clipped = `orphan secret row\nflattened data > more secret output\n${build}`;
      expect(dropUnanchoredRows(clipped)).toBe(build);
      expect(terminalExcerpt([dropUnanchoredRows(clipped)])).toEqual(build.split('\n'));
      expect(maskSecrets(`$ export DB_PASSWORD=uncommonly long secret\n${build}`)).toBe(
        `$ export DB_PASSWORD=[hidden]\n${build}`
      );
    }
  );

  it('drops all clipped output when no prompt is recognizable', () => {
    expect(dropUnanchoredRows('orphan secret row\nmore secret output > remaining rows')).toBe('');
  });

  it('keeps clipped output discarded through Codex bullets until a prompt', () => {
    const prompt = '\u203a!ls -la\ninvoice.csv';
    const clipped = 'orphan secret row\n\u2022 You ran npm test\n\u2022 Finished\nremaining output';
    expect(dropUnanchoredRows(clipped)).toBe('');
    expect(dropUnanchoredRows(clipped + '\n' + prompt)).toBe(prompt);
  });

  it('keeps benign You ran and bang command output and basic auth lookalikes', () => {
    const text = [
      '\u2022 You ran npm test',
      '  \u2514 All invoice tests passed',
      '\u203a !ls -la',
      'invoice.csv',
      '$ curl -u bob --url https://example.com',
      '$ curl -ubob https://example.com',
      '$ curl --user=bob https://example.com',
      '$ command -unit: test -use: sample',
    ].join('\n');
    expect(maskSecrets(text)).toBe(text);
  });

  it('keeps normal prose, commands, paths, and log lines', () => {
    const text = [
      '❯ Explain why the command to print the token is disabled',
      'You can rotate the service credential in the settings page.',
      '$ mysql --port 3307 -h db-prod -u readonly',
      '$ docker login --password-stdin registry.example.test',
      '$ redis-cli -h cache.example.test PING',
      '$ vault login -method=oidc',
      'Run vault login to authenticate before deploying.',
      'The DB_KEY setting controls where the database key is read.',
      'The output map uses sort_key=created_at in this example.',
      '$ ssh app@example.test',
      '$ git checkout fix/NormalizeInvoices_v2',
      'INFO invoice-worker: built 42 rows',
      'src/server/invoice-routing.ts:174: buildInvoice()',
    ].join('\n');
    expect(maskSecrets(text)).toBe(text);
  });
});
