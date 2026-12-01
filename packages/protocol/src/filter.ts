import { ProtocolError } from './errors.ts';
import type { ColumnType } from './types.ts';

// The wire form of a filter is a strict subset of MapLibre filter
// expressions, so the same value can be evaluated by the vector tile renderer
// and compiled by a proxy:
//
//   filter  := ["all", filter…] | ["any", filter…] | ["!", filter]
//            | [cmp, operand, operand]            cmp ∈ == != < <= > >=
//            | ["in", ["get", column], ["literal", [scalar…]]]
//   operand := ["get", column] | scalar
//
// Validation turns it into a Condition: normalised (column on the left),
// typed against the source's columns, and the only form compilers accept.

export type Scalar = string | number | boolean | null;
export type FilterExpression = unknown[];

export type Comparison = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type Condition =
  | { op: 'and'; args: Condition[] }
  | { op: 'or'; args: Condition[] }
  | { op: 'not'; arg: Condition }
  | { op: 'cmp'; cmp: Comparison; column: string; value: Scalar }
  | { op: 'in'; column: string; values: Exclude<Scalar, null>[] };

export interface FilterLimits {
  maxDepth: number;
  maxNodes: number;
  maxInValues: number;
}

export const DEFAULT_FILTER_LIMITS: FilterLimits = { maxDepth: 8, maxNodes: 64, maxInValues: 100 };

const COMPARISONS = new Set<string>(['==', '!=', '<', '<=', '>', '>=']);
// Swapping the operands of `5 < x` gives `x > 5`.
const FLIPPED: Record<Comparison, Comparison> = { '==': '==', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

export function parseFilter(
  filter: unknown,
  columns: Readonly<Record<string, ColumnType>>,
  limits: FilterLimits = DEFAULT_FILTER_LIMITS,
): Condition {
  let nodes = 0;

  const fail = (path: string, message: string): never => {
    throw new ProtocolError('invalid_filter', `${path}: ${message}`);
  };

  const columnOf = (operand: unknown, path: string): string | undefined => {
    if (!Array.isArray(operand)) return undefined;
    if (operand.length !== 2 || operand[0] !== 'get' || typeof operand[1] !== 'string') {
      fail(path, 'expected ["get", column] or a scalar');
    }
    const name = operand[1] as string;
    if (!Object.hasOwn(columns, name)) {
      throw new ProtocolError('unknown_column', `${path}: unknown column "${name}"`);
    }
    return name;
  };

  const checkScalar = (value: unknown, column: string, path: string, allowNull: boolean): Scalar => {
    if (value === null) {
      if (!allowNull) fail(path, 'null is only allowed with == and !=');
      return null;
    }
    const expected = columns[column];
    if (typeof value !== expected) fail(path, `expected a ${expected} for column "${column}"`);
    if (typeof value === 'number' && !Number.isFinite(value)) fail(path, 'numbers must be finite');
    return value as Scalar;
  };

  const visit = (node: unknown, depth: number, path: string): Condition => {
    nodes += 1;
    if (nodes > limits.maxNodes) fail(path, `more than ${limits.maxNodes} nodes`);
    if (depth > limits.maxDepth) fail(path, `deeper than ${limits.maxDepth}`);
    if (!Array.isArray(node) || typeof node[0] !== 'string') fail(path, 'expected an expression array');
    const [head, ...rest] = node as [string, ...unknown[]];

    if (head === 'all' || head === 'any') {
      if (rest.length === 0) fail(path, `"${head}" needs at least one argument`);
      return {
        op: head === 'all' ? 'and' : 'or',
        args: rest.map((child, i) => visit(child, depth + 1, `${path}[${i + 1}]`)),
      };
    }

    if (head === '!') {
      if (rest.length !== 1) fail(path, '"!" takes exactly one argument');
      return { op: 'not', arg: visit(rest[0], depth + 1, `${path}[1]`) };
    }

    if (COMPARISONS.has(head)) {
      if (rest.length !== 2) fail(path, `"${head}" takes exactly two operands`);
      const left = columnOf(rest[0], `${path}[1]`);
      const right = columnOf(rest[1], `${path}[2]`);
      if ((left === undefined) === (right === undefined)) {
        fail(path, 'exactly one operand must be ["get", column]');
      }
      let cmp = head as Comparison;
      let column: string;
      let raw: unknown;
      let valuePath: string;
      if (left !== undefined) {
        column = left;
        raw = rest[1];
        valuePath = `${path}[2]`;
      } else {
        column = right as string;
        raw = rest[0];
        valuePath = `${path}[1]`;
        cmp = FLIPPED[cmp];
      }
      const ordered = cmp !== '==' && cmp !== '!=';
      const value = checkScalar(raw, column, valuePath, !ordered);
      if (ordered && columns[column] === 'boolean') fail(path, `"${cmp}" cannot compare booleans`);
      return { op: 'cmp', cmp, column, value };
    }

    if (head === 'in') {
      if (rest.length !== 2) fail(path, '"in" takes a column and a ["literal", [...]] list');
      const column = columnOf(rest[0], `${path}[1]`);
      if (column === undefined) fail(path, 'the first operand of "in" must be ["get", column]');
      const list = rest[1];
      if (!Array.isArray(list) || list.length !== 2 || list[0] !== 'literal' || !Array.isArray(list[1])) {
        fail(`${path}[2]`, 'expected ["literal", [values…]]');
      }
      const values = (list as [string, unknown[]])[1];
      if (values.length === 0) fail(`${path}[2]`, 'the list is empty');
      if (values.length > limits.maxInValues) fail(`${path}[2]`, `more than ${limits.maxInValues} values`);
      return {
        op: 'in',
        column: column as string,
        values: values.map((v, i) => checkScalar(v, column as string, `${path}[2][1][${i}]`, false) as Exclude<Scalar, null>),
      };
    }

    return fail(path, `unsupported operator "${head}"`);
  };

  return visit(filter, 1, 'where');
}

// Back to MapLibre form, for sources that evaluate filters with the vector
// tile renderer.
export function toExpression(condition: Condition): FilterExpression {
  switch (condition.op) {
    case 'and':
      return ['all', ...condition.args.map(toExpression)];
    case 'or':
      return ['any', ...condition.args.map(toExpression)];
    case 'not':
      return ['!', toExpression(condition.arg)];
    case 'cmp':
      return [condition.cmp, ['get', condition.column], condition.value];
    case 'in':
      return ['in', ['get', condition.column], ['literal', condition.values]];
  }
}
