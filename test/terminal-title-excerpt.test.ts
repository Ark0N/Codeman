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

  it('drops potentially orphaned secret output at the start of a clipped capture', () => {
    expect(dropUnanchoredRows('orphan secret row\nmore output\n$ npm run build\nCompiling')).toBe(
      '$ npm run build\nCompiling'
    );
    expect(dropUnanchoredRows('orphan secret row\nother orphan secret')).toBe('');
  });

  it('keeps normal prose, commands, paths, and log lines', () => {
    const text = [
      '❯ Explain why the command to print the token is disabled',
      'You can rotate the service credential in the settings page.',
      '$ mysql --port 3307 -h db-prod -u readonly',
      '$ ssh app@example.test',
      '$ git checkout fix/NormalizeInvoices_v2',
      'INFO invoice-worker: built 42 rows',
      'src/server/invoice-routing.ts:174: buildInvoice()',
    ].join('\n');
    expect(maskSecrets(text)).toBe(text);
  });
});
