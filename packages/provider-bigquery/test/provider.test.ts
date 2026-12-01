import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolError, validateQuery } from '@mapconductor/cloud-protocol';
import { PolicyError } from '@mapconductor/cloud-server-core';
import { BigQueryApiError, bigqueryProvider, compile, type Transport, type TransportRequest } from '../src/index.ts';

const shape = { columns: { height: 'number', name: 'string', listed: 'boolean' }, maxLimit: 2, defaultLimit: 2 } as const;
const config = { table: 'p.d.buildings', id: 'building_id', geometry: 'geom', maxRows: 3 };

test('compiles filters, boxes and columns to parameterised SQL', () => {
  const query = validateQuery({
    source: 's',
    where: ['all', ['>=', ['get', 'height'], 10.5], ['!=', ['get', 'name'], 'x'], ['in', ['get', 'height'], ['literal', [1, 2]]], ['==', ['get', 'listed'], null]],
    bbox: [170, 35, -170, 36],
    select: ['name'],
  }, shape);
  const { sql, params } = compile(query, config);
  assert.equal(sql, [
    'SELECT `building_id` AS __mc_id, ST_ASGEOJSON(`geom`) AS __mc_geometry, `name`',
    'FROM `p.d.buildings`',
    'WHERE (ST_INTERSECTSBOX(`geom`, @p0, @p1, @p2, @p3) OR ST_INTERSECTSBOX(`geom`, @p4, @p5, @p6, @p7))'
      + ' AND ((`height` >= @p8) AND (`name` IS DISTINCT FROM @p9)'
      + ' AND (`height` IN UNNEST(@p10)) AND (`listed` IS NULL))',
    'LIMIT 4',
  ].join('\n'));
  assert.deepEqual(params.slice(0, 4).map(p => p.parameterValue.value), ['170', '35', '180', '36']);
  assert.deepEqual(params[8], { name: 'p8', parameterType: { type: 'FLOAT64' }, parameterValue: { value: '10.5' } });
  assert.deepEqual(params[9], { name: 'p9', parameterType: { type: 'STRING' }, parameterValue: { value: 'x' } });
  assert.deepEqual(params[10], {
    name: 'p10',
    parameterType: { type: 'ARRAY', arrayType: { type: 'INT64' } },
    parameterValue: { arrayValues: [{ value: '1' }, { value: '2' }] },
  });
});

test('guards comparisons with COALESCE only under NOT', () => {
  // Outside NOT, plain predicates let BigQuery prune partitions and clusters.
  const q = validateQuery({
    source: 's',
    where: ['all', ['==', ['get', 'name'], 'a'], ['!', ['any', ['>', ['get', 'height'], 1], ['!', ['in', ['get', 'name'], ['literal', ['b']]]]]]],
  }, shape);
  assert.match(compile(q, config).sql, /WHERE \(\(`name` = @p0\) AND \(NOT \(COALESCE\(`height` > @p1, FALSE\) OR \(NOT \(`name` IN UNNEST\(@p2\)\)\)\)\)\)/);
});

test('values never reach the SQL text', () => {
  const query = validateQuery({ source: 's', where: ['==', ['get', 'name'], "x' OR 1=1 --"] }, shape);
  assert.doesNotMatch(compile(query, config).sql, /OR 1=1/);
});

test('rejects unsafe identifiers in the policy', () => {
  const provider = bigqueryProvider({ transport: async () => ({}), projectId: async () => 'p' });
  const ok = { table: 'p.d.t', id: 'id', geometry: 'geom', maxBytesBilled: 1 };
  assert.doesNotThrow(() => provider.createSource('s', shape, ok));
  assert.throws(() => provider.createSource('s', shape, { ...ok, table: 'p.d.t`; DROP' }), PolicyError);
  assert.throws(() => provider.createSource('s', shape, { ...ok, geometry: 'geom)' }), PolicyError);
  assert.throws(() => provider.createSource('s', { ...shape, columns: { 'a-b': 'string' } }, ok), PolicyError);
  assert.throws(() => provider.createSource('s', shape, { ...ok, maxBytesBilled: undefined }), PolicyError);
});

const fields = [
  { name: '__mc_id', type: 'INTEGER' },
  { name: '__mc_geometry', type: 'STRING' },
  { name: 'height', type: 'FLOAT' },
  { name: 'big', type: 'INTEGER' },
  { name: 'price', type: 'NUMERIC' },
  { name: 'at', type: 'TIMESTAMP' },
  { name: 'listed', type: 'BOOLEAN' },
];
const row = (id: number) => ({
  f: [
    { v: String(id) },
    { v: '{"type":"Point","coordinates":[139.7,35.6]}' },
    { v: '12.5' },
    { v: '9007199254740993' },
    { v: '1.10' },
    { v: '1700000000123456' },
    { v: null },
  ],
});

// Serves five rows two per page from one job; the first call is not complete yet.
function fakeBigQuery(calls: TransportRequest[]): Transport {
  return async request => {
    calls.push(request);
    const ref = { projectId: 'bill', jobId: 'job1', location: 'US' };
    if (request.method === 'POST') return { jobComplete: false, jobReference: ref };
    const url = new URL(request.url);
    const start = Number(url.searchParams.get('pageToken') ?? 0);
    const rows = [0, 1, 2, 3, 4].slice(start, start + 2).map(row);
    return {
      jobComplete: true, jobReference: ref, schema: { fields }, rows,
      ...(start + 2 < 5 && { pageToken: String(start + 2) }),
      totalBytesProcessed: '1000', totalBytesBilled: '10485760',
    };
  };
}

test('polls, converts values and pages up to maxRows', async () => {
  const calls: TransportRequest[] = [];
  const source = bigqueryProvider({ transport: fakeBigQuery(calls), projectId: async () => 'bill' })
    .createSource('Buildings', shape, { table: 'p.d.t', id: 'id', geometry: 'geom', maxBytesBilled: 1e9, maxRows: 3 });
  const query = validateQuery({ source: 'Buildings' }, shape);
  const signal = new AbortController().signal;

  const first = await source.query(query, undefined, signal);
  assert.equal(calls[0]?.method, 'POST');
  assert.match(calls[0]?.url ?? '', /\/projects\/bill\/queries$/);
  const body = calls[0]?.body as Record<string, unknown>;
  assert.equal(body.maximumBytesBilled, '1000000000');
  assert.equal(body.maxResults, 2);
  assert.deepEqual(body.labels, { mapconductor_source: 'buildings' });
  assert.match(calls[1]?.url ?? '', /queries\/job1\?.*location=US/);

  assert.deepEqual(first.features[0], {
    type: 'Feature',
    id: 0,
    geometry: { type: 'Point', coordinates: [139.7, 35.6] },
    properties: { height: 12.5, big: '9007199254740993', price: '1.10', at: '2023-11-14T22:13:20.123Z', listed: null },
  });
  assert.equal(first.truncated, true);
  assert.deepEqual(first.stats, { bytesProcessed: 1000, bytesBilled: 10485760 });
  assert.deepEqual(first.next, { project: 'bill', job: 'job1', location: 'US', token: '2', offset: 2 });

  // Row 3 exists but maxRows is 3, so the second page stops at one row with no cursor.
  const second = await source.query(query, first.next, signal);
  assert.deepEqual(second.features.map(f => f.id), [2]);
  assert.equal(second.truncated, true);
  assert.equal(second.next, undefined);
  assert.equal(second.stats, undefined);
});

test('maps BigQuery errors without leaking their text', async () => {
  const failing = (reason: string): Transport => async () => {
    throw new BigQueryApiError(400, reason, 'Table p.d.secret: something');
  };
  const run = async (reason: string) => {
    const source = bigqueryProvider({ transport: failing(reason), projectId: async () => 'p' })
      .createSource('s', shape, { table: 'p.d.t', id: 'id', geometry: 'geom', maxBytesBilled: 1 });
    try {
      await source.query(validateQuery({ source: 's' }, shape), undefined, new AbortController().signal);
    } catch (e) {
      assert.ok(e instanceof ProtocolError);
      assert.doesNotMatch(e.message, /secret/);
      return e.code;
    }
  };
  const error = console.error;
  console.error = () => {};
  try {
    assert.equal(await run('bytesBilledLimitExceeded'), 'query_too_expensive');
    assert.equal(await run('invalidQuery'), 'upstream_error');
  } finally {
    console.error = error;
  }
});
