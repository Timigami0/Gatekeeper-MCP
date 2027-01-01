/**
 * What an approval binds: the canonical hash of the action and, for an export, the summary
 * of its CSV. task_request_action writes both; npm run approve recomputes both.
 */
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { canonicalJson } from './manifest.js';
import type { exportPayload } from './schemas.js';

export const MAX_CSV_BYTES = 65_536;
export const PREVIEW_ROWS = 5;

export interface HashedAction {
  readonly actionType: string;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly taskId: string;
  readonly tenantId: string;
  readonly payload: unknown;
}

/** SHA-256 over canonical sorted-key JSON (OQ19). The ids are those the database returns. */
export function payloadHash({ actionType, targetId, targetVersion, taskId, tenantId, payload }: HashedAction): Buffer {
  const input = { actionType, targetId, targetVersion, taskId, tenantId, frozen_payload_json: payload };
  return createHash('sha256').update(canonicalJson(input), 'utf8').digest();
}

export type ExportPayload = z.output<typeof exportPayload>;

export interface ExportSummary {
  readonly rowCount: number;
  readonly byteSize: number;
  readonly sha256: string;
  readonly previewRows: ExportPayload['rows'];
}

function csvField(value: ExportPayload['rows'][number][number]): string {
  if (value === null) return '';
  const text = String(value);
  // Quoted when needed, and when empty, so that '' differs from null.
  return text === '' || /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * Builds the CSV in memory, from the request's own rows, and keeps only its summary. No file
 * is written. Undefined when the CSV is over the cap. Cells are not neutralized against
 * spreadsheet formulas: the CSV itself never leaves this function.
 */
export function exportSummary({ columns, rows }: ExportPayload): ExportSummary | undefined {
  const csv = [columns, ...rows].map((row) => `${row.map(csvField).join(',')}\r\n`).join('');
  const byteSize = Buffer.byteLength(csv, 'utf8');
  if (byteSize > MAX_CSV_BYTES) return undefined;
  return {
    rowCount: rows.length,
    byteSize,
    sha256: createHash('sha256').update(csv, 'utf8').digest('hex'),
    previewRows: rows.slice(0, PREVIEW_ROWS),
  };
}
