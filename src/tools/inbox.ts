/**
 * The approval inbox: one file per request, holding the one-time token for the operator.
 *
 * Residual risk (OP2, REQ-APPR-010): mode 0600 keeps out other OS users only. A process that
 * runs as the same user, an agent included, can read the token and the operator's secret and
 * run `npm run approve`. Real human-in-the-loop isolation needs a separate OS user or host.
 */
import { closeSync, constants, fchmodSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { insideWorkspace } from '../config/env.js';

/** The directory to write to, or a throw: a real directory of ours that nobody else can use. */
export function checkInbox(dir: string | undefined): string {
  if (dir === undefined) throw new Error('APPROVAL_INBOX_DIR is not set');
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('the inbox is not a directory');
  if (stat.uid !== process.getuid?.()) throw new Error('the inbox belongs to another user');
  if ((stat.mode & 0o077) !== 0) throw new Error('the inbox is open to other users');
  // A symbolic link higher up must not lead back into the workspace.
  const real = realpathSync(dir);
  if (insideWorkspace(real)) throw new Error('the inbox is inside the workspace');
  return real;
}

/** A new file only: O_EXCL refuses anything already at the path, a symbolic link included. */
export function writeInbox(dir: string, approvalId: string, content: unknown): void {
  const path = join(checkInbox(dir), `${approvalId}.json`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  try {
    // The umask can only have removed bits. The mode is set to exactly 0600.
    fchmodSync(fd, 0o600);
    writeFileSync(fd, `${JSON.stringify(content, null, 2)}\n`);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
}
