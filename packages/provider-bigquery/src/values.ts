// Converts BigQuery's REST row format ({ f: [{ v }] }, every scalar a string)
// into JSON values that survive the trip to a JavaScript client.

export interface Field {
  name: string;
  type: string;
  mode?: string;
  fields?: Field[];
}

export type Cell = { v: unknown };

export function convert(value: unknown, field: Field): unknown {
  if (value === null || value === undefined) return null;
  if (field.mode === 'REPEATED') {
    return (value as Cell[]).map(cell => convert(cell.v, { ...field, mode: 'NULLABLE' }));
  }
  switch (field.type) {
    case 'INTEGER':
    case 'INT64': {
      const n = Number(value);
      return Number.isSafeInteger(n) ? n : String(value);
    }
    case 'FLOAT':
    case 'FLOAT64': {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    case 'BOOLEAN':
    case 'BOOL':
      return value === 'true';
    case 'TIMESTAMP':
      // Requested as int64 microseconds, which keeps full precision until here.
      return new Date(Number(BigInt(value as string) / 1000n)).toISOString();
    case 'RECORD':
    case 'STRUCT': {
      const cells = (value as { f: Cell[] }).f;
      return Object.fromEntries((field.fields ?? []).map((f, i) => [f.name, convert(cells[i]?.v, f)]));
    }
    default:
      // STRING, NUMERIC, BIGNUMERIC, DATE, DATETIME, TIME, GEOGRAPHY, JSON…
      // stay strings: NUMERIC and BIGNUMERIC would lose precision as numbers.
      return value;
  }
}
