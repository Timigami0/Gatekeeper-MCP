/** Caps what leaves the gateway: the row count, and the bytes of the serialized rows array. */
export const MAX_ROWS_BYTES = 65_536;
export const TRUNCATED_PREFIX_CHARS = 4096;
export const CELL_TRUNCATED = 'CELL_TRUNCATED';

export interface CappedRows {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly bytesReturned: number;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** An object, so that no stored string can pass itself off as the marker. */
function truncateCell(value: string) {
  // A cut through a surrogate pair is repaired rather than sent as half a character.
  return { marker: CELL_TRUNCATED, prefix: value.slice(0, TRUNCATED_PREFIX_CHARS).toWellFormed() };
}

/**
 * Truncates cells over the cap, then the largest ones until the row can fit on its own.
 * Each cell is serialized once or twice, however many are cut.
 */
function shrinkRow(row: Record<string, unknown>): { row: Record<string, unknown>; size: number; cut: boolean } {
  const cells = Object.entries(row).map(([key, value]) => ({ key, value, size: bytes(value) }));
  // Braces, commas, and `"key":` in front of each value.
  let size = 2 + Math.max(cells.length - 1, 0);
  for (const cell of cells) size += bytes(cell.key) + 1 + cell.size;
  let cut = false;
  const largestFirst = cells
    .filter((cell) => typeof cell.value === 'string' && cell.value.length > TRUNCATED_PREFIX_CHARS)
    .sort((a, b) => b.size - a.size);
  for (const cell of largestFirst) {
    // The row also has to fit between the brackets of the array.
    if (cell.size <= MAX_ROWS_BYTES && size + 2 <= MAX_ROWS_BYTES) break;
    cell.value = truncateCell(cell.value as string);
    const shorter = bytes(cell.value);
    size += shorter - cell.size;
    cut = true;
  }
  return { row: Object.fromEntries(cells.map(({ key, value }) => [key, value])), size, cut };
}

export function capRows(source: readonly Record<string, unknown>[], maxRows: number): CappedRows {
  const rows: Record<string, unknown>[] = [];
  let truncated = source.length > maxRows;
  let size = bytes(rows);
  for (const original of source.slice(0, maxRows)) {
    const shrunk = shrinkRow(original);
    const { row, cut } = shrunk;
    // A comma joins it to the row before.
    const added = shrunk.size + (rows.length > 0 ? 1 : 0);
    if (size + added > MAX_ROWS_BYTES) {
      truncated = true;
      break;
    }
    size += added;
    truncated ||= cut;
    rows.push(row);
  }
  return { rows, rowCount: rows.length, truncated, bytesReturned: size };
}
