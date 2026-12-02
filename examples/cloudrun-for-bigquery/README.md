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
- grid aggregates that would exceed `maxGroups` are refused rather than cut;
- requests are rate-limited;
- the service scales to at most `MAX_INSTANCES` (3).

## 1. Create the demo tables

The demo serves GBIF occurrence records in Japan (12 million rows). Building
the base table reads about 294 GB once; see the comments in `setup.sql`.
Records are licensed CC0, CC BY or CC BY-NC by their publishers, so credit
"GBIF.org" wherever results are shown.

```sh
bq mk --dataset --location=US $GOOGLE_CLOUD_PROJECT:gbif_jp
bq query --use_legacy_sql=false --dataset_id=$GOOGLE_CLOUD_PROJECT:gbif_jp \
  --maximum_bytes_billed=300000000000 < examples/cloudrun-for-bigquery/setup.sql
```

Then build the rollups the policy declares. Each reads the base table once
(about 1 GB).

```sh
cd examples/cloudrun-for-bigquery
for i in 0 1; do
  GOOGLE_CLOUD_PROJECT=my-project node rollup-sql.ts policy.local.yaml occurrences $i |
    bq query --use_legacy_sql=false --project_id=my-project
done
```

## 2. Run locally

Use your own credentials (`gcloud auth application-default login`). This
uses `policy.local.yaml`, which accepts requests without App Check.

```sh
cd examples/cloudrun-for-bigquery
GOOGLE_CLOUD_PROJECT=my-project npm run local
# Bird records per ~127 x 156 km cell across Japan since 2010 (answered from rollup_g4)
curl -s localhost:8080/v1/query -d '{"source":"occurrences","bbox":[122,24,146,46],
  "where":["all",["==",["get","class"],"Aves"],[">=",["get","year"],2010]],
  "aggregate":{"groupBy":[["geohash",3]],"metrics":{"n":["count"],"species":["countDistinct","species"]}}}'
```

## 3. Deploy

```sh
GOOGLE_CLOUD_PROJECT=my-project \
FIREBASE_PROJECT_NUMBER=123456789 \
FIREBASE_APP_IDS="1:123456789:web:abc, 1:123456789:ios:def" \
ALLOWED_ORIGINS="https://example.com, http://localhost:4003" \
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
