import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFilter, ProtocolError, toExpression } from '../src/index.ts';

const columns = { height: 'number', kind: 'string', listed: 'boolean' } as const;

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ProtocolError);
    return e.code;
  }
  assert.fail('expected a ProtocolError');
};

test('normalises a nested filter', () => {
  const condition = parseFilter(
    ['all', ['>=', ['get', 'height'], 100], ['any', ['==', ['get', 'kind'], 'office'], ['!', ['==', ['get', 'listed'], true]]]],
    columns,
  );
  assert.deepEqual(condition, {
    op: 'and',
    args: [
      { op: 'cmp', cmp: '>=', column: 'height', value: 100 },
      {
        op: 'or',
        args: [
          { op: 'cmp', cmp: '==', column: 'kind', value: 'office' },
          { op: 'not', arg: { op: 'cmp', cmp: '==', column: 'listed', value: true } },
        ],
      },
    ],
  });
});

test('puts the column on the left and flips the comparison', () => {
  assert.deepEqual(parseFilter(['<', 5, ['get', 'height']], columns), { op: 'cmp', cmp: '>', column: 'height', value: 5 });
});

test('round-trips through MapLibre form', () => {
  const filter = ['all', ['>', ['get', 'height'], 5], ['in', ['get', 'kind'], ['literal', ['a', 'b']]], ['==', ['get', 'kind'], null]];
  assert.deepEqual(toExpression(parseFilter(filter, columns)), filter);
});

test('rejects unknown columns', () => {
  assert.equal(code(() => parseFilter(['==', ['get', 'secret'], 1], columns)), 'unknown_column');
});

test('rejects values of the wrong type', () => {
  assert.equal(code(() => parseFilter(['==', ['get', 'height'], '100'], columns)), 'invalid_filter');
  assert.equal(code(() => parseFilter(['in', ['get', 'kind'], ['literal', ['a', 1]]], columns)), 'invalid_filter');
});

test('allows null only with equality', () => {
  assert.deepEqual(parseFilter(['!=', ['get', 'kind'], null], columns), { op: 'cmp', cmp: '!=', column: 'kind', value: null });
  assert.equal(code(() => parseFilter(['<', ['get', 'height'], null], columns)), 'invalid_filter');
});

test('rejects ordering booleans', () => {
  assert.equal(code(() => parseFilter(['<', ['get', 'listed'], true], columns)), 'invalid_filter');
});

test('needs exactly one column operand', () => {
  assert.equal(code(() => parseFilter(['==', 1, 1], columns)), 'invalid_filter');
  assert.equal(code(() => parseFilter(['==', ['get', 'height'], ['get', 'height']], columns)), 'invalid_filter');
});

test('rejects operators outside the subset', () => {
  assert.equal(code(() => parseFilter(['has', 'height'], columns)), 'invalid_filter');
  assert.equal(code(() => parseFilter(['==', ['to-number', ['get', 'kind']], 1], columns)), 'invalid_filter');
  // The legacy MapLibre form of "in" is ambiguous with the expression form.
  assert.equal(code(() => parseFilter(['in', 'kind', 'a', 'b'], columns)), 'invalid_filter');
});

test('rejects non-finite numbers', () => {
  assert.equal(code(() => parseFilter(['>', ['get', 'height'], Number.POSITIVE_INFINITY], columns)), 'invalid_filter');
});

test('enforces depth, size and list limits', () => {
  let deep: unknown[] = ['==', ['get', 'height'], 1];
  for (let i = 0; i < 8; i++) deep = ['!', deep];
  assert.equal(code(() => parseFilter(deep, columns)), 'invalid_filter');

  const wide = ['any', ...Array.from({ length: 64 }, () => ['==', ['get', 'height'], 1])];
  assert.equal(code(() => parseFilter(wide, columns)), 'invalid_filter');

  const many = Array.from({ length: 101 }, (_, i) => i);
  assert.equal(code(() => parseFilter(['in', ['get', 'height'], ['literal', many]], columns)), 'invalid_filter');
});

test('does not treat prototype keys as columns', () => {
  assert.equal(code(() => parseFilter(['==', ['get', 'constructor'], 'x'], columns)), 'unknown_column');
});
