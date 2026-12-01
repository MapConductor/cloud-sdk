import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolError, splitBBox, validateQuery } from '../src/index.ts';

const shape = { columns: { height: 'number', name: 'string' }, maxLimit: 500, defaultLimit: 100 } as const;

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ProtocolError);
    return e.code;
  }
  assert.fail('expected a ProtocolError');
};

test('fills defaults', () => {
  assert.deepEqual(validateQuery({ source: 'b' }, shape), { source: 'b', bboxes: [], select: ['height', 'name'], limit: 100 });
});

test('caps the limit at the source maximum', () => {
  assert.equal(validateQuery({ source: 'b', limit: 10_000 }, shape).limit, 500);
});

test('splits an antimeridian bbox', () => {
  assert.deepEqual(validateQuery({ source: 'b', bbox: [170, -10, -170, 10] }, shape).bboxes, [
    [170, -10, 180, 10],
    [-180, -10, -170, 10],
  ]);
  assert.deepEqual(splitBBox([0, 0, 1, 1]), [[0, 0, 1, 1]]);
});

test('rejects malformed requests', () => {
  assert.equal(code(() => validateQuery([], shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: '' }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', table: 'x' }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', bbox: [0, 10, 1, 5] }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', bbox: [0, 0, 200, 1] }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', limit: 0 }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', limit: 1.5 }, shape)), 'bad_request');
  assert.equal(code(() => validateQuery({ source: 'b', select: ['secret'] }, shape)), 'unknown_column');
});

test('dedupes select', () => {
  assert.deepEqual(validateQuery({ source: 'b', select: ['name', 'name'] }, shape).select, ['name']);
});
