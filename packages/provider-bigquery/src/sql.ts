import { CELL_KEY, widenToCells, type BBox, type Condition, type Metric, type Scalar, type ValidatedQuery } from '@mapconductor/cloud-protocol';

// Compiles a validated query to GoogleSQL. Identifiers come only from the
// policy and are checked before they are quoted; every value is a named
// query parameter.

export interface TableConfig {
  table: string;
  id: string;
  geometry: string;
  /** Rows a query may return over all its pages. */
  maxRows: number;
}

/** A pre-aggregated table the proxy may answer aggregate queries from. */
export interface Rollup {
  table: string;
  geohash: number;
  dimensions: string[];
  /** Columns with HyperLogLog++ sketches, for countDistinct. */
  distinct: string[];
  /** Number columns with sum, min, max and non-null count, for sum/min/max/avg. */
  measures: string[];
  /** Dimensions to cluster on before the cell centre, most selective filter first. */
  clusterBy: string[];
  /** An integer dimension to range-partition on, so filters on it read only their partitions. */
  partitionBy?: { column: string; start: number; end: number; interval: number };
}

export interface QueryParameter {
  name: string;
  parameterType: { type: string; arrayType?: { type: string } };
  parameterValue: { value?: string; arrayValues?: { value: string }[] };
}

export const ID_ALIAS = '__mc_id';
export const GEOMETRY_ALIAS = '__mc_geometry';
export const CELL_ALIAS = '__mc_cell';

const TABLE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_-]+$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isTableName = (s: string) => TABLE.test(s);
export const isColumnName = (s: string) => COLUMN.test(s) && !s.startsWith('__');

const ident = (name: string): string => {
  if (!COLUMN.test(name)) throw new Error(`refusing to quote "${name}" as a column`);
  return `\`${name}\``;
};

const table = (name: string): string => {
  if (!isTableName(name)) throw new Error(`refusing to quote "${name}" as a table`);
  return `\`${name}\``;
};

function parameters() {
  const params: QueryParameter[] = [];
  const param = (value: Exclude<Scalar, null>): string => {
    const name = `p${params.length}`;
    params.push({ name, parameterType: { type: scalarType([value]) }, parameterValue: { value: String(value) } });
    return `@${name}`;
  };
  const arrayParam = (values: Exclude<Scalar, null>[]): string => {
    const name = `p${params.length}`;
    params.push({
      name,
      parameterType: { type: 'ARRAY', arrayType: { type: scalarType(values) } },
      parameterValue: { arrayValues: values.map(v => ({ value: String(v) })) },
    });
    return `@${name}`;
  };

  // NULLs follow MapLibre: a comparison with a missing value is false,
  // except != which is true. Outside any NOT, a NULL comparison already drops
  // the row like FALSE does, so plain predicates are emitted there; BigQuery
  // only prunes partitions and clusters on those. Under NOT, COALESCE keeps
  // NOT NULL from staying NULL.
  const condition = (c: Condition, negated = false): string => {
    const guard = (predicate: string) => (negated ? `COALESCE(${predicate}, FALSE)` : `(${predicate})`);
    switch (c.op) {
      case 'and':
        return `(${c.args.map(a => condition(a, negated)).join(' AND ')})`;
      case 'or':
        return `(${c.args.map(a => condition(a, negated)).join(' OR ')})`;
      case 'not':
        return `(NOT ${condition(c.arg, !negated)})`;
      case 'in':
        return guard(`${ident(c.column)} IN UNNEST(${arrayParam(c.values)})`);
      case 'cmp': {
        const column = ident(c.column);
        if (c.value === null) return c.cmp === '==' ? `(${column} IS NULL)` : `(${column} IS NOT NULL)`;
        if (c.cmp === '!=') return `(${column} IS DISTINCT FROM ${param(c.value)})`;
        const op = c.cmp === '==' ? '=' : c.cmp;
        return guard(`${column} ${op} ${param(c.value)}`);
      }
    }
  };

  // ST_INTERSECTSBOX treats the box as a lat/lng rectangle; a polygon would
  // get geodesic edges that bulge over large spans.
  const boxes = (geometry: string, bboxes: BBox[]): string =>
    `(${bboxes.map(([w, s, e, n]) => `ST_INTERSECTSBOX(${geometry}, ${param(w)}, ${param(s)}, ${param(e)}, ${param(n)})`).join(' OR ')})`;

  return { params, condition, boxes };
}

export function compile(query: ValidatedQuery, config: TableConfig): { sql: string; params: QueryParameter[] } {
  const { params, condition, boxes } = parameters();
  const geometry = ident(config.geometry);
  const where: string[] = [];
  if (query.bboxes.length > 0) where.push(boxes(geometry, query.bboxes));
  if (query.where) where.push(condition(query.where));

  const columns = [
    `${ident(config.id)} AS ${ID_ALIAS}`,
    `ST_ASGEOJSON(${geometry}) AS ${GEOMETRY_ALIAS}`,
    ...query.select.map(ident),
  ];
  // One extra row tells a full last page from a capped one.
  const limit = Math.floor(config.maxRows) + 1;
  const sql = [
    `SELECT ${columns.join(', ')}`,
    `FROM ${table(config.table)}`,
    ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
    `LIMIT ${limit}`,
  ].join('\n');
  return { sql, params };
}

export interface AggregatePlan {
  sql: string;
  params: QueryParameter[];
  /** Metrics that are estimates. */
  approximate: string[];
  spatial: 'cells' | 'exact';
}

/** Compiles an aggregate query against the raw table, or against a rollup when one is given. */
export function compileAggregate(query: ValidatedQuery, config: TableConfig, rollup?: Rollup): AggregatePlan {
  const aggregate = query.aggregate;
  if (!aggregate) throw new Error('not an aggregate query');
  const { params, condition, boxes } = parameters();
  const grid = aggregate.grid;

  const select: string[] = [];
  const groupBy: string[] = [];
  if (grid) {
    select.push(rollup
      ? (grid.precision === rollup.geohash ? `cell AS ${CELL_ALIAS}` : `SUBSTR(cell, 1, ${grid.precision}) AS ${CELL_ALIAS}`)
      : `ST_GEOHASH(${ident(config.geometry)}, ${grid.precision}) AS ${CELL_ALIAS}`);
    groupBy.push(CELL_ALIAS);
  }
  for (const column of aggregate.columns) {
    select.push(ident(column));
    groupBy.push(ident(column));
  }
  const approximate: string[] = [];
  for (const metric of aggregate.metrics) {
    select.push(`${metricSql(metric, rollup)} AS ${ident(metric.name)}`);
    if (rollup && metric.op === 'countDistinct') approximate.push(metric.name);
  }

  // With a grid, the bbox selects whole cells: points (or rollup cell
  // centres) are tested against the box widened to cell boundaries. Rollup
  // cells are tested by their centre either way.
  const where: string[] = [];
  const spatial: AggregatePlan['spatial'] = grid || rollup ? 'cells' : 'exact';
  const location = rollup ? 'center' : ident(config.geometry);
  if (query.bboxes.length > 0) {
    where.push(boxes(location, grid ? query.bboxes.map(b => widenToCells(b, grid.precision)) : query.bboxes));
  } else if (grid && !rollup) {
    where.push(`${location} IS NOT NULL`);
  }
  if (query.where) where.push(condition(query.where));

  const order = aggregate.orderBy.map(({ key, desc }) =>
    `${key === CELL_KEY ? CELL_ALIAS : ident(key)} ${desc ? 'DESC' : 'ASC'}`);

  const sql = [
    `SELECT ${select.join(', ')}`,
    `FROM ${table(rollup ? rollup.table : config.table)}`,
    ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
    ...(groupBy.length > 0 ? [`GROUP BY ${groupBy.join(', ')}`] : []),
    ...(order.length > 0 ? [`ORDER BY ${order.join(', ')}`] : []),
    // One extra group tells a complete result from a truncated one.
    `LIMIT ${aggregate.limit + 1}`,
  ].join('\n');
  return { sql, params, approximate, spatial };
}

function metricSql(metric: Metric, rollup?: Rollup): string {
  const column = metric.column === undefined ? '' : metric.column;
  if (!rollup) {
    switch (metric.op) {
      case 'count': return 'COUNT(*)';
      case 'countDistinct': return `COUNT(DISTINCT ${ident(column)})`;
      case 'sum': return `SUM(${ident(column)})`;
      case 'min': return `MIN(${ident(column)})`;
      case 'max': return `MAX(${ident(column)})`;
      case 'avg': return `AVG(${ident(column)})`;
    }
  }
  switch (metric.op) {
    case 'count': return 'SUM(__count)';
    case 'countDistinct': return `HLL_COUNT.MERGE(${ident(`__hll_${column}`)})`;
    case 'sum': return `SUM(${ident(`__sum_${column}`)})`;
    case 'min': return `MIN(${ident(`__min_${column}`)})`;
    case 'max': return `MAX(${ident(`__max_${column}`)})`;
    case 'avg': return `SAFE_DIVIDE(SUM(${ident(`__sum_${column}`)}), SUM(${ident(`__n_${column}`)}))`;
  }
}

/** Columns a condition reads. */
export function conditionColumns(c: Condition, into = new Set<string>()): Set<string> {
  switch (c.op) {
    case 'and':
    case 'or':
      c.args.forEach(a => conditionColumns(a, into));
      break;
    case 'not':
      conditionColumns(c.arg, into);
      break;
    default:
      into.add(c.column);
  }
  return into;
}

/** Whether a rollup holds everything this aggregate query reads. */
export function rollupAnswers(rollup: Rollup, query: ValidatedQuery): boolean {
  const aggregate = query.aggregate;
  if (!aggregate) return false;
  if (aggregate.grid && aggregate.grid.precision > rollup.geohash) return false;
  const dims = new Set(rollup.dimensions);
  if (!aggregate.columns.every(c => dims.has(c))) return false;
  if (query.where && ![...conditionColumns(query.where)].every(c => dims.has(c))) return false;
  return aggregate.metrics.every(m =>
    m.op === 'count'
    || (m.op === 'countDistinct' ? rollup.distinct.includes(m.column ?? '') : rollup.measures.includes(m.column ?? '')));
}

/** The statement that builds a rollup from the raw table. */
export function rollupSql(config: TableConfig, rollup: Rollup): string {
  const geometry = ident(config.geometry);
  const dims = rollup.dimensions.map(ident);
  const aggregates = [
    'COUNT(*) AS __count',
    ...rollup.distinct.map(c => `HLL_COUNT.INIT(${ident(c)}) AS ${ident(`__hll_${c}`)}`),
    ...rollup.measures.flatMap(c => [
      `SUM(${ident(c)}) AS ${ident(`__sum_${c}`)}`,
      `MIN(${ident(c)}) AS ${ident(`__min_${c}`)}`,
      `MAX(${ident(c)}) AS ${ident(`__max_${c}`)}`,
      `COUNT(${ident(c)}) AS ${ident(`__n_${c}`)}`,
    ]),
  ];
  // GEOGRAPHY cannot be grouped, so the cell centre is added after grouping.
  return [
    `CREATE OR REPLACE TABLE ${table(rollup.table)}`,
    ...(rollup.partitionBy
      ? [`PARTITION BY RANGE_BUCKET(${ident(rollup.partitionBy.column)}, GENERATE_ARRAY(${rollup.partitionBy.start}, ${rollup.partitionBy.end}, ${rollup.partitionBy.interval}))`]
      : []),
    `CLUSTER BY ${[...rollup.clusterBy.map(ident), 'center'].join(', ')}`,
    'AS',
    'SELECT cell, ST_GEOGPOINTFROMGEOHASH(cell) AS center, * EXCEPT (cell)',
    'FROM (',
    `  SELECT ST_GEOHASH(${geometry}, ${rollup.geohash}) AS cell${dims.map(d => `, ${d}`).join('')},`,
    `    ${aggregates.join(',\n    ')}`,
    `  FROM ${table(config.table)}`,
    `  WHERE ${geometry} IS NOT NULL`,
    `  GROUP BY cell${dims.map(d => `, ${d}`).join('')}`,
    ')',
  ].join('\n');
}

function scalarType(values: Exclude<Scalar, null>[]): string {
  const first = values[0];
  if (typeof first === 'string') return 'STRING';
  if (typeof first === 'boolean') return 'BOOL';
  return values.every(v => Number.isSafeInteger(v)) ? 'INT64' : 'FLOAT64';
}
