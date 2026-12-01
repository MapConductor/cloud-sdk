# Aggregation — design (draft)

Status: implemented (protocol, BigQuery provider). It extends protocol v1 with an optional
`aggregate` field on `POST /v1/query`.

## Why

The GBIF demo has 12.1 million occurrences in Japan. Points cannot answer
"where are birds seen", "how does the distribution change by month", or
"how many species per area per decade". Counts per grid cell and per group
can. Aggregation is also what keeps the demo inside BigQuery's free tier:
- The proxy answers from small pre-aggregated tables ("rollups") whenever it
  can.
- It reads the raw table only when the question needs it.

## Request

```json
{ "source": "occurrences",
  "where": ["all", ["==", ["get", "class"], "Aves"], [">=", ["get", "year"], 2010], ["<", ["get", "year"], 2020]],
  "bbox": [138.5, 34.8, 140.9, 36.4],
  "aggregate": {
    "groupBy": [["geohash", 5]],
    "metrics": { "count": ["count"], "species": ["countDistinct", "species"] },
    "orderBy": [["count", "desc"]],
    "limit": 2000 } }
```

- **`groupBy`** is a list of keys, each one of:
  - `["geohash", precision]`: the cell a feature's point falls in. At most
    one grid key per request.
  - `["get", column]`: a column of the source.
  - An empty list means a single total row.
- **`metrics`** is a map from output name to an expression:

  | Metric | Notes |
  |---|---|
  | `["count"]` | Number of features. |
  | `["countDistinct", column]` | May be approximate; see "Exactness". |
  | `["sum", column]`, `["min", column]`, `["max", column]`, `["avg", column]` | Number columns only. |

  Output names must match `^[A-Za-z][A-Za-z0-9_]*$`. They must not collide
  with a `groupBy` column or with `cell`.
- **`orderBy`** takes metric names or group columns, each with `asc` or
  `desc`. It is optional. The default order is unspecified.
- **`limit`** caps the number of groups. It is capped in turn by the source's
  `maxGroups`.
- `where` keeps the grammar of protocol v1. `select` and `cursor` are not
  allowed with `aggregate`.

## Response

The same FeatureCollection shape as point queries. Each group is one
feature, so a grid result can be drawn as-is.

```json
{ "type": "FeatureCollection",
  "features": [
    { "type": "Feature", "id": "xn76u",
      "geometry": { "type": "Polygon", "coordinates": [[[139.74, 35.64], [139.79, 35.64], [139.79, 35.69], [139.74, 35.69], [139.74, 35.64]]] },
      "properties": { "cell": "xn76u", "count": 1834, "species": 212 } } ],
  "scope": "dataset",
  "truncated": false,
  "aggregate": { "approximate": ["species"], "spatial": "cells" } }
```

- **With a grid key:**
  - `id` and `properties.cell` hold the geohash.
  - `geometry` is the cell's rectangle. The proxy computes it from the
    geohash, not in SQL.
- **Without a grid key:**
  - `geometry` is null.
  - `properties` hold the group columns and the metrics.
- **`aggregate.approximate`** lists the metrics that are estimates.
- **`aggregate.spatial`** tells how the bbox was applied:
  - `"cells"`: whole cells, as described under "Spatial semantics";
  - `"exact"`: each point was tested.
- **`truncated`** is true when more groups exist than `limit`.

## Spatial semantics

A grid result should never contain half-counted cells at the edge of the
screen, or the edge would flicker as the map pans. So with a grid key:
- **The bbox selects cells:** every cell that intersects the bbox is
  returned with its full count.
- **Raw table:** the proxy widens the bbox to the cell boundaries of the
  requested precision, then tests points against the widened box.
- **Rollup:** the proxy tests each cell's centre against the same widened
  box.
- Both give the same cells (`"spatial": "cells"`).

Without a grid key:
- **Raw table:** points are tested exactly (`"exact"`).
- **Rollup:** cells are tested by their centre (`"cells"`). The flag tells the
  client that the result is cell-resolution.

## Limits

| Limit | Rule |
|---|---|
| Groups | A source sets `maxGroups` (default 5000). `limit` is capped by it. |
| Grid size | Before querying, the proxy counts the cells the bbox touches at the requested precision. If that exceeds the source's `maxGroups`, the request fails with `400 too_many_groups`; a grid result is never cut off by the source's own cap. A smaller `limit` from the client is allowed (for example, the top cells by count) and sets `truncated` as usual. |
| Precision | A source sets `grid.geohash.minPrecision` and `maxPrecision`. |
| Group columns | Must be in the source's column list, like filter columns. |

Approximate cell sizes per geohash precision:

| Precision | Cell size (at the equator) |
|---|---|
| 4 | 39 × 20 km |
| 5 | 4.9 × 4.9 km |
| 6 | 1.2 × 0.6 km |
| 7 | 153 × 153 m |

The JavaScript client exports `geohashPrecisionForZoom(zoom)`. It aims for
cells of roughly 30–60 px on screen.

## Exactness

| Metric | Raw table | Rollup |
|---|---|---|
| `count`, `sum`, `min`, `max`, `avg` | exact | exact |
| `countDistinct` | exact (`COUNT(DISTINCT)`) | approximate |

- In a rollup, `countDistinct` is approximate because distinct counts
  cannot be added across cells.
- Rollups store HyperLogLog++ sketches (`HLL_COUNT.INIT`) and merge them at
  query time (`HLL_COUNT.MERGE`). The typical error is under 1%.
- Approximate metrics are always listed in `aggregate.approximate`.

## Rollups (BigQuery)

A rollup is a table that the proxy may answer from instead of the raw
table. Rollups are declared in the policy:

```yaml
sources:
  occurrences:
    provider: bigquery
    table: "${GOOGLE_CLOUD_PROJECT}.gbif_jp.occurrences"
    id: id
    geometry: geometry
    columns: { class: string, order: string, species: string, year: number, month: number }
    maxGroups: 5000
    grid: { geohash: { minPrecision: 2, maxPrecision: 7 } }
    rollups:
      - table: "${GOOGLE_CLOUD_PROJECT}.gbif_jp.rollup_g4"
        geohash: 4
        dimensions: [class, year, month]
        distinct: [species]
      - table: "${GOOGLE_CLOUD_PROJECT}.gbif_jp.rollup_g6"
        geohash: 6
        dimensions: [class, order, year, month]
        distinct: [species]
```

### Building a rollup

A rollup is built from the same declaration, so the table and the policy
cannot drift apart. The command is
`mc-cloud rollup-sql <policy> <source> <index>`, and it prints the SQL:

```sql
CREATE OR REPLACE TABLE `…rollup_g6`
CLUSTER BY center AS
SELECT
  ST_GEOHASH(geometry, 6) AS cell,
  ST_GEOGPOINTFROMGEOHASH(ST_GEOHASH(geometry, 6)) AS center,
  class, `order`, year, month,
  COUNT(*) AS __count,
  HLL_COUNT.INIT(species) AS __hll_species
FROM `…occurrences`
GROUP BY cell, center, class, `order`, year, month
```

- Number metrics (`sum`, `min`, `max`, `avg`) need their columns listed under
  `measures:` in the declaration. The rollup then stores
  `__sum_x`, `__min_x` and `__max_x`.
- Rebuilding is the operator's job, for example with a scheduled query. GBIF
  data changes monthly at most.

### Choosing a table

For each aggregate request, the proxy picks the **smallest rollup that can
answer it**, and the raw table otherwise. A rollup can answer when all of
the following hold:
- every column in `where` and in `groupBy` is one of its dimensions;
- its geohash precision is at least the requested one;
- every metric is one it can produce:
  - `count` always;
  - `countDistinct` only for columns listed under `distinct`;
  - `sum`, `min`, `max` and `avg` only for columns listed under `measures`.

"Smallest" is judged by table size. The proxy reads table metadata at start
and again every hour. Reading metadata is free.

### SQL against a rollup

```sql
SELECT SUBSTR(cell, 1, 5) AS __mc_cell,
       SUM(__count) AS count,
       HLL_COUNT.MERGE(__hll_species) AS species
FROM `…rollup_g6`
WHERE ST_INTERSECTSBOX(center, @p0, @p1, @p2, @p3)
  AND COALESCE(class = @p4, FALSE) AND COALESCE(year >= @p5, FALSE) AND COALESCE(year < @p6, FALSE)
GROUP BY __mc_cell
ORDER BY count DESC
LIMIT 5001
```

### SQL against the raw table

The same query, with:
- `ST_GEOHASH(geometry, 5)` in place of `SUBSTR(cell, 1, 5)`;
- `COUNT(*)` and `COUNT(DISTINCT species)` as the metrics;
- the widened bbox tested on `geometry`.

### Cost

These figures are estimates for the Japanese GBIF table. They are verified
when the rollups are built.

| Table | Rows | Size | Bytes billed per query |
|---|---|---|---|
| Raw | 12.1 M | 1.58 GB | ~100 MB – 1 GB, depending on the columns used |
| `rollup_g4` | ~10⁵–10⁶ | tens of MB | ~10 MB (BigQuery's minimum per query) |
| `rollup_g6` | a few M | a few hundred MB | ~10–100 MB |

Moving the time slider over a country view hits `rollup_g4` at about
10 MB per query. Identical queries within 24 hours come from BigQuery's
result cache and are not billed.

## Capabilities

`GET /v1/sources` reports what a source can aggregate:

```json
"capabilities": { "bbox": true, "near": false, "where": "server", "maxLimit": 500,
  "aggregate": { "grids": { "geohash": [2, 7] },
                 "metrics": ["count", "countDistinct", "sum", "min", "max", "avg"],
                 "maxGroups": 5000 } }
```

`"aggregate": false` means the source cannot aggregate.

## Paper check against other sources

- **Loaded vector tiles (client side):**
  - The same request can be evaluated in JavaScript over the features of
    the loaded tiles.
  - Geohash cells come from each feature's representative point.
  - It reports `"scope": "loaded-tiles"`.
  - Nothing in the request is BigQuery-specific.
- **ArcGIS Feature Service:**
  - `outStatistics` with `groupByFieldsForStatistics` covers `["get", …]`
    groups and count, sum, min, max and avg.
  - Grid grouping and distinct counts are not assumed. The source would
    advertise `grids: {}` and omit `countDistinct`.
  - The capability shape expresses this without changes.
- **Mapbox Tilequery:** `"aggregate": false`.

## Errors added

- `too_many_groups` (400): the grid estimate exceeds `maxGroups`.
- `not_aggregatable` (400): a metric or group key the source does not
  support. It applies only when no table can answer. If a rollup cannot
  answer but the raw table can, the raw table is used.

## Not in this step

- Binning number columns (for example decades). Use `where` ranges, one
  request per bin, until the demo shows it is needed.
- H3 or S2 grids.
- Server-side caching of aggregate responses in the proxy. BigQuery's own
  result cache is relied on first, and it is measured in the demo.
