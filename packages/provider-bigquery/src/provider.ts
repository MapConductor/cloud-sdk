import { randomUUID } from 'node:crypto';
import { ProtocolError, type Feature, type GeoJsonGeometry, type SourceShape } from '@mapconductor/cloud-protocol';
import { PolicyError, type Provider, type SourceResult } from '@mapconductor/cloud-server-core';
import { compile, GEOMETRY_ALIAS, ID_ALIAS, isColumnName, isTableName, type TableConfig } from './sql.ts';
import { convert, type Cell, type Field } from './values.ts';

const API = 'https://bigquery.googleapis.com/bigquery/v2';
const POLL_MS = 10_000;

export interface TransportRequest {
  method: 'GET' | 'POST';
  url: string;
  body?: unknown;
  signal: AbortSignal;
}

/** Performs an authenticated BigQuery REST call and resolves to the JSON body. */
export type Transport = (request: TransportRequest) => Promise<unknown>;

/** A BigQuery API error. `reason` is the first entry of `error.errors[].reason`. */
export class BigQueryApiError extends Error {
  readonly status: number;
  readonly reason: string | undefined;

  constructor(status: number, reason: string | undefined, message: string) {
    super(message);
    this.name = 'BigQueryApiError';
    this.status = status;
    this.reason = reason;
  }
}

interface QueryResults {
  jobComplete?: boolean;
  jobReference?: { projectId: string; jobId: string; location?: string };
  schema?: { fields: Field[] };
  rows?: { f: Cell[] }[];
  pageToken?: string;
  totalBytesProcessed?: string;
  totalBytesBilled?: string;
}

interface Page {
  project: string;
  job: string;
  location?: string;
  token: string;
  /** Rows already returned by earlier pages. */
  offset: number;
}

interface SourceConfig extends TableConfig {
  maxBytesBilled: number;
  billingProject?: string;
  location?: string;
}

export interface BigQueryProviderOptions {
  /** Defaults to Application Default Credentials through google-auth-library. */
  transport?: Transport;
  /** The project billed for queries when a source sets no billingProject. Defaults to the credentials' project. */
  projectId?: () => Promise<string>;
}

export function bigqueryProvider(options: BigQueryProviderOptions = {}): Provider {
  let defaults: Promise<{ transport: Transport; projectId: () => Promise<string> }> | undefined;
  const resolve = () => (defaults ??= options.transport && options.projectId
    ? Promise.resolve({ transport: options.transport, projectId: options.projectId })
    : adcDefaults().then(d => ({ transport: options.transport ?? d.transport, projectId: options.projectId ?? d.projectId })));

  return {
    createSource(id, shape, raw) {
      const config = readConfig(id, shape, raw);
      return {
        shape,
        capabilities: { bbox: true, near: false, where: 'server', maxLimit: shape.maxLimit },
        async query(query, page, signal): Promise<SourceResult> {
          const { transport, projectId } = await resolve();
          let results: QueryResults;
          let offset = 0;
          if (page === undefined) {
            const { sql, params } = compile(query, config);
            const project = config.billingProject ?? (await projectId());
            results = await call(transport, {
              method: 'POST',
              url: `${API}/projects/${encodeURIComponent(project)}/queries`,
              body: {
                query: sql,
                useLegacySql: false,
                parameterMode: 'NAMED',
                queryParameters: params,
                maxResults: query.limit,
                timeoutMs: POLL_MS,
                maximumBytesBilled: String(config.maxBytesBilled),
                formatOptions: { useInt64Timestamp: true },
                requestId: randomUUID(),
                labels: { mapconductor_source: id.toLowerCase().replace(/[^a-z0-9_-]/g, '_') },
                ...(config.location && { location: config.location }),
              },
              signal,
            });
          } else {
            const p = page as Page;
            offset = p.offset;
            results = await getResults(transport, p, query.limit, p.token, signal);
          }

          while (!results.jobComplete) {
            const ref = results.jobReference;
            if (!ref) throw new Error('BigQuery returned an incomplete job without a reference');
            results = await getResults(
              transport,
              { project: ref.projectId, job: ref.jobId, ...(ref.location && { location: ref.location }), token: '', offset },
              query.limit,
              undefined,
              signal,
            );
          }

          const fields = results.schema?.fields ?? [];
          const rows = results.rows ?? [];
          const room = Math.max(0, config.maxRows - offset);
          const capped = rows.length > room;
          const features = rows.slice(0, room).map(row => toFeature(row, fields));
          const ref = results.jobReference;
          const token = results.pageToken;
          const more = !capped && token !== undefined && offset + features.length < config.maxRows;

          return {
            features,
            truncated: capped || token !== undefined,
            ...(more && ref && token && {
              next: {
                project: ref.projectId,
                job: ref.jobId,
                ...(ref.location && { location: ref.location }),
                token,
                offset: offset + features.length,
              } satisfies Page,
            }),
            ...(page === undefined && {
              stats: {
                ...(results.totalBytesProcessed !== undefined && { bytesProcessed: Number(results.totalBytesProcessed) }),
                ...(results.totalBytesBilled !== undefined && { bytesBilled: Number(results.totalBytesBilled) }),
              },
            }),
          };
        },
      };
    },
  };
}

function getResults(transport: Transport, page: Page, limit: number, token: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams({
    maxResults: String(limit),
    timeoutMs: String(POLL_MS),
    'formatOptions.useInt64Timestamp': 'true',
  });
  if (page.location) params.set('location', page.location);
  if (token) params.set('pageToken', token);
  return call(transport, {
    method: 'GET',
    url: `${API}/projects/${encodeURIComponent(page.project)}/queries/${encodeURIComponent(page.job)}?${params}`,
    signal,
  });
}

async function call(transport: Transport, request: TransportRequest): Promise<QueryResults> {
  try {
    return (await transport(request)) as QueryResults;
  } catch (e) {
    if (e instanceof BigQueryApiError) {
      if (e.reason === 'bytesBilledLimitExceeded') {
        throw new ProtocolError('query_too_expensive', 'the query would scan more data than this source allows');
      }
      if (e.reason === 'rateLimitExceeded' || e.reason === 'quotaExceeded') {
        throw new ProtocolError('rate_limited', 'the data service is busy; try again later');
      }
      // The message may name tables or projects; keep it in the server log.
      console.error(JSON.stringify({ level: 'error', provider: 'bigquery', status: e.status, reason: e.reason, message: e.message }));
      throw new ProtocolError('upstream_error', 'the data service rejected the query');
    }
    throw e;
  }
}

function toFeature(row: { f: Cell[] }, fields: Field[]): Feature {
  const properties: Record<string, unknown> = {};
  let id: unknown;
  let geometry: GeoJsonGeometry | null = null;
  fields.forEach((field, i) => {
    const value = row.f[i]?.v;
    if (field.name === ID_ALIAS) id = convert(value, field);
    else if (field.name === GEOMETRY_ALIAS) geometry = typeof value === 'string' ? JSON.parse(value) : null;
    else properties[field.name] = convert(value, field);
  });
  return {
    type: 'Feature',
    ...((typeof id === 'string' || typeof id === 'number') && { id }),
    properties,
    geometry,
  };
}

function readConfig(id: string, shape: SourceShape, raw: Record<string, unknown>): SourceConfig {
  const path = `sources.${id}`;
  const str = (key: string, check: (s: string) => boolean, what: string): string => {
    const v = raw[key];
    if (typeof v !== 'string' || !check(v)) throw new PolicyError(`${path}.${key} must be ${what}`);
    return v;
  };
  const table = str('table', isTableName, 'a table as project.dataset.table');
  const idColumn = str('id', isColumnName, 'a column name');
  const geometry = str('geometry', isColumnName, 'a GEOGRAPHY column name');
  for (const column of Object.keys(shape.columns)) {
    if (!isColumnName(column)) throw new PolicyError(`${path}.columns.${column} is not a usable BigQuery column name`);
  }
  // No default: every BigQuery source states what a single query may cost.
  const maxBytesBilled = raw.maxBytesBilled;
  if (!Number.isSafeInteger(maxBytesBilled) || (maxBytesBilled as number) < 1) {
    throw new PolicyError(`${path}.maxBytesBilled is required: the most bytes one query may bill`);
  }
  const maxRows = raw.maxRows ?? 10_000;
  if (!Number.isSafeInteger(maxRows) || (maxRows as number) < 1) throw new PolicyError(`${path}.maxRows must be a positive integer`);
  const optional = (key: string) => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || !/^[A-Za-z0-9_-]+$/.test(v)) throw new PolicyError(`${path}.${key} is not valid`);
    return v;
  };
  const billingProject = optional('billingProject');
  const location = optional('location');
  return {
    table, id: idColumn, geometry,
    maxBytesBilled: maxBytesBilled as number,
    maxRows: maxRows as number,
    ...(billingProject && { billingProject }),
    ...(location && { location }),
  };
}

async function adcDefaults(): Promise<{ transport: Transport; projectId: () => Promise<string> }> {
  const { GoogleAuth } = await import('google-auth-library');
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/bigquery'] });
  return {
    projectId: () => auth.getProjectId(),
    transport: async ({ method, url, body, signal }) => {
      const client = await auth.getClient();
      try {
        const res = await client.request({ method, url, ...(body !== undefined && { data: body }), signal });
        return res.data;
      } catch (e) {
        const response = (e as { response?: { status: number; data?: { error?: { message?: string; errors?: { reason?: string }[] } } } }).response;
        if (response) {
          const err = response.data?.error;
          throw new BigQueryApiError(response.status, err?.errors?.[0]?.reason, err?.message ?? `HTTP ${response.status}`);
        }
        throw e;
      }
    },
  };
}
