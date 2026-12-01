import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countCells,
  decodeGeohash,
  geohashCellSize,
  geohashPolygon,
  geohashPrecisionForZoom,
  ProtocolError,
  validateQuery,
  widenToCells,
} from '../src/index.ts';

const shape = {
  columns: { class: 'string', species: 'string', year: 'number', month: 'number' },
  maxLimit: 100,
  aggregate: { maxGroups: 50, geohash: [2, 7] as [number, number], metrics: ['count', 'countDistinct', 'sum', 'min', 'max', 'avg'] as const },
} as const;

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ProtocolError);
    return e.code;
  }
  assert.fail('expected a ProtocolError');
};

test('decodes geohashes', () => {
  // "xn76u" covers part of central Tokyo.
  const [w, s, e, n] = decodeGeohash('xn76u');
  assert.ok(w < 139.75 && e > 139.75 && s < 35.68 && n > 35.68, `${[w, s, e, n]}`);
  assert.deepEqual(geohashCellSize(5).map(v => +v.toFixed(6)), [0.043945, 0.043945]);
  assert.deepEqual(geohashCellSize(4).map(v => +v.toFixed(6)), [0.351563, 0.175781]);
  assert.equal(geohashPolygon('xn76u').coordinates[0]?.length, 5);
  assert.throws(() => decodeGeohash('xn76a'));
});

test('widens a box to whole cells and counts them', () => {
  const [dLon, dLat] = geohashCellSize(5);
  const box = widenToCells([139.75, 35.68, 139.76, 35.69], 5);
  assert.ok(box[0] <= 139.75 && box[2] >= 139.76);
  assert.ok(Math.abs((box[2] - box[0]) / dLon - Math.round((box[2] - box[0]) / dLon)) < 1e-9);
  assert.ok(Math.abs((box[3] - box[1]) / dLat - Math.round((box[3] - box[1]) / dLat)) < 1e-9);
  assert.equal(countCells([[0.01, 0.01, 0.02, 0.02]], 5), 1);
  assert.equal(countCells([[-180, -90, 180, 90]], 1), 32);
});

test('picks a geohash precision for a zoom', () => {
  assert.equal(geohashPrecisionForZoom(5), 3);
  assert.equal(geohashPrecisionForZoom(10), 5);
  assert.equal(geohashPrecisionForZoom(14), 7);
  assert.equal(geohashPrecisionForZoom(20, { max: 7 }), 7);
});

test('validates an aggregate request', () => {
  const q = validateQuery({
    source: 's',
    bbox: [139.7, 35.6, 139.8, 35.7],
    where: ['==', ['get', 'class'], 'Aves'],
    aggregate: {
      groupBy: [['geohash', 5], ['get', 'year']],
      metrics: { n: ['count'], species: ['countDistinct', 'species'], latest: ['max', 'year'] },
      orderBy: [['n', 'desc'], ['cell', 'asc']],
      limit: 1000,
    },
  }, shape);
  assert.deepEqual(q.aggregate, {
    grid: { type: 'geohash', precision: 5 },
    columns: ['year'],
    metrics: [{ name: 'n', op: 'count' }, { name: 'species', op: 'countDistinct', column: 'species' }, { name: 'latest', op: 'max', column: 'year' }],
    orderBy: [{ key: 'n', desc: true }, { key: 'cell', desc: false }],
    limit: 50,
  });
  assert.equal(q.limit, 50);
});

test('rejects bad aggregate requests', () => {
  const agg = (aggregate: unknown, extra = {}) => () => validateQuery({ source: 's', bbox: [139.7, 35.6, 139.8, 35.7], aggregate, ...extra }, shape);
  assert.equal(code(agg({ metrics: {} })), 'bad_request');
  assert.equal(code(agg({ metrics: { n: ['count'] } }, { select: ['class'] })), 'bad_request');
  assert.equal(code(agg({ metrics: { n: ['median', 'year'] } })), 'bad_request');
  assert.equal(code(agg({ metrics: { n: ['sum', 'class'] } })), 'bad_request');
  assert.equal(code(agg({ metrics: { n: ['countDistinct', 'secret'] } })), 'unknown_column');
  assert.equal(code(agg({ metrics: { cell: ['count'] } })), 'bad_request');
  assert.equal(code(agg({ metrics: { __n: ['count'] } })), 'bad_request');
  assert.equal(code(agg({ groupBy: [['get', 'year']], metrics: { year: ['count'] } })), 'bad_request');
  assert.equal(code(agg({ groupBy: [['geohash', 9]], metrics: { n: ['count'] } })), 'bad_request');
  assert.equal(code(agg({ groupBy: [['geohash', 5], ['geohash', 4]], metrics: { n: ['count'] } })), 'bad_request');
  assert.equal(code(agg({ metrics: { n: ['count'] }, orderBy: [['nope', 'desc']] })), 'bad_request');
});

test('refuses grids that would not fit', () => {
  // About 3 x 3 cells at precision 5 fit; precision 7 over the same box does not.
  assert.doesNotThrow(() => validateQuery({ source: 's', bbox: [139.7, 35.6, 139.8, 35.7], aggregate: { groupBy: [['geohash', 5]], metrics: { n: ['count'] } } }, shape));
  assert.equal(code(() => validateQuery({ source: 's', bbox: [139.7, 35.6, 139.8, 35.7], aggregate: { groupBy: [['geohash', 7]], metrics: { n: ['count'] } } }, shape)), 'too_many_groups');
  // A smaller limit than the grid is the caller's choice, not an error.
  assert.doesNotThrow(() => validateQuery({ source: 's', bbox: [139.7, 35.6, 139.8, 35.7], aggregate: { groupBy: [['geohash', 5]], metrics: { n: ['count'] }, limit: 1 } }, shape));
  assert.equal(code(() => validateQuery({ source: 's', aggregate: { groupBy: [['geohash', 3]], metrics: { n: ['count'] } } }, shape)), 'too_many_groups');
});

test('refuses aggregation on sources that cannot', () => {
  assert.equal(code(() => validateQuery({ source: 's', aggregate: { metrics: { n: ['count'] } } }, { columns: {}, maxLimit: 1 })), 'not_aggregatable');
  const noGrid = { ...shape, aggregate: { ...shape.aggregate, geohash: undefined } };
  assert.equal(code(() => validateQuery({ source: 's', aggregate: { groupBy: [['geohash', 3]], metrics: { n: ['count'] } } }, noGrid)), 'not_aggregatable');
});
