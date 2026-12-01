# MapConductor Cloud SDK

Query features from cloud data services from an app, without shipping the
service's credentials in the app.

A small proxy runs in your own cloud. It holds the credentials, checks that
each request comes from your app, and turns a typed filter into the service's
own query under a policy you write. MapConductor does not host this proxy.
You deploy and operate it.

Status: early. v1 covers BigQuery behind Cloud Run.

## Packages

| Package | Purpose |
|---|---|
| `@mapconductor/cloud-protocol` | Request and response types, and the filter grammar with its validator |
| `@mapconductor/cloud-server-core` | Fetch-style handler: App Check, policy, rate limits, signed paging cursors |
| `@mapconductor/cloud-provider-bigquery` | Compiles queries to parameterised GoogleSQL and runs them |

## Examples

- [`examples/cloudrun-for-bigquery`](examples/cloudrun-for-bigquery): the
  proxy on Cloud Run, serving OpenStreetMap amenities around Tokyo.

## Filters

A filter is a strict subset of MapLibre filter expressions. The same value
works against vector tiles already loaded on the client and against the
proxy.

```json
["all", [">=", ["get", "height"], 100], ["in", ["get", "kind"], ["literal", ["office", "retail"]]]]
```

See [docs/design.md](docs/design.md) for the protocol, the trust model and
the policy file.

## Development

```sh
npm install
npm test        # runs the TypeScript sources directly on Node 26
npm run build
```

## License

Apache-2.0
