// The live AskUserQuestion shape (measured on Claude Code v2.1.226): a
// description row under every option and a ─ separator before "Chat about this".
export const ASK_USER_QUESTION_FRAME = [
  ' ☐ Color',
  ' Which color do you prefer?',
  '❯ 1. Red',
  '     Prefer red',
  '  2. Blue',
  '     Prefer blue',
  '  3. Green',
  '     Prefer green',
  '  4. Type something.',
  '────────────────────────────────────────',
  '  5. Chat about this',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// Captured on Claude Code v2.1.237. The modal dialog blocks the turn, so there
// is no working line or `esc to interrupt` footer.
export const LIVE_DIALOG_FRAME = [
  '● Bash(sleep 12; echo "slept 12s")',
  '  ⎿  slept 12s',
  '────────────────────────────────────────',
  ' ☐ Proceed',
  '',
  'Proceed?',
  '',
  '❯ 1. Yes',
  '     Go ahead and proceed.',
  '  2. No',
  '     Do not proceed.',
  '  3. Type something.',
  '────────────────────────────────────────',
  '  4. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
].join('\n');

// Claude Code v2.1.358 plan approval, with pane padding and generated filename removed.
export const PLAN_APPROVAL_FRAME = [
  '   Ready to code?',
  "   Here is Claude's plan:",
  '  ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
  '   Plan',
  '   Step 1: Update the sample label.',
  '  ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
  '  ──────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '   Would you like to proceed?',
  '   ❯ 1. Yes, and use auto mode',
  '     2. Yes, manually approve edits',
  '     3. Tell Claude what to change',
  '        shift+tab to approve with this feedback',
  '   ctrl+g to edit in Vim · ~/.claude/plans/sample.md · esc to cancel',
].join('\n');

// Captured on Claude Code v2.1.358.
export const ASK_USER_WIZARD_FRAME = [
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  Ask  Color   Shape   Submit',
  '',
  '  Pick a color?',
  '  ❯ 1. Red',
  '       Choose Red.',
  '    2. Blue',
  '       Choose Blue.',
  '    3. Type something else',
  '',
  '  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel',
].join('\n');

// Captured on Claude Code v2.1.358.
export const ASK_USER_MULTI_SELECT_FRAME = [
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  Ask · Color',
  '',
  '  Pick a color?',
  '  ❯ 1. [ ] Red',
  '           Choose Red.',
  '    2. [ ] Blue',
  '           Choose Blue.',
  '    3. [ ] Type something else',
  '       Submit',
  '',
  '  ↑/↓ to navigate · space to toggle · esc to cancel',
].join('\n');

// Captured on Claude Code v2.1.358.
export const ASK_USER_SINGLE_FRAME = [
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '  Ask · Color',
  '',
  '  Pick a color?',
  '  ❯ 1. Red',
  '       Choose Red.',
  '    2. Blue',
  '       Choose Blue.',
  '    3. Type something else',
  '',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
].join('\n');

// Typing into choice 3 replaces the placeholder and changes the footer. While
// the editor has focus, pressing a digit appends it to the answer.
export const ASK_USER_EDITING_FRAME = ASK_USER_SINGLE_FRAME.replace('❯ 1.', '  1.')
  .replace('  3. Type something else', '❯ 3. Orange')
  .replace('enter to select', 'enter to submit · ctrl+g to edit in Vim');
export const PLAN_APPROVAL_EDITING_FRAME = PLAN_APPROVAL_FRAME.replace('❯ 1.', '  1.').replace(
  '  3. Tell Claude what to change',
  '❯ 3. Keep the labels unchanged'
);
