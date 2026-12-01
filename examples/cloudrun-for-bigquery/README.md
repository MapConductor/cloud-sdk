# cloudrun-for-bigquery

The MapConductor query proxy on Cloud Run, in front of a BigQuery table.

## What you operate

When you deploy this, you run the proxy, and the following are your
responsibility:
- the policy (which tables and columns are exposed);
- the BigQuery bill;
- the App Check configuration;
- the logs.

The defaults are deliberately narrow:
- every BigQuery source must set `maxBytesBilled`;
- requests are rate-limited;
- the service scales to at most `MAX_INSTANCES` (3).

## 1. Create the demo table

```sh
bq query --use_legacy_sql=false --project_id=$GOOGLE_CLOUD_PROJECT < examples/cloudrun-for-bigquery/setup.sql
```

## 2. Run locally

Use your own credentials (`gcloud auth application-default login`). This
uses `policy.local.yaml`, which accepts requests without App Check.

```sh
cd examples/cloudrun-for-bigquery
GOOGLE_CLOUD_PROJECT=my-project npm run local
curl -s localhost:8080/v1/query -d '{"source":"tokyo_pois","bbox":[139.76,35.67,139.78,35.69],"where":["==",["get","amenity"],"cafe"],"limit":5}'
```

## 3. Deploy

```sh
GOOGLE_CLOUD_PROJECT=my-project \
FIREBASE_PROJECT_NUMBER=123456789 \
FIREBASE_WEB_APP_ID=1:123456789:web:abc \
ALLOWED_ORIGIN=https://example.com \
examples/cloudrun-for-bigquery/deploy.sh
```

`deploy.sh` does the following:
- creates a service account that can only run queries and read the demo
  dataset;
- stores the cursor-signing key in Secret Manager;
- builds the image with Cloud Build;
- deploys with `--allow-unauthenticated`.

Callers are checked by App Check inside the proxy, not by Cloud Run IAM. If
your organisation forbids public Cloud Run services, put the service behind
a load balancer or API gateway instead.
