import { randomUUID } from 'node:crypto';
import {
  CELL_KEY,
  geohashPolygon,
  METRIC_OPS,
  ProtocolError,
  type Feature,
  type GeoJsonGeometry,
  type SourceShape,
  type ValidatedQuery,
} from '@mapconductor/cloud-protocol';
import { PolicyError, type Provider, type SourceResult } from '@mapconductor/cloud-server-core';
import {
  CELL_ALIAS,
  compile,
  compileAggregate,
  GEOMETRY_ALIAS,
  ID_ALIAS,
  isColumnName,
  isTableName,
  rollupAnswers,
  type QueryParameter,
  type Rollup,
  type TableConfig,
} from './sql.ts';
import { convert, type Cell, type Field } from './values.ts';

const API = 'https://bigquery.googleapis.com/bigquery/v2';
const POLL_MS = 10_000;
const TABLE_SIZE_TTL_MS = 60 * 60 * 1000;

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

export interface SourceConfig extends TableConfig {
  maxBytesBilled: number;
  billingProject?: string;
  location?: string;
  maxGroups: number;
  geohash: [number, number];
  rollups: Rollup[];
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
    createSource(id, baseShape, raw) {
      const config = readSourceConfig(id, baseShape, raw);
      const shape: SourceShape = {
        ...baseShape,
        aggregate: { maxGroups: config.maxGroups, geohash: config.geohash, metrics: METRIC_OPS },
      };
      const label = id.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const sizes = tableSizes(config.rollups.map(r => r.table));

      const start = async (sql: string, params: QueryParameter[], maxResults: number, signal: AbortSignal) => {
        const { transport, projectId } = await resolve();
        const project = config.billingProject ?? (await projectId());
        const results = await call(transport, {
          method: 'POST',
          url: `${API}/projects/${encodeURIComponent(project)}/queries`,
          body: {
            query: sql,
            useLegacySql: false,
            parameterMode: 'NAMED',
            queryParameters: params,
            maxResults,
            timeoutMs: POLL_MS,
            maximumBytesBilled: String(config.maxBytesBilled),
            formatOptions: { useInt64Timestamp: true },
            requestId: randomUUID(),
            labels: { mapconductor_source: label },
            ...(config.location && { location: config.location }),
          },
          signal,
        });
        return complete(transport, results, maxResults, signal);
      };

      const aggregate = async (query: ValidatedQuery, signal: AbortSignal): Promise<SourceResult> => {
        const { transport } = await resolve();
        // The smallest rollup that holds everything the query reads, else the raw table.
        const candidates = config.rollups.filter(r => rollupAnswers(r, query));
        let rollup: Rollup | undefined;
        if (candidates.length > 0) {
          const bytes = await sizes(transport, signal);
          rollup = candidates.reduce((best, r) => (size(r, bytes) < size(best, bytes) ? r : best));
        }
        const plan = compileAggregate(query, config, rollup);
        const limit = query.aggregate?.limit ?? 0;
        const results = await start(plan.sql, plan.params, limit + 1, signal);
        const fields = results.schema?.fields ?? [];
        const rows = results.rows ?? [];
        const grouped = (query.aggregate?.columns.length ?? 0) > 0;
        return {
          features: rows.slice(0, limit).map(row => toGroup(row, fields, grouped)),
          truncated: rows.length > limit || results.pageToken !== undefined,
          stats: stats(results),
          aggregate: { approximate: plan.approximate, spatial: plan.spatial },
        };
      };

      return {
        shape,
        capabilities: {
          bbox: true,
          near: false,
          where: 'server',
          maxLimit: shape.maxLimit,
          aggregate: { grids: { geohash: config.geohash }, metrics: [...METRIC_OPS], maxGroups: config.maxGroups },
        },
        async query(query, page, signal): Promise<SourceResult> {
          if (query.aggregate) return aggregate(query, signal);
          const { transport } = await resolve();
          let results: QueryResults;
          let offset = 0;
          if (page === undefined) {
            const { sql, params } = compile(query, config);
            results = await start(sql, params, query.limit, signal);
          } else {
            const p = page as Page;
            offset = p.offset;
            results = await complete(transport, await getResults(transport, p, query.limit, p.token, signal), query.limit, signal);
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
            ...(page === undefined && { stats: stats(results) }),
          };
        },
      };
    },
  };
}

async function complete(transport: Transport, first: QueryResults, maxResults: number, signal: AbortSignal): Promise<QueryResults> {
  let results = first;
  while (!results.jobComplete) {
    const ref = results.jobReference;
    if (!ref) throw new Error('BigQuery returned an incomplete job without a reference');
    results = await getResults(
      transport,
      { project: ref.projectId, job: ref.jobId, ...(ref.location && { location: ref.location }), token: '', offset: 0 },
      maxResults,
      undefined,
      signal,
    );
  }
  // Statistics come with the first response only.
  return { ...results, totalBytesProcessed: first.totalBytesProcessed ?? results.totalBytesProcessed, totalBytesBilled: first.totalBytesBilled ?? results.totalBytesBilled };
}

function stats(results: QueryResults): SourceResult['stats'] {
  return {
    ...(results.totalBytesProcessed !== undefined && { bytesProcessed: Number(results.totalBytesProcessed) }),
    ...(results.totalBytesBilled !== undefined && { bytesBilled: Number(results.totalBytesBilled) }),
  };
}

/** Rollup sizes in bytes, read from table metadata (free) and refreshed hourly. */
function tableSizes(tables: string[]) {
  let cached: { at: number; bytes: Map<string, number> } | undefined;
  return async (transport: Transport, signal: AbortSignal): Promise<Map<string, number>> => {
    if (cached && Date.now() - cached.at < TABLE_SIZE_TTL_MS) return cached.bytes;
    const bytes = new Map<string, number>();
    await Promise.all(tables.map(async name => {
      const [project, dataset, table] = name.split('.') as [string, string, string];
      try {
        const meta = await transport({
          method: 'GET',
          url: `${API}/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}?fields=numBytes`,
          signal,
        }) as { numBytes?: string };
        if (meta.numBytes !== undefined) bytes.set(name, Number(meta.numBytes));
      } catch (e) {
        console.error(JSON.stringify({ level: 'warn', provider: 'bigquery', message: `could not read the size of ${name}`, error: String(e) }));
      }
    }));
    cached = { at: Date.now(), bytes };
    return bytes;
  };
}

// Unknown sizes rank by precision: coarser rollups are smaller.
const size = (rollup: Rollup, bytes: Map<string, number>) => bytes.get(rollup.table) ?? Number.MAX_SAFE_INTEGER / 64 * rollup.geohash;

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

function toGroup(row: { f: Cell[] }, fields: Field[], grouped: boolean): Feature {
  const properties: Record<string, unknown> = {};
  let cell: string | undefined;
  fields.forEach((field, i) => {
    const value = row.f[i]?.v;
    if (field.name === CELL_ALIAS) {
      cell = typeof value === 'string' ? value : undefined;
      properties[CELL_KEY] = cell ?? null;
    } else {
      properties[field.name] = convert(value, field);
    }
  });
  return {
    type: 'Feature',
    // A cell is unique only when nothing else is grouped with it.
    ...(cell !== undefined && !grouped && { id: cell }),
    properties,
    geometry: cell ? geohashPolygon(cell) : null,
  };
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

/** Reads a source's BigQuery settings from its policy entry. */
export function readSourceConfig(id: string, shape: SourceShape, raw: Record<string, unknown>): SourceConfig {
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

  const maxGroups = raw.maxGroups ?? 5000;
  if (!Number.isSafeInteger(maxGroups) || (maxGroups as number) < 1) throw new PolicyError(`${path}.maxGroups must be a positive integer`);
  const grid = (raw.grid ?? {}) as { geohash?: { minPrecision?: unknown; maxPrecision?: unknown } };
  const precision = (v: unknown, fallback: number, key: string) => {
    if (v === undefined) return fallback;
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 12) throw new PolicyError(`${path}.grid.geohash.${key} must be an integer in [1, 12]`);
    return v as number;
  };
  const geohash: [number, number] = [
    precision(grid.geohash?.minPrecision, 1, 'minPrecision'),
    precision(grid.geohash?.maxPrecision, 7, 'maxPrecision'),
  ];
  if (geohash[0] > geohash[1]) throw new PolicyError(`${path}.grid.geohash.minPrecision exceeds maxPrecision`);

  const rollups = readRollups(path, raw.rollups, shape);

  return {
    table, id: idColumn, geometry,
    maxBytesBilled: maxBytesBilled as number,
    maxRows: maxRows as number,
    ...(billingProject && { billingProject }),
    ...(location && { location }),
    maxGroups: maxGroups as number,
    geohash,
    rollups,
  };
}

function readRollups(path: string, raw: unknown, shape: SourceShape): Rollup[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new PolicyError(`${path}.rollups must be a list`);
  return raw.map((entry, i): Rollup => {
    const at = `${path}.rollups[${i}]`;
    const r = (entry ?? {}) as Record<string, unknown>;
    if (typeof r.table !== 'string' || !isTableName(r.table)) throw new PolicyError(`${at}.table must be project.dataset.table`);
    if (!Number.isInteger(r.geohash) || (r.geohash as number) < 1 || (r.geohash as number) > 12) {
      throw new PolicyError(`${at}.geohash must be an integer in [1, 12]`);
    }
    const list = (key: string, numbersOnly = false): string[] => {
      const v = r[key] ?? [];
      if (!Array.isArray(v) || v.some(c => typeof c !== 'string')) throw new PolicyError(`${at}.${key} must be a list of columns`);
      for (const c of v as string[]) {
        if (!Object.hasOwn(shape.columns, c)) throw new PolicyError(`${at}.${key}: "${c}" is not a column of the source`);
        if (numbersOnly && shape.columns[c] !== 'number') throw new PolicyError(`${at}.${key}: "${c}" is not a number column`);
      }
      return v as string[];
    };
    const dimensions = list('dimensions');
    const clusterBy = list('clusterBy');
    for (const c of clusterBy) {
      if (!dimensions.includes(c)) throw new PolicyError(`${at}.clusterBy: "${c}" is not one of the rollup's dimensions`);
    }
    // BigQuery clusters on at most four columns; the cell centre takes one.
    if (clusterBy.length > 3) throw new PolicyError(`${at}.clusterBy: at most three columns`);
    let partitionBy: Rollup['partitionBy'];
    if (r.partitionBy !== undefined) {
      const pb = (r.partitionBy ?? {}) as Record<string, unknown>;
      const column = pb.column;
      if (typeof column !== 'string' || !dimensions.includes(column) || shape.columns[column] !== 'number') {
        throw new PolicyError(`${at}.partitionBy.column must be one of the rollup's number dimensions`);
      }
      const [start, end, interval] = [pb.start, pb.end, pb.interval ?? 1];
      if (![start, end, interval].every(Number.isSafeInteger) || (interval as number) < 1 || (end as number) <= (start as number)) {
        throw new PolicyError(`${at}.partitionBy needs integer start < end and a positive interval`);
      }
      // BigQuery allows at most 10,000 partitions per table.
      if (((end as number) - (start as number)) / (interval as number) > 10_000) {
        throw new PolicyError(`${at}.partitionBy spans more than 10,000 partitions`);
      }
      partitionBy = { column, start: start as number, end: end as number, interval: interval as number };
    }
    return {
      table: r.table,
      geohash: r.geohash as number,
      dimensions,
      distinct: list('distinct'),
      measures: list('measures', true),
      clusterBy,
      ...(partitionBy && { partitionBy }),
    };
  });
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
