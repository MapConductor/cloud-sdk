import {
  ProtocolError,
  readSourceId,
  validateQuery,
  type QueryResponse,
  type SourcesResponse,
} from '@mapconductor/cloud-protocol';
import { APP_CHECK_HEADER, appCheckVerifier, AttestationError, type AttestationVerifier } from './attestation.ts';
import { cursorCodec, type CursorCodec } from './cursor.ts';
import type { Policy } from './policy.ts';
import { PolicyError } from './policy.ts';
import type { Provider, Source } from './provider.ts';
import { memoryRateLimiter, type RateLimiter } from './ratelimit.ts';

export type Handler = (request: Request) => Promise<Response>;

export interface HandlerOptions {
  policy: Policy;
  providers: Record<string, Provider>;
  /** Shared by all instances so cursors survive load balancing. */
  cursorSecret?: string;
  /** The caller's address, as the host sees it. Used only as a rate-limit key. */
  clientAddress?: (request: Request) => string;
  /** Overrides the verifier built from the policy. */
  verifier?: AttestationVerifier;
  rateLimiter?: RateLimiter;
  cursors?: CursorCodec;
  /** Per-request deadline for provider calls. */
  timeoutMs?: number;
  log?: (entry: Record<string, unknown>) => void;
}

const UNATTESTED = 'unattested';

export function createHandler(options: HandlerOptions): Handler {
  const { policy } = options;

  const sources = new Map<string, Source>();
  for (const [id, entry] of Object.entries(policy.sources)) {
    const provider = options.providers[entry.provider];
    if (!provider) throw new PolicyError(`sources.${id}.provider "${entry.provider}" is not installed`);
    sources.set(id, provider.createSource(id, entry.shape, entry.config));
  }

  const appCheck = policy.attestation.appCheck;
  const verifier = options.verifier ?? (appCheck ? appCheckVerifier(appCheck) : async () => null);
  const limiter = options.rateLimiter ?? memoryRateLimiter(policy.limits.requestsPerMinute);
  const cursors = options.cursors ?? cursorCodec(options.cursorSecret);
  const clientAddress = options.clientAddress ?? (() => 'unknown');
  const timeoutMs = options.timeoutMs ?? 20_000;
  const log = options.log ?? (entry => console.log(JSON.stringify(entry)));
  const origins = new Set(policy.cors.origins);

  const corsHeaders = (request: Request): Record<string, string> => {
    const origin = request.headers.get('origin');
    if (!origin || !(origins.has(origin) || origins.has('*'))) return {};
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': `content-type, ${APP_CHECK_HEADER}`,
      'access-control-max-age': '600',
      vary: 'origin',
    };
  };

  const json = (request: Request, status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(request) },
    });

  const attest = async (request: Request): Promise<string> => {
    let attested;
    try {
      attested = await verifier(request);
    } catch (e) {
      if (e instanceof AttestationError) throw new ProtocolError('unauthenticated', e.message);
      throw e;
    }
    if (attested) return attested.appId;
    if (policy.attestation.allowUnattested) return UNATTESTED;
    throw new ProtocolError('unauthenticated', 'attestation is required');
  };

  const readJson = async (request: Request): Promise<unknown> => {
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > policy.limits.maxBodyBytes) throw new ProtocolError('bad_request', 'the body is too large');
    const text = await request.text();
    if (Buffer.byteLength(text) > policy.limits.maxBodyBytes) throw new ProtocolError('bad_request', 'the body is too large');
    try {
      return JSON.parse(text);
    } catch {
      throw new ProtocolError('bad_request', 'the body is not valid JSON');
    }
  };

  const listSources = (): SourcesResponse => ({
    sources: [...sources].map(([id, source]) => ({
      id,
      columns: Object.entries(source.shape.columns).map(([name, type]) => ({ name, type })),
      capabilities: source.capabilities,
    })),
  });

  const query = async (request: Request, appId: string): Promise<QueryResponse> => {
    const body = await readJson(request);
    const id = readSourceId(body);
    const source = sources.get(id);
    if (!source) throw new ProtocolError('unknown_source', `unknown source "${id}"`);
    const validated = validateQuery(body, source.shape, policy.limits.filter);

    let page: unknown;
    if (validated.cursor) {
      page = cursors.open(validated.cursor, validated, appId);
      if (page === undefined) throw new ProtocolError('bad_request', 'the cursor is invalid, expired or belongs to another query');
    }

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
    const result = await source.query(validated, page, signal);
    return {
      type: 'FeatureCollection',
      features: result.features,
      scope: 'dataset',
      truncated: result.truncated,
      ...(result.filteredAfterLimit && { filteredAfterLimit: true }),
      ...(result.next !== undefined && { cursor: cursors.seal(result.next, validated, appId) }),
      ...(result.stats && { stats: result.stats }),
      ...(result.aggregate && { aggregate: result.aggregate }),
    };
  };

  return async request => {
    const started = Date.now();
    const path = new URL(request.url).pathname;
    let appId: string | undefined;
    let status = 500;
    try {
      if (request.method === 'OPTIONS') {
        const headers = corsHeaders(request);
        status = Object.keys(headers).length > 0 ? 204 : 403;
        return new Response(null, { status, headers });
      }
      // Not /healthz: Cloud Run's front end reserves paths ending in "z".
      if (path === '/health' && request.method === 'GET') {
        status = 200;
        return json(request, 200, { ok: true });
      }

      const route =
        path === '/v1/sources' && request.method === 'GET' ? 'sources'
        : path === '/v1/query' && request.method === 'POST' ? 'query'
        : undefined;
      if (!route) throw new ProtocolError('unknown_source', 'not found');

      appId = await attest(request);
      if (!(await limiter.take(`${appId}|${clientAddress(request)}`))) {
        throw new ProtocolError('rate_limited', 'too many requests');
      }

      const body = route === 'sources' ? listSources() : await query(request, appId);
      status = 200;
      return json(request, 200, body);
    } catch (e) {
      const error = e instanceof ProtocolError ? e
        : e instanceof DOMException && e.name === 'TimeoutError' ? new ProtocolError('query_timeout', 'the query took too long')
        : undefined;
      if (error) {
        status = error.status;
        return json(request, status, error.toBody());
      }
      // Unexpected errors stay in the log; the client only learns that something failed.
      log({ level: 'error', path, appId, error: e instanceof Error ? e.stack ?? e.message : String(e) });
      status = 500;
      return json(request, 500, new ProtocolError('internal', 'internal error').toBody());
    } finally {
      log({ level: 'info', method: request.method, path, status, appId, ms: Date.now() - started });
    }
  };
}
