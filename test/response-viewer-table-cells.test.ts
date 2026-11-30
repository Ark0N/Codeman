/**
 * @fileoverview Table columns in rendered markdown never shrink below a readable width
 * (src/web/public/styles.css).
 *
 * Rendered markdown sets `overflow-wrap: anywhere` so that a long path in prose wraps, and
 * table cells inherited it. `anywhere` also counts every letter as a break point when the
 * browser computes a cell's minimum width, and the header cells never wrap. In a table
 * whose headers filled the width, the column under an empty header shrank to one letter per
 * line. Cells now use `break-word`, so a column is never narrower than its longest word.
 *
 * A linkified path (`a.rv-path`) keeps `word-break: break-all`, which has the same effect on
 * its column, so a cell that holds one gets a minimum width.
 *
 * jsdom has no layout, so this pins the declarations. Firefox and Chromium were measured
 * when the change was made, on a 390 px view: the label column went from one letter per
 * line to whole words, a path column from 48 px to 83 px, and a `#` column kept its 32 px.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const publicCss = (name: string) =>
  readFileSync(resolve(import.meta.dirname, '../src/web/public', name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every rule whose selector list contains `selector`, in cascade order across both sheets. */
function rulesFor(selector: string): string[] {
  const bodies: string[] = [];
  for (const css of [publicCss('styles.css'), publicCss('mobile.css')]) {
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (match[1].split(',').some((s) => s.trim() === selector)) bodies.push(match[2]);
    }
  }
  return bodies;
}

/** The value the last rule naming `selector` gives `property`, or undefined. */
function lastValue(selector: string, property: string): string | undefined {
  let value: string | undefined;
  for (const body of rulesFor(selector)) {
    for (const decl of body.split(';')) {
      const [name, ...rest] = decl.split(':');
      if (name.trim() === property) value = rest.join(':').trim();
    }
  }
  return value;
}

describe('rendered markdown table cells', () => {
  it('still wraps long words in prose anywhere', () => {
    expect(lastValue('.rv-text', 'overflow-wrap')).toBe('anywhere');
  });

  it.each(['.rv-text td', '.rv-text th', '.rv-table-wrap td', '.rv-table-wrap th'])(
    '%s wraps between words, so its column is never narrower than its longest word',
    (selector) => {
      expect(lastValue(selector, 'overflow-wrap')).toBe('break-word');
    }
  );

  it('gives a cell holding a linked path a minimum width, since the path breaks anywhere', () => {
    expect(lastValue('.rv-text a.rv-path', 'word-break')).toBe('break-all');
    expect(lastValue('.rv-table-wrap td:has(a.rv-path:not(.rv-path-link))', 'min-width')).toBe('6em');
  });
});
