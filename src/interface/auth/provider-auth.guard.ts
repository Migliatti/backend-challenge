import { Inject, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';

/** Authenticated caller as seen by the HTTP edge. */
export interface ProviderPrincipal {
  subject: string;
  /** Provider ids this caller may act for; `'*'` = any (no-op / trusted channel). */
  providerIds: readonly string[] | '*';
}

/**
 * Extension point for authentication (README section 2). Authentication is NOT
 * implemented: the default adapter allows every request. A real adapter would
 * validate an OIDC bearer token (Keycloak/Zitadel JWKS) and map its claims to
 * the provider ids the client may act for. Returning null means "unauthenticated".
 */
export interface ProviderIdentityPort {
  authenticate(headers: Record<string, string | string[] | undefined>): Promise<ProviderPrincipal | null>;
}

export const PROVIDER_IDENTITY = Symbol('PROVIDER_IDENTITY');

/** No-op adapter: every caller is trusted for every provider. */
export class AllowAllProviderIdentity implements ProviderIdentityPort {
  async authenticate(): Promise<ProviderPrincipal> {
    return { subject: 'anonymous', providerIds: '*' };
  }
}

/**
 * Applied to the business endpoints (wallets, wagering, queries, reconciliation).
 * Operational endpoints stay open: `/health/*` and `/metrics`.
 */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(@Inject(PROVIDER_IDENTITY) private readonly identity: ProviderIdentityPort) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; principal?: ProviderPrincipal }>();
    const principal = await this.identity.authenticate(req.headers);
    if (!principal) throw new UnauthorizedException();
    req.principal = principal;
    return true;
  }
}
