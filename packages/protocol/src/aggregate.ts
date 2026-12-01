import { ProtocolError } from './errors.ts';
import type { ColumnType } from './types.ts';

// The wire form:
//   aggregate := { groupBy?: key[], metrics: { name: metric }, orderBy?: [name, "asc"|"desc"][], limit?: n }
//   key       := ["geohash", precision] | ["get", column]
//   metric    := ["count"] | ["countDistinct", column] | [("sum"|"min"|"max"|"avg"), numberColumn]

export type MetricOp = 'count' | 'countDistinct' | 'sum' | 'min' | 'max' | 'avg';

export const METRIC_OPS: readonly MetricOp[] = ['count', 'countDistinct', 'sum', 'min', 'max', 'avg'];

export interface Metric {
  name: string;
  op: MetricOp;
  column?: string;
}

export interface ValidatedAggregate {
  grid?: { type: 'geohash'; precision: number };
  /** Group columns, in request order. */
  columns: string[];
  metrics: Metric[];
  orderBy: { key: string; desc: boolean }[];
  limit: number;
}

/** What a source can aggregate. Absent: it cannot. */
export interface AggregateShape {
  maxGroups: number;
  /** [min, max] geohash precision; absent: no grid grouping. */
  geohash?: [number, number];
  metrics: readonly MetricOp[];
}

/** The name grid cells take in properties and orderBy. */
export const CELL_KEY = 'cell';

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

const fail = (message: string): never => {
  throw new ProtocolError('bad_request', `aggregate: ${message}`);
};

export function parseAggregate(
  raw: unknown,
  columns: Readonly<Record<string, ColumnType>>,
  shape: AggregateShape | undefined,
): ValidatedAggregate {
  if (!shape) throw new ProtocolError('not_aggregatable', 'this source cannot aggregate');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!['groupBy', 'metrics', 'orderBy', 'limit'].includes(key)) fail(`unknown field "${key}"`);
  }

  const column = (name: unknown, where: string): string => {
    if (typeof name !== 'string') return fail(`${where}: expected a column name`);
    if (!Object.hasOwn(columns, name)) throw new ProtocolError('unknown_column', `aggregate.${where}: unknown column "${name}"`);
    return name;
  };

  let grid: ValidatedAggregate['grid'];
  const groupColumns: string[] = [];
  const groupBy = body.groupBy ?? [];
  if (!Array.isArray(groupBy)) fail('"groupBy" must be a list');
  (groupBy as unknown[]).forEach((key, i) => {
    const where = `groupBy[${i}]`;
    if (!Array.isArray(key) || key.length !== 2) return fail(`${where}: expected ["geohash", precision] or ["get", column]`);
    if (key[0] === 'geohash') {
      if (grid) fail('only one grid key is allowed');
      if (!shape.geohash) throw new ProtocolError('not_aggregatable', 'this source cannot group by geohash');
      const [min, max] = shape.geohash;
      if (!Number.isInteger(key[1]) || key[1] < min || key[1] > max) fail(`${where}: geohash precision must be an integer in [${min}, ${max}]`);
      grid = { type: 'geohash', precision: key[1] };
    } else if (key[0] === 'get') {
      const name = column(key[1], where);
      if (groupColumns.includes(name)) fail(`${where}: "${name}" is grouped twice`);
      groupColumns.push(name);
    } else {
      fail(`${where}: unsupported key "${String(key[0])}"`);
    }
  });

  const metrics: Metric[] = [];
  if (typeof body.metrics !== 'object' || body.metrics === null || Array.isArray(body.metrics)) fail('"metrics" must be an object');
  for (const [name, expr] of Object.entries(body.metrics as Record<string, unknown>)) {
    const where = `metrics.${name}`;
    if (!NAME.test(name) || name.startsWith('__')) fail(`${where}: names must match ${NAME} and not start with "__"`);
    if (name === CELL_KEY || groupColumns.includes(name)) fail(`${where}: the name collides with a group key`);
    if (!Array.isArray(expr) || typeof expr[0] !== 'string') return fail(`${where}: expected [op, column?]`);
    const op = expr[0] as MetricOp;
    if (!METRIC_OPS.includes(op)) fail(`${where}: unsupported metric "${op}"`);
    if (!shape.metrics.includes(op)) throw new ProtocolError('not_aggregatable', `this source cannot compute "${op}"`);
    if (op === 'count') {
      if (expr.length !== 1) fail(`${where}: "count" takes no column`);
      metrics.push({ name, op });
      continue;
    }
    if (expr.length !== 2) fail(`${where}: "${op}" takes one column`);
    const col = column(expr[1], where);
    if (op !== 'countDistinct' && columns[col] !== 'number') fail(`${where}: "${op}" needs a number column`);
    metrics.push({ name, op, column: col });
  }
  if (metrics.length === 0) fail('at least one metric is required');
  if (metrics.length > 16) fail('at most 16 metrics are allowed');

  const keys = new Set([...metrics.map(m => m.name), ...groupColumns, ...(grid ? [CELL_KEY] : [])]);
  const orderBy: ValidatedAggregate['orderBy'] = [];
  if (body.orderBy !== undefined) {
    if (!Array.isArray(body.orderBy)) fail('"orderBy" must be a list');
    (body.orderBy as unknown[]).forEach((entry, i) => {
      if (!Array.isArray(entry) || entry.length !== 2 || !keys.has(entry[0]) || (entry[1] !== 'asc' && entry[1] !== 'desc')) {
        fail(`orderBy[${i}]: expected [metric or group key, "asc" | "desc"]`);
      }
      orderBy.push({ key: (entry as string[])[0] as string, desc: (entry as string[])[1] === 'desc' });
    });
  }

  let limit = shape.maxGroups;
  if (body.limit !== undefined) {
    if (!Number.isInteger(body.limit) || (body.limit as number) < 1) fail('"limit" must be a positive integer');
    limit = Math.min(body.limit as number, shape.maxGroups);
  }

  return { ...(grid && { grid }), columns: groupColumns, metrics, orderBy, limit };
}
