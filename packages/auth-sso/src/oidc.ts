import * as client from 'openid-client';
import { AppError } from '@fs/core';
import type { OidcConfig } from './config';

export interface Pending {
  /** The OAuth `state` parameter; also the key under which this pending login is stored. */
  state: string;
  verifier: string;
  nonce: string;
  /** Random value also set as a cookie, so the callback must come from the browser that started the login. */
  binding: string;
}

export interface OidcIdentity {
  subject: string;
  email: string;
  name: string;
  emailVerified: boolean;
  /** Defined only when an admin claim mapping is configured. */
  isAdmin?: boolean;
}

const fail = (code: string, message: string, status = 403) => new AppError(status, code, message);

export class OidcClient {
  private discovered?: Promise<client.Configuration>;

  constructor(
    private readonly cfg: OidcConfig,
    readonly redirectUri: string,
  ) {}

  /** Lazy discovery, so the app starts even if the IdP is briefly down; a failure is retried on the next login. */
  private async configuration(): Promise<client.Configuration> {
    if (!this.discovered) {
      const c = this.cfg;
      this.discovered = client
        .discovery(
          new URL(c.issuer),
          c.clientId,
          c.clientSecret,
          c.clientSecret ? undefined : client.None(),
          c.allowInsecureHttp ? { execute: [client.allowInsecureRequests] } : undefined,
        )
        .catch((e) => {
          this.discovered = undefined;
          console.error('[oidc] discovery failed:', (e as Error).message);
          throw fail('idp_unavailable', 'The identity provider is unavailable', 502);
        });
    }
    return this.discovered;
  }

  /** Does the provider answer its discovery document with these settings? (the admin page's "test" button) */
  async check(): Promise<void> {
    await this.configuration();
  }

  async begin(): Promise<{ url: string; pending: Pending }> {
    const config = await this.configuration();
    const verifier = client.randomPKCECodeVerifier();
    const pending: Pending = {
      state: client.randomState(),
      verifier,
      nonce: client.randomNonce(),
      binding: client.randomState(),
    };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: this.cfg.scopes,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: pending.state,
      nonce: pending.nonce,
    });
    return { url: url.href, pending };
  }

  /** Exchange the code (PKCE + state + nonce + ID token signature/issuer/audience/expiry are all checked by the library). */
  async complete(callback: URL, pending: Pending): Promise<OidcIdentity> {
    const config = await this.configuration();
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(config, callback, {
        pkceCodeVerifier: pending.verifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
    } catch (e) {
      console.error('[oidc] code exchange failed:', (e as Error).message);
      throw fail('idp_rejected', 'The identity provider rejected the sign-in');
    }
    const claims = tokens.claims();
    if (!claims?.sub) throw fail('idp_rejected', 'The identity provider returned no subject');

    let all: Record<string, unknown> = { ...claims };
    const c = this.cfg;
    if (!all[c.emailClaim] && tokens.access_token) {
      // Some providers keep email out of the ID token; fall back to the UserInfo endpoint.
      try {
        all = { ...(await client.fetchUserInfo(config, tokens.access_token, claims.sub)), ...all };
      } catch (e) {
        console.error('[oidc] userinfo failed:', (e as Error).message);
      }
    }

    const email = String(all[c.emailClaim] ?? '').trim().toLowerCase();
    // Ownership of the address is only vouched for by the standard `email` claim + `email_verified`.
    // A custom claim (upn, preferred_username) was chosen by the operator and carries no such flag.
    const standard = c.emailClaim === 'email';
    const emailVerified = standard && all.email_verified === true;
    if (standard && c.requireVerifiedEmail && !emailVerified) {
      throw fail('email_not_verified', 'The identity provider has not verified this email address');
    }
    if (c.allowedDomains.length) {
      const domain = email.split('@')[1] ?? '';
      if (!c.allowedDomains.includes(domain)) throw fail('domain_not_allowed', 'This email domain is not allowed');
    }
    let isAdmin: boolean | undefined;
    if (c.adminClaim) {
      const v = all[c.adminClaim];
      isAdmin = Array.isArray(v) ? v.map(String).includes(c.adminValue!) : String(v ?? '') === c.adminValue;
    }
    return { subject: String(claims.sub), email, name: String(all[c.nameClaim] ?? '').trim(), emailVerified, isAdmin };
  }
}
