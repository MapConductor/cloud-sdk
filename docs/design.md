# MapConductor Cloud SDK — design (v1 draft)

Status: draft for review. Scope of v1: **BigQuery behind a proxy on Cloud Run**,
with a JavaScript client.

## Goals

- Let apps query features (a SELECT with WHERE, bbox, columns, limit) from
  cloud data services without shipping the service's credentials in the app.
- Ship this as open source that each user deploys in their own cloud. There
  is no hosted MapConductor service; the operator of a proxy is whoever
  deploys it.
- One proxy, configured by a policy file, rather than one package per
  host × provider. Ready-to-deploy setups live under `examples/`.

## Non-goals (v1)

- Display filtering. Drawing stays with style `filter` expressions in the
  vector tile packages; this SDK only returns data.
- Arbitrary SQL from clients. Named, parameterised queries may come later.
- Cross-cloud identity (e.g. Lambda calling BigQuery).
- Hosts other than Cloud Run, and providers other than BigQuery. The core is
  written so they can be added, and Mapbox Tilequery is checked against the
  protocol on paper (see the end of this document).

## Components

```
cloud-sdk/
  packages/
    protocol/        request/response types, the filter grammar and its validator
    server-core/     fetch-style handler: attestation, policy, limits, routing
    provider-bigquery/  filter → SQL, job execution, row → feature conversion
    client-js/       typed client for the protocol, App Check token plumbing
  examples/
    cloudrun-for-bigquery/   Dockerfile, policy file, deploy script
  docs/
```

TypeScript throughout, npm workspaces, Node 26. The server core exposes
`handle(request: Request): Promise<Response>` (Fetch API types) so that hosts
are thin adapters; on Cloud Run it is a plain Node HTTP server.

## Trust model

- TLS protects the connection and authenticates the proxy. There is no
  additional key exchange on top of it.
- **App attestation** says the request comes from a genuine build of the
  operator's app. v1 verifies **Firebase App Check** tokens, which cover Play
  Integrity (Android), App Attest / DeviceCheck (iOS) and reCAPTCHA
  Enterprise (web). The verifier is an interface so other schemes can be
  plugged in.
- The web cannot prove an app's identity strongly. Operators who serve
  browsers should combine App Check with origin checks and rate limits, and
  the docs say so.
- Attestation does not make a request safe. **Everything that costs money or
  exposes data is decided by the proxy's policy**: which tables and columns
  exist, row limits, and the byte cap for BigQuery. Clients send a filter
  tree; the proxy compiles SQL.
- Defaults are closed: an empty policy exposes nothing.

### App Check verification

- Header: `X-Firebase-AppCheck: <token>`.
- The token is a JWT signed with RS256. Keys come from
  `https://firebaseappcheck.googleapis.com/v1/jwks` and are cached.
- Checks:
  - `iss` is `https://firebaseappcheck.googleapis.com/<projectNumber>`.
  - `aud` contains `projects/<projectNumber>`.
  - `exp` is still in the future.
  - `sub` (the app ID) is in the policy's allow list.
- Needs no Google credentials, so it works on any host.
- Replay protection (limited-use tokens) needs a call to the App Check API.
  It is optional and left for later.

## Protocol v1

All bodies are JSON. Errors are `{ "error": { "code": string, "message": string } }`
with a matching HTTP status.

### `GET /v1/sources`

Lists what the policy exposes, so clients can build UIs without hardcoding.

```json
{ "sources": [
  { "id": "buildings",
    "columns": [ { "name": "height", "type": "number" }, { "name": "name", "type": "string" } ],
    "capabilities": { "bbox": true, "where": true, "maxLimit": 1000 } } ] }
```

### `POST /v1/query`

```json
{ "source": "buildings",
  "where": ["all", [">=", ["get", "height"], 100], ["==", ["get", "kind"], "commercial"]],
  "bbox": [139.70, 35.65, 139.80, 35.72],
  "select": ["name", "height"],
  "limit": 200,
  "cursor": null }
```

```json
{ "type": "FeatureCollection",
  "features": [ { "type": "Feature", "id": "…", "properties": { "name": "…", "height": 120 },
                  "geometry": { "type": "Polygon", "coordinates": [] } } ],
  "scope": "dataset",
  "truncated": true,
  "cursor": "…opaque…",
  "stats": { "bytesProcessed": 1048576, "bytesBilled": 10485760 } }
```

- `source` is a logical name from the policy. Clients never name tables.
- `select` lists columns to return. If it is missing, all of the source's
  columns are returned. The id and geometry are always included.
- `limit` is capped by the policy.
- `truncated` is true when more rows matched than were returned.
- `scope` is `"dataset"` for cloud sources. The tile-backed source in
  react-vectortile reports `"loaded-tiles"`.
- `cursor` is opaque and signed by the proxy. Clients pass it back to get the
  next page with the same request.

### Filter grammar

The filter is a **strict subset of MapLibre filter expressions**. The same
value therefore works unchanged against loaded vector tiles, where the
renderer core evaluates it, and against the proxy, which compiles it.

```
filter  := ["all", filter…] | ["any", filter…] | ["!", filter]
         | [cmp, operand, operand]       cmp ∈ == != < <= > >=
         | ["in", operand, ["literal", [scalar…]]]
operand := ["get", column] | scalar
scalar  := string | number | boolean | null
```

- Exactly one side of a comparison must be `["get", …]`.
- Comparing with `null` compiles to `IS NULL` or `IS NOT NULL`.
- Missing values follow MapLibre: a comparison or `in` with a missing value
  is false, except `!=`, which is true. Providers must keep this under `!`.
  For example, SQL wraps comparisons in `COALESCE(…, FALSE)` and compiles
  `!=` to `IS DISTINCT FROM`.
- Literal types must match the column's declared type. Ordering comparisons
  (`<`, `<=`, `>`, `>=`) are not allowed on booleans.
- `in` lists are limited too (default: 100 values).
- Column names must be in the source's column list, otherwise the request
  fails with `400 unknown_column`.
- Maximum depth and node count are policy-limited (defaults: 8 and 64).
- The validator lives in `protocol` and runs on both client and server. The
  server never trusts the client's validation.

## Policy file

YAML, loaded at start-up. The path comes from `MC_POLICY` (default
`/etc/mapconductor/policy.yaml`).

```yaml
attestation:
  appCheck:
    projectNumber: "123456789"
    appIds: ["1:123456789:web:abc", "1:123456789:android:def"]
  allowUnattested: false        # true only for local development
cors:
  origins: ["https://example.com"]
limits:
  requestsPerMinute: 60         # per app ID + client IP, per instance (v1)
sources:
  buildings:
    provider: bigquery
    table: my-project.my_dataset.buildings
    id: building_id
    geometry: geom                # GEOGRAPHY column
    columns: { name: string, height: number, kind: string }
    maxLimit: 1000
    maxBytesBilled: 1000000000    # 1 GB per query; required for bigquery sources
```

## BigQuery provider

- **Credentials:** Application Default Credentials. On Cloud Run that is the
  service's own service account, so no key file exists anywhere. Required
  roles:
  - `roles/bigquery.jobUser` on the billing project.
  - `roles/bigquery.dataViewer` on each exposed dataset.
- **SQL compilation:**
  ```sql
  SELECT `building_id` AS __mc_id, ST_ASGEOJSON(`geom`) AS __mc_geometry, `name`, `height`
  FROM `my-project.my_dataset.buildings`
  WHERE (ST_INTERSECTSBOX(`geom`, @p0, @p1, @p2, @p3))
    AND (COALESCE(`height` >= @p4, FALSE) AND COALESCE(`kind` = @p5, FALSE))
  LIMIT 10001          -- maxRows + 1
  ```
  - Identifiers come only from the policy and are backtick-quoted after
    validation.
  - Every value is a typed query parameter.
  - The request's `limit` is the page size (`maxResults`).
  - `LIMIT maxRows+1` caps the rows over all pages. It lets the last page
    tell a capped result from a complete one.
  - If a bbox crosses the antimeridian (`west > east`), it is split into
    two `ST_INTERSECTSBOX` terms joined by `OR`.
  - `ST_INTERSECTSBOX` is used rather than a bbox polygon, because BigQuery
    treats polygon edges as geodesic and a large box would bulge.
- **Execution:**
  - Call `jobs.query` with `maximumBytesBilled` taken from the policy and
    `useLegacySql: false`.
  - If the result is not ready, poll `getQueryResults` until the request
    deadline, then fail with `504 query_timeout`.
  - Paging uses the job's `pageToken`. It is wrapped in the signed cursor
    together with the job ID and a hash of the request, so a cursor cannot be
    replayed against a different query.
  - A query that would exceed the byte cap fails in BigQuery and is reported
    as `413 query_too_expensive`.
- **Types:**
  - INT64 values within ±2^53 become numbers; larger ones become strings.
  - NUMERIC and BIGNUMERIC become strings.
  - TIMESTAMP, DATE and DATETIME become ISO 8601 strings.
  - GEOGRAPHY is returned through `ST_ASGEOJSON` and parsed.

## Cloud Run example

`examples/cloudrun-for-bigquery/`:
- `Dockerfile` (distroless Node 26)
- `setup.sql`: extracts amenities around Tokyo from
  `bigquery-public-data.geo_openstreetmap.planet_features_points` into a
  small table clustered on geometry.
- `policy.yaml`, plus `policy.local.yaml` for running without App Check.
  `${NAME}` placeholders are filled from the environment.
- `deploy.sh`, which wraps Cloud Build and `gcloud run deploy`.
  - It creates a dedicated service account with the two roles above.
  - It keeps the cursor key in Secret Manager.
  - It sets `--max-instances` so that cost stays bounded.

Rate limits are per instance in v1. The docs state that the effective limit
is `requestsPerMinute × instances`.

## JavaScript client

```ts
const cloud = createCloudClient({
  endpoint: 'https://query-xyz.a.run.app',
  appCheck: () => getToken(appCheck).then(t => t.token),
});
const result = await cloud.query({
  source: 'buildings', where, bbox, select: ['name'], limit: 200,
}, { signal });
```

React bindings (for example `useFeatureQuery`) and the Android and iOS
clients come after the protocol settles.

## Paper check: Mapbox Tilequery

Mapbox Tilequery accepts a point, a radius, layers and a limit of 50. It has
no attribute filter and no paging. In this protocol that means:

- `capabilities` would be `{ "bbox": false, "point": true, "where": "client", "maxLimit": 50 }`.
- A `where` would be applied by the proxy after the call.
- The response would set `"filteredAfterLimit": true`, so clients know the
  count may be short.

The protocol therefore needs:
- a point+radius spatial parameter, alongside `bbox`;
- a way to report "filtered after the limit".

Both are reserved in v1 (`near: { lon, lat, radiusMeters }` and
`filteredAfterLimit`), but neither is implemented yet.

## Decisions

- License: Apache-2.0.
- `GET /v1/sources` requires attestation, like every route except `GET /health`.
- Demo data: a small table that the example builds itself (`setup.sql`).

## Open questions

- Should there be a dry-run estimate endpoint (`POST /v1/query:estimate`)
  for UIs that warn before expensive queries?
- Behind Cloud Run's front end, the caller's address is taken from the last
  `X-Forwarded-For` entry. Check this against real traffic. It is only a
  rate-limit key; the app ID is part of the key as well.
