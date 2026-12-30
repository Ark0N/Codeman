export interface DiffOp {
  type: 'equal' | 'insert' | 'delete';
  value: string;
}

const MAX_DIFF_CHARS_PER_SIDE = 64_000;
const MAX_LCS_CELLS = 250_000;

function replace(before: string, after: string): DiffOp[] {
  const ops: DiffOp[] = [];
  if (before) ops.push({ type: 'delete', value: before });
  if (after) ops.push({ type: 'insert', value: after });
  return ops;
}

function fits(before: string[], after: string[]): boolean {
  return (before.length + 1) * (after.length + 1) <= MAX_LCS_CELLS;
}

function lcsDiff(before: string[], after: string[]): DiffOp[] {
  const cols = after.length + 1;
  const table = new Uint16Array((before.length + 1) * cols);
  // Intern tokens once so each cell compares integers, even for very long lines.
  const tokens = new Map<string, number>();
  const tokenId = (value: string): number => {
    const id = tokens.get(value);
    if (id !== undefined) return id;
    const nextId = tokens.size;
    tokens.set(value, nextId);
    return nextId;
  };
  const a = before.map(tokenId);
  const b = after.map(tokenId);

  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const cell = i * cols + j;
      table[cell] = a[i] === b[j] ? table[cell + cols + 1] + 1 : Math.max(table[cell + cols], table[cell + 1]);
    }
  }

  const ops: DiffOp[] = [];
  const add = (type: DiffOp['type'], value: string) => {
    const last = ops.at(-1);
    if (last?.type === type) last.value += value;
    else ops.push({ type, value });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      add('equal', before[i++]);
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      add('delete', before[i++]);
    } else {
      add('insert', after[j++]);
    }
  }
  if (i < a.length) add('delete', before.slice(i).join(''));
  if (j < b.length) add('insert', after.slice(j).join(''));
  return ops;
}

/**
 * Preserve both texts exactly, including whitespace. Try word tokens, then
 * lines, then a full replacement. The LCS table uses at most 500,000 bytes.
 */
export function wordDiff(before: string, after: string): DiffOp[] {
  if (before === after) return before ? [{ type: 'equal', value: before }] : [];
  if (!before || !after || Math.max(before.length, after.length) > MAX_DIFF_CHARS_PER_SIDE) {
    return replace(before, after);
  }

  const beforeWords = before.match(/\s+|\S+/g) ?? [];
  const afterWords = after.match(/\s+|\S+/g) ?? [];
  if (fits(beforeWords, afterWords)) return lcsDiff(beforeWords, afterWords);

  const beforeLines = before.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const afterLines = after.match(/[^\n]*\n|[^\n]+/g) ?? [];
  if (fits(beforeLines, afterLines)) return lcsDiff(beforeLines, afterLines);
  return replace(before, after);
}
