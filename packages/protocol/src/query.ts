import { parseAggregate, type AggregateShape, type ValidatedAggregate } from './aggregate.ts';
import { ProtocolError } from './errors.ts';
import { countCells } from './geohash.ts';
import { DEFAULT_FILTER_LIMITS, parseFilter, type Condition, type FilterLimits } from './filter.ts';
import type { BBox, ColumnType } from './types.ts';

/** A request that has passed validation against one source. */
export interface ValidatedQuery {
  source: string;
  where?: Condition;
  bboxes: BBox[];
  select: string[];
  limit: number;
  cursor?: string;
  aggregate?: ValidatedAggregate;
}

export interface SourceShape {
  columns: Readonly<Record<string, ColumnType>>;
  maxLimit: number;
  defaultLimit?: number;
  aggregate?: AggregateShape;
}

const bad = (message: string): never => {
  throw new ProtocolError('bad_request', message);
};

/** The `source` field alone, read before the source's shape is known. */
export function readSourceId(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) bad('the body must be a JSON object');
  const source = (body as Record<string, unknown>).source;
  if (typeof source !== 'string' || source === '') bad('"source" must be a non-empty string');
  return source as string;
}

export function validateQuery(
  body: unknown,
  shape: SourceShape,
  filterLimits: FilterLimits = DEFAULT_FILTER_LIMITS,
): ValidatedQuery {
  const source = readSourceId(body);
  const raw = body as Record<string, unknown>;

  const known = new Set(['source', 'where', 'bbox', 'select', 'limit', 'cursor', 'aggregate']);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) bad(`unknown field "${key}"`);
  }

  const where = raw.where === undefined || raw.where === null
    ? undefined
    : parseFilter(raw.where, shape.columns, filterLimits);

  const bboxes = raw.bbox === undefined || raw.bbox === null ? [] : splitBBox(readBBox(raw.bbox));

  let select = Object.keys(shape.columns);
  if (raw.select !== undefined && raw.select !== null) {
    if (!Array.isArray(raw.select) || raw.select.some(c => typeof c !== 'string')) {
      bad('"select" must be an array of column names');
    }
    select = [...new Set(raw.select as string[])];
    for (const column of select) {
      if (!Object.hasOwn(shape.columns, column)) {
        throw new ProtocolError('unknown_column', `select: unknown column "${column}"`);
      }
    }
  }

  let limit = shape.defaultLimit ?? shape.maxLimit;
  if (raw.limit !== undefined && raw.limit !== null) {
    if (!Number.isInteger(raw.limit) || (raw.limit as number) < 1) bad('"limit" must be a positive integer');
    limit = Math.min(raw.limit as number, shape.maxLimit);
  }

  let cursor: string | undefined;
  if (raw.cursor !== undefined && raw.cursor !== null) {
    if (typeof raw.cursor !== 'string' || raw.cursor === '') bad('"cursor" must be a string');
    cursor = raw.cursor as string;
  }

  let aggregate: ValidatedAggregate | undefined;
  if (raw.aggregate !== undefined && raw.aggregate !== null) {
    for (const key of ['select', 'cursor', 'limit']) {
      if (raw[key] !== undefined && raw[key] !== null) bad(`"${key}" cannot be combined with "aggregate"`);
    }
    aggregate = parseAggregate(raw.aggregate, shape.columns, shape.aggregate);
    if (aggregate.grid) {
      // A grid the source could never return whole is refused rather than cut
      // short. A smaller `limit` is the caller's choice (e.g. top cells by count).
      const cells = countCells(bboxes.length > 0 ? bboxes : [[-180, -90, 180, 90]], aggregate.grid.precision);
      const maxGroups = shape.aggregate?.maxGroups ?? 0;
      if (cells > maxGroups) {
        throw new ProtocolError(
          'too_many_groups',
          `the bbox spans ${cells} geohash cells at precision ${aggregate.grid.precision}; this source returns at most ${maxGroups}`,
        );
      }
    }
    select = [];
    limit = aggregate.limit;
  }

  return { source, ...(where && { where }), bboxes, select, limit, ...(cursor && { cursor }), ...(aggregate && { aggregate }) };
}

function readBBox(value: unknown): BBox {
  if (!Array.isArray(value) || value.length !== 4 || value.some(n => typeof n !== 'number' || !Number.isFinite(n))) {
    return bad('"bbox" must be [west, south, east, north]');
  }
  const [west, south, east, north] = value as BBox;
  if (west < -180 || west > 180 || east < -180 || east > 180) bad('bbox longitudes must be within [-180, 180]');
  if (south < -90 || north > 90 || south > north) bad('bbox latitudes must satisfy -90 <= south <= north <= 90');
  return [west, south, east, north];
}

/** A box with west > east crosses the antimeridian; split it into two that don't. */
export function splitBBox(bbox: BBox): BBox[] {
  const [west, south, east, north] = bbox;
  if (west <= east) return [bbox];
  return [[west, south, 180, north], [-180, south, east, north]];
}
