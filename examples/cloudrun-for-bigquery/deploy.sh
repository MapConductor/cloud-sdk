#!/usr/bin/env bash
# Deploys the proxy to Cloud Run in your own project. Run from the repository
# root after setup.sql has created the demo table.
#
#   GOOGLE_CLOUD_PROJECT=my-project \
#   FIREBASE_PROJECT_NUMBER=123456789 \
#   FIREBASE_APP_IDS="1:123456789:web:abc, 1:123456789:ios:def" \
#   ALLOWED_ORIGINS="https://example.com, http://localhost:4003" \
#   examples/cloudrun-for-bigquery/deploy.sh
set -euo pipefail

: "${GOOGLE_CLOUD_PROJECT:?set GOOGLE_CLOUD_PROJECT}"
: "${FIREBASE_PROJECT_NUMBER:?set FIREBASE_PROJECT_NUMBER}"
: "${FIREBASE_APP_IDS:?set FIREBASE_APP_IDS}"
: "${ALLOWED_ORIGINS:?set ALLOWED_ORIGINS}"
REGION="${REGION:-asia-northeast1}"
SERVICE="${SERVICE:-mapconductor-query}"
MAX_INSTANCES="${MAX_INSTANCES:-3}"
DATASET="${DATASET:-gbif_jp}"
DATASET_LOCATION="${DATASET_LOCATION:-US}"

project=(--project "$GOOGLE_CLOUD_PROJECT")
sa="${SERVICE}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com"
image="${REGION}-docker.pkg.dev/${GOOGLE_CLOUD_PROJECT}/mapconductor/${SERVICE}:$(date +%Y%m%d%H%M%S)"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  bigquery.googleapis.com secretmanager.googleapis.com "${project[@]}"

# A service account that can run queries and read the demo dataset, nothing else.
gcloud iam service-accounts describe "$sa" "${project[@]}" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$SERVICE" --display-name "MapConductor query proxy" "${project[@]}"
gcloud projects add-iam-policy-binding "$GOOGLE_CLOUD_PROJECT" \
  --member "serviceAccount:$sa" --role roles/bigquery.jobUser --condition None >/dev/null
# A dataset-level grant through SQL: `bq add-iam-policy-binding` on datasets
# needs allowlisting. A GRANT statement bills nothing.
bq query --project_id "$GOOGLE_CLOUD_PROJECT" --location "$DATASET_LOCATION" --use_legacy_sql=false \
  "GRANT \`roles/bigquery.dataViewer\` ON SCHEMA \`${GOOGLE_CLOUD_PROJECT}.${DATASET}\` TO \"serviceAccount:${sa}\"" >/dev/null

# The key that signs paging cursors, shared by every instance.
if ! gcloud secrets describe mc-cursor-secret "${project[@]}" >/dev/null 2>&1; then
  openssl rand -base64 32 | gcloud secrets create mc-cursor-secret --data-file - "${project[@]}"
fi
gcloud secrets add-iam-policy-binding mc-cursor-secret \
  --member "serviceAccount:$sa" --role roles/secretmanager.secretAccessor "${project[@]}" >/dev/null

gcloud artifacts repositories describe mapconductor --location "$REGION" "${project[@]}" >/dev/null 2>&1 ||
  gcloud artifacts repositories create mapconductor --repository-format docker --location "$REGION" "${project[@]}"
gcloud builds submit --config examples/cloudrun-for-bigquery/cloudbuild.yaml \
  --substitutions "_IMAGE=${image}" "${project[@]}" .

# Callers are checked by App Check inside the proxy, so Cloud Run itself is public.
gcloud run deploy "$SERVICE" --image "$image" --region "$REGION" "${project[@]}" \
  --service-account "$sa" \
  --allow-unauthenticated \
  --max-instances "$MAX_INSTANCES" \
  `# "^@^" makes @ the separator, since the lists hold commas.` \
  --set-env-vars "^@^GOOGLE_CLOUD_PROJECT=${GOOGLE_CLOUD_PROJECT}@FIREBASE_PROJECT_NUMBER=${FIREBASE_PROJECT_NUMBER}@FIREBASE_APP_IDS=${FIREBASE_APP_IDS}@ALLOWED_ORIGINS=${ALLOWED_ORIGINS}" \
  --set-secrets "MC_CURSOR_SECRET=mc-cursor-secret:latest"
