/**
 * @fileoverview Keeps control characters out of text that is typed into a terminal: an ESC could
 * end a bracketed paste early, and what follows would then act as keystrokes.
 */

/** `text` without control characters, apart from line breaks and tabs. */
export function stripControlChars(text: string): string {
  return text.replace(/[^\P{Cc}\t\n\r]/gu, '');
}
