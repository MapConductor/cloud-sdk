import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ValidatedQuery } from '@mapconductor/cloud-protocol';

// A cursor carries the provider's paging state back through the client. It is
// signed, and bound to the app and to the exact query, so a client can neither
// forge provider state nor replay a cursor against a different query.

const TTL_MS = 60 * 60 * 1000;

interface Payload {
  v: 1;
  s: unknown;
  q: string;
  a: string;
  e: number;
}

export interface CursorCodec {
  seal(state: unknown, query: ValidatedQuery, appId: string): string;
  /** The provider state, or undefined if the cursor is forged, expired or for another query. */
  open(cursor: string, query: ValidatedQuery, appId: string): unknown;
}

export function queryHash(query: ValidatedQuery): string {
  const { cursor: _cursor, ...rest } = query;
  return createHash('sha256').update(JSON.stringify(rest)).digest('base64url');
}

/** `secret` should be shared by all instances; without one, cursors only work on the instance that made them. */
export function cursorCodec(secret?: string, now: () => number = Date.now): CursorCodec {
  const key = secret ? Buffer.from(secret) : randomBytes(32);
  const sign = (body: string) => createHmac('sha256', key).update(body).digest();
  return {
    seal(state, query, appId) {
      const payload: Payload = { v: 1, s: state, q: queryHash(query), a: appId, e: now() + TTL_MS };
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${body}.${sign(body).toString('base64url')}`;
    },
    open(cursor, query, appId) {
      const [body, mac] = cursor.split('.');
      if (!body || !mac) return undefined;
      const expected = sign(body);
      const given = Buffer.from(mac, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
      let payload: Payload;
      try {
        payload = JSON.parse(Buffer.from(body, 'base64url').toString());
      } catch {
        return undefined;
      }
      if (payload.v !== 1 || payload.e < now() || payload.a !== appId || payload.q !== queryHash(query)) return undefined;
      return payload.s;
    },
  };
}
