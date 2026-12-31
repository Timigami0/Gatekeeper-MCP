/**
 * npm run token:create -- --tenant <uuid> --actor <id> --scopes <a,b> --expires-in-hours <n>
 *
 * As gatekeeper_token_admin. The token is printed once, after it is committed; only its hash
 * is stored, and it is never logged.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { SCOPES, hashToken } from '../auth/principal.js';
import { loadTokenAdminConfig } from '../config/approverEnv.js';
import { appendAuditInTransaction, hashArgs, inTransaction } from '../policy/audit.js';
import { Refusal, isMain, runCli, sayTo, withDatabase } from './common.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_ID = /^[A-Za-z0-9._:@-]{1,128}$/;
const HOURS = /^[1-9][0-9]{0,3}$/;
export const MAX_TOKEN_HOURS = 8760;

function parse(argv: readonly string[]) {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        tenant: { type: 'string' },
        actor: { type: 'string' },
        scopes: { type: 'string' },
        'expires-in-hours': { type: 'string' },
      },
      strict: true,
    }));
  } catch {
    throw new Refusal('USAGE_ERROR');
  }
  const { tenant = '', actor = '', scopes = '', 'expires-in-hours': lifetime = '' } = values;
  const list = scopes.split(',');
  const known = list.every((scope) => (SCOPES as readonly string[]).includes(scope));
  // No default lifetime and no default scope.
  if (!UUID.test(tenant) || !ACTOR_ID.test(actor) || !known || !HOURS.test(lifetime) || Number(lifetime) > MAX_TOKEN_HOURS) {
    throw new Refusal('USAGE_ERROR');
  }
  return { tenantId: tenant.toLowerCase(), actorId: actor, scopes: [...new Set(list)], hours: Number(lifetime) };
}

if (isMain(import.meta.url)) {
  await runCli(async () => {
      const request = parse(process.argv.slice(2));
      const config = loadTokenAdminConfig(process.env);
      const tokenId = randomUUID();
      const token = randomBytes(32).toString('base64url');
      await withDatabase(config, (client) =>
        inTransaction(client, async () => {
          const tenant = await client.query('SELECT 1 FROM public.tenants WHERE id = $1', [request.tenantId]);
          if (tenant.rowCount !== 1) throw new Refusal('TENANT_NOT_FOUND');
          await client.query(
            `INSERT INTO public.api_tokens (id, tenant_id, actor_id, token_hash, scopes, expires_at)
             VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))`,
            [tokenId, request.tenantId, request.actorId, hashToken(token), request.scopes, request.hours],
          );
          await appendAuditInTransaction(client, config.auditHmacKey, {
            traceId: randomUUID(),
            tenantId: request.tenantId,
            actorId: config.operatorId,
            tokenId: null,
            toolName: 'token:create',
            argsHmac: hashArgs(config.auditHmacKey, { ...request, tokenId }),
            durationMs: 0,
            outcome: 'OK',
            riskFlags: [],
          });
        }),
      );
      const say = sayTo(process.stderr);
      say(`tokenId: ${tokenId}`);
      say(`token (shown once): ${token}`);
  });
}
