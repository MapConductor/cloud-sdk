import type { BBox, Condition, Scalar, ValidatedQuery } from '@mapconductor/cloud-protocol';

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

export interface QueryParameter {
  name: string;
  parameterType: { type: string; arrayType?: { type: string } };
  parameterValue: { value?: string; arrayValues?: { value: string }[] };
}

export const ID_ALIAS = '__mc_id';
export const GEOMETRY_ALIAS = '__mc_geometry';

const TABLE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_-]+$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isTableName = (s: string) => TABLE.test(s);
export const isColumnName = (s: string) => COLUMN.test(s) && !s.startsWith('__mc_');

const ident = (name: string): string => {
  if (!isColumnName(name)) throw new Error(`refusing to quote "${name}" as a column`);
  return `\`${name}\``;
};

export function compile(query: ValidatedQuery, config: TableConfig): { sql: string; params: QueryParameter[] } {
  if (!isTableName(config.table)) throw new Error(`refusing to quote "${config.table}" as a table`);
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
  // except != which is true. COALESCE keeps NOT from turning NULL into NULL.
  const condition = (c: Condition): string => {
    switch (c.op) {
      case 'and':
        return `(${c.args.map(condition).join(' AND ')})`;
      case 'or':
        return `(${c.args.map(condition).join(' OR ')})`;
      case 'not':
        return `(NOT ${condition(c.arg)})`;
      case 'in':
        return `COALESCE(${ident(c.column)} IN UNNEST(${arrayParam(c.values)}), FALSE)`;
      case 'cmp': {
        const column = ident(c.column);
        if (c.value === null) return c.cmp === '==' ? `(${column} IS NULL)` : `(${column} IS NOT NULL)`;
        if (c.cmp === '!=') return `(${column} IS DISTINCT FROM ${param(c.value)})`;
        const op = c.cmp === '==' ? '=' : c.cmp;
        return `COALESCE(${column} ${op} ${param(c.value)}, FALSE)`;
      }
    }
  };

  const geometry = ident(config.geometry);
  const where: string[] = [];
  if (query.bboxes.length > 0) {
    where.push(`(${query.bboxes.map(box => bboxTest(geometry, box, param)).join(' OR ')})`);
  }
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
    `FROM \`${config.table}\``,
    ...(where.length > 0 ? [`WHERE ${where.join(' AND ')}`] : []),
    `LIMIT ${limit}`,
  ].join('\n');
  return { sql, params };
}

// ST_INTERSECTSBOX treats the box as a lat/lng rectangle; a polygon would get
// geodesic edges that bulge over large spans.
function bboxTest(geometry: string, [west, south, east, north]: BBox, param: (v: number) => string): string {
  return `ST_INTERSECTSBOX(${geometry}, ${param(west)}, ${param(south)}, ${param(east)}, ${param(north)})`;
}

function scalarType(values: Exclude<Scalar, null>[]): string {
  const first = values[0];
  if (typeof first === 'string') return 'STRING';
  if (typeof first === 'boolean') return 'BOOL';
  return values.every(v => Number.isSafeInteger(v)) ? 'INT64' : 'FLOAT64';
}
