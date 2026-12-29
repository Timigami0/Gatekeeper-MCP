/** Who is calling. It always comes from the server side, never from request arguments. */
export const SCOPES = ['read:db', 'write:task', 'read:task', 'read:audit'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  readonly tenantId: string;
  readonly actorId: string;
  readonly scopes: ReadonlySet<Scope>;
}
