import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const APP_CHECK_HEADER = 'x-firebase-appcheck';
const APP_CHECK_JWKS = 'https://firebaseappcheck.googleapis.com/v1/jwks';

export interface Attested {
  appId: string;
}

/**
 * Proves a request came from a genuine build of the operator's app.
 * Resolves to null when the request carries no credentials at all, and
 * rejects when it carries credentials that do not verify.
 */
export type AttestationVerifier = (request: Request) => Promise<Attested | null>;

export class AttestationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttestationError';
  }
}

/**
 * Verifies Firebase App Check tokens: RS256 JWTs whose keys are published,
 * so no Google credentials are needed and this runs on any host.
 */
export function appCheckVerifier(options: {
  projectNumber: string;
  appIds: string[];
  /** For tests; defaults to App Check's published key set. */
  keys?: JWTVerifyGetKey;
}): AttestationVerifier {
  const keys = options.keys ?? createRemoteJWKSet(new URL(APP_CHECK_JWKS));
  const allowed = new Set(options.appIds);
  return async request => {
    const token = request.headers.get(APP_CHECK_HEADER);
    if (!token) return null;
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: `https://firebaseappcheck.googleapis.com/${options.projectNumber}`,
        audience: `projects/${options.projectNumber}`,
        algorithms: ['RS256'],
      });
      sub = payload.sub;
    } catch {
      throw new AttestationError('the App Check token did not verify');
    }
    if (!sub || !allowed.has(sub)) throw new AttestationError('the app is not allowed by this proxy');
    return { appId: sub };
  };
}
