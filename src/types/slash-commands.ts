/**
 * @fileoverview Types of the slash commands the chat view's `/` menu offers, the answer of
 * `GET /api/sessions/:id/slash-commands`. src/claude-slash-commands.ts parses and merges them,
 * and src/claude-slash-command-files.ts reads them from skill and command files.
 */

export type SlashCommandKind = 'builtin' | 'skill' | 'command';

/** When a command's answer is in the terminal: whatever follows its name, or only when nothing does. */
export type SlashCommandTerminal = 'always' | 'bare';

export interface SlashCommand {
  /** Without the leading `/`; a plugin's skill carries its `plugin:` prefix. */
  name: string;
  description: string;
  /** Always `skill` from the transcript, prompt commands included: the listing does not tell them apart. */
  kind: SlashCommandKind;
  /**
   * A built-in whose answer is a picker, a panel or a print-out inside Claude's terminal
   * interface, which the chat view cannot draw, so the chat view shows the terminal for it.
   * `always` does that with arguments too (`/btw <question>`, `/add-dir <path>`). `bare` does it
   * only with nothing after the name: `/model` opens a picker, and `/model opus` sets the model.
   */
  opensTerminal?: SlashCommandTerminal;
  /**
   * A command the menu does not offer, such as `/theme` or the alias `/settings`. It is listed
   * only so that the chat view knows its `opensTerminal` when the user types it.
   */
  hidden?: boolean;
}
