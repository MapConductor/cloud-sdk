-- Builds the example's table: amenities around Tokyo from the OpenStreetMap
-- public dataset, clustered on geometry so bbox queries read little data.
-- Run once with:
--   bq query --use_legacy_sql=false --project_id=$GOOGLE_CLOUD_PROJECT < setup.sql
-- The source table is clustered too; the scan is a fraction of its ~27 GB.

CREATE SCHEMA IF NOT EXISTS mapconductor_demo OPTIONS (location = 'US');

CREATE OR REPLACE TABLE mapconductor_demo.tokyo_pois
CLUSTER BY geometry
AS
SELECT
  osm_id,
  geometry,
  (SELECT value FROM UNNEST(all_tags) WHERE key = 'name') AS name,
  (SELECT value FROM UNNEST(all_tags) WHERE key = 'amenity') AS amenity,
  (SELECT value FROM UNNEST(all_tags) WHERE key = 'cuisine') AS cuisine,
  (SELECT value FROM UNNEST(all_tags) WHERE key = 'opening_hours') AS opening_hours
FROM `bigquery-public-data.geo_openstreetmap.planet_features_points`
WHERE ST_INTERSECTSBOX(geometry, 139.5, 35.5, 140.0, 35.85)
  AND EXISTS (SELECT 1 FROM UNNEST(all_tags) WHERE key = 'amenity');
