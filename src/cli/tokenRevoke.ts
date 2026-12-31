/** npm run token:revoke -- --token-id <uuid>, as gatekeeper_token_admin. */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { loadTokenAdminConfig } from '../config/approverEnv.js';
import { appendAuditInTransaction, hashArgs, inTransaction } from '../policy/audit.js';
import { Refusal, isMain, runCli, sayTo, withDatabase } from './common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parse(argv: readonly string[]): string {
  let tokenId: string | undefined;
  try {
    ({ 'token-id': tokenId } = parseArgs({ args: [...argv], options: { 'token-id': { type: 'string' } }, strict: true }).values);
  } catch {
    throw new Refusal('USAGE_ERROR');
  }
  if (tokenId === undefined || !UUID.test(tokenId)) throw new Refusal('USAGE_ERROR');
  return tokenId.toLowerCase();
}

if (isMain(import.meta.url)) {
  await runCli(async () => {
      const tokenId = parse(process.argv.slice(2));
      const config = loadTokenAdminConfig(process.env);
      await withDatabase(config, (client) =>
        inTransaction(client, async () => {
          const revoked = await client.query<{ tenant_id: string }>(
            'UPDATE public.api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING tenant_id',
            [tokenId],
          );
          const [row] = revoked.rows;
          // Unknown, or revoked already: the first revocation time stays.
          if (row === undefined) throw new Refusal('NOT_FOUND');
          await appendAuditInTransaction(client, config.auditHmacKey, {
            traceId: randomUUID(),
            tenantId: row.tenant_id,
            actorId: config.operatorId,
            tokenId: null,
            toolName: 'token:revoke',
            argsHmac: hashArgs(config.auditHmacKey, { tokenId }),
            durationMs: 0,
            outcome: 'OK',
            riskFlags: [],
          });
        }),
      );
      sayTo(process.stderr)(`revoked: ${tokenId}`);
  });
}
