import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateQuery, type SourceShape } from '@mapconductor/cloud-protocol';
import { PolicyError } from '@mapconductor/cloud-server-core';
import {
  bigqueryProvider,
  compileAggregate,
  readSourceConfig,
  rollupAnswers,
  rollupSql,
  type Rollup,
  type Transport,
  type TransportRequest,
} from '../src/index.ts';

const baseShape: SourceShape = {
  columns: { class: 'string', order: 'string', species: 'string', year: 'number', month: 'number' },
  maxLimit: 100,
};
const entry = {
  table: 'p.gbif.occ', id: 'id', geometry: 'geometry', maxBytesBilled: 1e9, maxGroups: 5000,
  grid: { geohash: { minPrecision: 2, maxPrecision: 7 } },
  rollups: [
    { table: 'p.gbif.g6', geohash: 6, dimensions: ['class', 'order', 'year', 'month'], distinct: ['species'] },
    { table: 'p.gbif.g4', geohash: 4, dimensions: ['class', 'year', 'month'], distinct: ['species'], measures: ['year'] },
  ],
};
const config = readSourceConfig('occ', baseShape, entry);
const g6 = config.rollups[0] as Rollup;
const g4 = config.rollups[1] as Rollup;
const shape: SourceShape = { ...baseShape, aggregate: { maxGroups: 5000, geohash: [2, 7], metrics: ['count', 'countDistinct', 'sum', 'min', 'max', 'avg'] } };

const birds = (aggregate: unknown, bbox: unknown = [138.5, 34.8, 140.9, 36.4]) => validateQuery({
  source: 'occ',
  bbox,
  where: ['all', ['==', ['get', 'class'], 'Aves'], ['>=', ['get', 'year'], 2010]],
  aggregate,
}, shape);

test('compiles a grid aggregate against a rollup', () => {
  const q = birds({ groupBy: [['geohash', 4]], metrics: { n: ['count'], species: ['countDistinct', 'species'] }, orderBy: [['n', 'desc']] });
  const plan = compileAggregate(q, config, g6);
  assert.equal(plan.sql, [
    'SELECT SUBSTR(cell, 1, 4) AS __mc_cell, SUM(__count) AS `n`, HLL_COUNT.MERGE(`__hll_species`) AS `species`',
    'FROM `p.gbif.g6`',
    'WHERE (ST_INTERSECTSBOX(center, @p0, @p1, @p2, @p3)) AND ((`class` = @p4) AND (`year` >= @p5))',
    'GROUP BY __mc_cell',
    'ORDER BY `n` DESC',
    'LIMIT 5001',
  ].join('\n'));
  assert.deepEqual(plan.approximate, ['species']);
  assert.equal(plan.spatial, 'cells');
  // The bbox was widened to precision-4 cell boundaries (0.3515625° × 0.17578125°).
  const [w, s] = plan.params.slice(0, 2).map(p => Number(p.parameterValue.value));
  assert.equal(((w as number) + 180) / 0.3515625 % 1, 0);
  assert.equal(((s as number) + 90) / 0.17578125 % 1, 0);
});

test('compiles the same aggregate against the raw table', () => {
  const q = birds({ groupBy: [['geohash', 4], ['get', 'month']], metrics: { n: ['count'], species: ['countDistinct', 'species'], mean: ['avg', 'year'] } });
  const plan = compileAggregate(q, config);
  assert.match(plan.sql, /^SELECT ST_GEOHASH\(`geometry`, 4\) AS __mc_cell, `month`, COUNT\(\*\) AS `n`, COUNT\(DISTINCT `species`\) AS `species`, AVG\(`year`\) AS `mean`\nFROM `p\.gbif\.occ`\nWHERE \(ST_INTERSECTSBOX\(`geometry`/);
  assert.match(plan.sql, /GROUP BY __mc_cell, `month`\nLIMIT 5001$/);
  assert.deepEqual(plan.approximate, []);
});

test('tests points exactly without a grid on the raw table', () => {
  const q = birds({ groupBy: [['get', 'year']], metrics: { n: ['count'] } });
  const plan = compileAggregate(q, config);
  assert.equal(plan.spatial, 'exact');
  assert.deepEqual(plan.params.slice(0, 4).map(p => Number(p.parameterValue.value)), [138.5, 34.8, 140.9, 36.4]);
});

test('decides which rollups can answer', () => {
  const count = { metrics: { n: ['count'] } };
  assert.equal(rollupAnswers(g4, birds({ ...count, groupBy: [['geohash', 4]] })), true);
  assert.equal(rollupAnswers(g4, birds({ ...count, groupBy: [['geohash', 5]] })), false, 'finer than the rollup');
  assert.equal(rollupAnswers(g6, birds({ ...count, groupBy: [['geohash', 5]] })), true);
  assert.equal(rollupAnswers(g4, birds({ ...count, groupBy: [['get', 'order']] })), false, 'order is not a g4 dimension');
  assert.equal(rollupAnswers(g6, birds({ ...count, groupBy: [['get', 'order']] })), true);
  assert.equal(rollupAnswers(g6, birds({ metrics: { m: ['max', 'year'] } })), false, 'no year measures in g6');
  assert.equal(rollupAnswers(g4, birds({ metrics: { m: ['max', 'year'] } })), true);
  const bySpecies = validateQuery({ source: 'occ', where: ['==', ['get', 'species'], 'Hirundo rustica'], aggregate: count }, shape);
  assert.equal(rollupAnswers(g6, bySpecies), false, 'species is filtered but not a dimension');
});

test('generates the rollup statement', () => {
  assert.equal(rollupSql(config, g4), [
    'CREATE OR REPLACE TABLE `p.gbif.g4`',
    'CLUSTER BY center',
    'AS',
    'SELECT cell, ST_GEOGPOINTFROMGEOHASH(cell) AS center, * EXCEPT (cell)',
    'FROM (',
    '  SELECT ST_GEOHASH(`geometry`, 4) AS cell, `class`, `year`, `month`,',
    '    COUNT(*) AS __count,',
    '    HLL_COUNT.INIT(`species`) AS `__hll_species`,',
    '    SUM(`year`) AS `__sum_year`,',
    '    MIN(`year`) AS `__min_year`,',
    '    MAX(`year`) AS `__max_year`,',
    '    COUNT(`year`) AS `__n_year`',
    '  FROM `p.gbif.occ`',
    '  WHERE `geometry` IS NOT NULL',
    '  GROUP BY cell, `class`, `year`, `month`',
    ')',
  ].join('\n'));
});

test('clusters a rollup on the declared dimensions before the centre', () => {
  const clustered = readSourceConfig('occ', baseShape, {
    ...entry, rollups: [{ table: 'p.gbif.g4', geohash: 4, dimensions: ['class', 'year'], clusterBy: ['class', 'year'] }],
  }).rollups[0] as Rollup;
  assert.match(rollupSql(config, clustered), /^CREATE OR REPLACE TABLE `p\.gbif\.g4`\nCLUSTER BY `class`, `year`, center\n/);
});

test('partitions a rollup on an integer dimension', () => {
  const partitioned = readSourceConfig('occ', baseShape, {
    ...entry, rollups: [{ table: 'p.gbif.g4', geohash: 4, dimensions: ['class', 'year'], partitionBy: { column: 'year', start: 1900, end: 2031 } }],
  }).rollups[0] as Rollup;
  assert.match(rollupSql(config, partitioned), /\nPARTITION BY RANGE_BUCKET\(`year`, GENERATE_ARRAY\(1900, 2031, 1\)\)\nCLUSTER BY center\n/);
  const bad = (partitionBy: unknown) => () => readSourceConfig('occ', baseShape, {
    ...entry, rollups: [{ table: 'p.d.t', geohash: 4, dimensions: ['class', 'year'], partitionBy }],
  });
  assert.throws(bad({ column: 'class', start: 0, end: 10 }), PolicyError);
  assert.throws(bad({ column: 'month', start: 0, end: 10 }), PolicyError);
  assert.throws(bad({ column: 'year', start: 10, end: 0 }), PolicyError);
  assert.throws(bad({ column: 'year', start: 0, end: 20_000 }), PolicyError);
});

test('rejects bad rollup declarations', () => {
  assert.throws(() => readSourceConfig('occ', baseShape, { ...entry, rollups: [{ table: 'p.d.t', geohash: 4, dimensions: ['class'], clusterBy: ['year'] }] }), PolicyError);
  assert.throws(() => readSourceConfig('occ', baseShape, { ...entry, rollups: [{ table: 'p.d.t', geohash: 4, dimensions: ['secret'] }] }), PolicyError);
  assert.throws(() => readSourceConfig('occ', baseShape, { ...entry, rollups: [{ table: 'p.d.t', geohash: 4, measures: ['class'] }] }), PolicyError);
  assert.throws(() => readSourceConfig('occ', baseShape, { ...entry, rollups: [{ table: 'bad', geohash: 4 }] }), PolicyError);
  assert.throws(() => readSourceConfig('occ', baseShape, { ...entry, grid: { geohash: { minPrecision: 5, maxPrecision: 3 } } }), PolicyError);
});

test('runs an aggregate on the smallest rollup that answers', async () => {
  const calls: TransportRequest[] = [];
  const transport: Transport = async request => {
    calls.push(request);
    if (request.url.includes('/tables/')) return { numBytes: request.url.includes('/tables/g4') ? '20000000' : '400000000' };
    return {
      jobComplete: true,
      jobReference: { projectId: 'bill', jobId: 'j', location: 'US' },
      schema: { fields: [{ name: '__mc_cell', type: 'STRING' }, { name: 'n', type: 'INTEGER' }, { name: 'species', type: 'INTEGER' }] },
      rows: [{ f: [{ v: 'xn76' }, { v: '1834' }, { v: '212' }] }, { f: [{ v: 'xn77' }, { v: '5' }, { v: '3' }] }],
      totalBytesProcessed: '10485760',
      totalBytesBilled: '10485760',
    };
  };
  const source = bigqueryProvider({ transport, projectId: async () => 'bill' }).createSource('occ', baseShape, entry);
  assert.deepEqual(source.capabilities.aggregate, {
    grids: { geohash: [2, 7] }, metrics: ['count', 'countDistinct', 'sum', 'min', 'max', 'avg'], maxGroups: 5000,
  });

  const q = validateQuery({
    source: 'occ', bbox: [138.5, 34.8, 140.9, 36.4], where: ['==', ['get', 'class'], 'Aves'],
    aggregate: { groupBy: [['geohash', 4]], metrics: { n: ['count'], species: ['countDistinct', 'species'] }, limit: 1 },
  }, source.shape);
  const result = await source.query(q, undefined, new AbortController().signal);

  const job = calls.find(c => c.method === 'POST');
  assert.match((job?.body as { query: string }).query, /FROM `p\.gbif\.g4`/, 'g4 is smaller than g6');
  assert.equal((job?.body as { maxResults: number }).maxResults, 2);
  assert.equal(result.features.length, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.features[0], {
    type: 'Feature',
    id: 'xn76',
    properties: { cell: 'xn76', n: 1834, species: 212 },
    // xn76 contains Tokyo Station (139.767, 35.681).
    geometry: { type: 'Polygon', coordinates: [[[139.5703125, 35.5078125], [139.921875, 35.5078125], [139.921875, 35.68359375], [139.5703125, 35.68359375], [139.5703125, 35.5078125]]] },
  });
  assert.deepEqual(result.aggregate, { approximate: ['species'], spatial: 'cells' });
  assert.deepEqual(result.stats, { bytesProcessed: 10485760, bytesBilled: 10485760 });

  // Sizes are cached: a second query reads no metadata.
  const before = calls.filter(c => c.url.includes('/tables/')).length;
  await source.query(q, undefined, new AbortController().signal);
  assert.equal(calls.filter(c => c.url.includes('/tables/')).length, before);
});
