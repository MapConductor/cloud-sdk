import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import type { ValidatedQuery } from '@mapconductor/cloud-protocol';
import {
  appCheckVerifier,
  createHandler,
  cursorCodec,
  memoryRateLimiter,
  parsePolicy,
  PolicyError,
  readPolicy,
  type Provider,
  type SourceResult,
} from '../src/index.ts';

const POLICY = `
attestation:
  allowUnattested: true
cors:
  origins: [https://example.com]
limits:
  requestsPerMinute: 5
sources:
  buildings:
    provider: fake
    maxLimit: 2
    columns: { height: number, name: string }
`;

// Returns rows 0..4 two at a time, keeping its offset in the cursor.
function fakeProvider(seen: { query?: ValidatedQuery; page?: unknown }[] = []): Provider {
  return {
    createSource(_id, shape) {
      return {
        shape,
        capabilities: { bbox: true, near: false, where: 'server', maxLimit: shape.maxLimit, aggregate: false },
        async query(query, page): Promise<SourceResult> {
          seen.push({ query, page });
          const offset = (page as { offset?: number } | undefined)?.offset ?? 0;
          const features = [offset, offset + 1].filter(i => i < 5).map(i => ({
            type: 'Feature' as const, id: i, properties: { height: i }, geometry: null,
          }));
          const more = offset + 2 < 5;
          return { features, truncated: more, ...(more && { next: { offset: offset + 2 } }) };
        },
      };
    },
  };
}

const quiet = () => {};
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://proxy/v1/query', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

test('pages through a source with signed cursors', async () => {
  const seen: { page?: unknown }[] = [];
  const handle = createHandler({ policy: parsePolicy(POLICY), providers: { fake: fakeProvider(seen) }, log: quiet });

  const first = await (await handle(post({ source: 'buildings', where: ['>', ['get', 'height'], 0] }))).json();
  assert.equal(first.features.length, 2);
  assert.equal(first.truncated, true);
  assert.equal(first.scope, 'dataset');
  assert.equal(typeof first.cursor, 'string');

  const second = await (await handle(post({ source: 'buildings', where: ['>', ['get', 'height'], 0], cursor: first.cursor }))).json();
  assert.deepEqual(second.features.map((f: { id: number }) => f.id), [2, 3]);
  assert.deepEqual(seen[1]?.page, { offset: 2 });

  // The same cursor with a different filter is refused.
  const other = await handle(post({ source: 'buildings', where: ['>', ['get', 'height'], 1], cursor: first.cursor }));
  assert.equal(other.status, 400);

  // A tampered cursor is refused.
  const [body, mac] = first.cursor.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), s: { offset: 0 } })).toString('base64url');
  assert.equal((await handle(post({ source: 'buildings', where: ['>', ['get', 'height'], 0], cursor: `${forged}.${mac}` }))).status, 400);
});

test('lists sources without exposing provider configuration', async () => {
  const handle = createHandler({ policy: parsePolicy(POLICY), providers: { fake: fakeProvider() }, log: quiet });
  const body = await (await handle(new Request('http://proxy/v1/sources'))).json();
  assert.deepEqual(body, {
    sources: [{
      id: 'buildings',
      columns: [{ name: 'height', type: 'number' }, { name: 'name', type: 'string' }],
      capabilities: { bbox: true, near: false, where: 'server', maxLimit: 2, aggregate: false },
    }],
  });
});

test('answers health checks without attestation', async () => {
  const policy = readPolicy({ attestation: { appCheck: { projectNumber: '42', appIds: ['1:42:web:a'] } }, sources: {} });
  const handle = createHandler({ policy, providers: {}, log: quiet });
  assert.equal((await handle(new Request('http://proxy/health'))).status, 200);
});

test('maps protocol errors to statuses', async () => {
  const handle = createHandler({ policy: parsePolicy(POLICY), providers: { fake: fakeProvider() }, log: quiet });
  assert.equal((await handle(post({ source: 'nope' }))).status, 404);
  const bad = await handle(post({ source: 'buildings', where: ['==', ['get', 'secret'], 1] }));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'unknown_column');
  assert.equal((await handle(new Request('http://proxy/v1/query', { method: 'POST', body: '{' }))).status, 400);
  assert.equal((await handle(new Request('http://proxy/other'))).status, 404);
});

test('hides unexpected errors from the client', async () => {
  const logged: unknown[] = [];
  const broken: Provider = {
    createSource(_id, shape) {
      return {
        shape,
        capabilities: { bbox: true, near: false, where: 'server', maxLimit: 2, aggregate: false },
        query: async () => { throw new Error('credentials for my-project'); },
      };
    },
  };
  const handle = createHandler({ policy: parsePolicy(POLICY), providers: { fake: broken }, log: e => logged.push(e) });
  const res = await handle(post({ source: 'buildings' }));
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /my-project/);
  assert.ok(logged.some(e => JSON.stringify(e).includes('my-project')));
});

test('answers CORS preflight only for allowed origins', async () => {
  const handle = createHandler({ policy: parsePolicy(POLICY), providers: { fake: fakeProvider() }, log: quiet });
  const ok = await handle(new Request('http://proxy/v1/query', { method: 'OPTIONS', headers: { origin: 'https://example.com' } }));
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://example.com');
  const no = await handle(new Request('http://proxy/v1/query', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
  assert.equal(no.status, 403);
});

test('rate limits per app and address', async () => {
  const handle = createHandler({
    policy: parsePolicy(POLICY), providers: { fake: fakeProvider() }, log: quiet,
    rateLimiter: memoryRateLimiter(2, () => 0),
  });
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await handle(new Request('http://proxy/v1/sources'))).status);
  assert.deepEqual(statuses, [200, 200, 429]);
});

test('requires attestation unless the policy allows it', async () => {
  assert.throws(() => readPolicy({ sources: {} }), PolicyError);
  const policy = readPolicy({ attestation: { appCheck: { projectNumber: '42', appIds: ['1:42:web:a'] } }, sources: {} });
  const handle = createHandler({ policy, providers: {}, log: quiet });
  assert.equal((await handle(new Request('http://proxy/v1/sources'))).status, 401);
});

test('verifies App Check tokens', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const verify = appCheckVerifier({ projectNumber: '42', appIds: ['1:42:web:a'], keys });
  const token = (sub: string, aud = 'projects/42') =>
    new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer('https://firebaseappcheck.googleapis.com/42')
      .setAudience([aud, 'projects/demo']).setSubject(sub).setExpirationTime('5m').sign(privateKey);
  const req = async (t?: string) => new Request('http://proxy/', t ? { headers: { 'x-firebase-appcheck': t } } : {});

  assert.deepEqual(await verify(await req(await token('1:42:web:a'))), { appId: '1:42:web:a' });
  assert.equal(await verify(await req()), null);
  await assert.rejects(verify(await req(await token('1:42:web:other'))));
  await assert.rejects(verify(await req(await token('1:42:web:a', 'projects/43'))));
  await assert.rejects(verify(await req('not-a-jwt')));
});

test('cursors expire and are bound to the app', () => {
  let now = 0;
  const codec = cursorCodec('secret', () => now);
  const query: ValidatedQuery = { source: 's', bboxes: [], select: [], limit: 1 };
  const cursor = codec.seal({ n: 1 }, query, 'app-a');
  assert.deepEqual(codec.open(cursor, { ...query, cursor }, 'app-a'), { n: 1 });
  assert.equal(codec.open(cursor, query, 'app-b'), undefined);
  assert.equal(cursorCodec('other').open(cursor, query, 'app-a'), undefined);
  now = 2 * 60 * 60 * 1000;
  assert.equal(codec.open(cursor, query, 'app-a'), undefined);
});

test('rejects bad policies', () => {
  const base = { attestation: { allowUnattested: true } };
  assert.throws(() => readPolicy({ ...base, sources: { 'a.b': { provider: 'x' } } }), PolicyError);
  assert.throws(() => readPolicy({ ...base, sources: { a: { provider: 'x', columns: { c: 'date' } } } }), PolicyError);
  assert.throws(() => readPolicy({ attestation: { appCheck: { projectNumber: 'my-project', appIds: ['x'] } } }), PolicyError);
  assert.throws(
    () => createHandler({ policy: readPolicy({ ...base, sources: { a: { provider: 'missing' } } }), providers: {} }),
    PolicyError,
  );
});

test('expands environment variables in the policy', () => {
  const text = 'attestation: { allowUnattested: true }\nsources:\n  s: { provider: x, table: "${PROJECT}.d.t" }\n';
  assert.equal(parsePolicy(text, { PROJECT: 'demo' }).sources.s?.config.table, 'demo.d.t');
  assert.throws(() => parsePolicy(text, {}), PolicyError);
  assert.equal(parsePolicy(`# \${NOT_SET} in a comment\n${text}`, { PROJECT: 'demo' }).sources.s?.config.table, 'demo.d.t');
});
