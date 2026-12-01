-- Builds the example's table: GBIF occurrences in Japan, with a GEOGRAPHY
-- point, partitioned by year and clustered for "class + bbox" queries.
--
-- The source table (bigquery-public-data.gbif.occurrences, 2.1 TB) is not
-- clustered, so this reads the selected columns in full once: about 294 GB,
-- roughly 30% of BigQuery's monthly free tier. Including gbifid would add
-- about 47 GB, so rows get a generated id instead.
--
-- Create the dataset first, in the source's location:
--   bq mk --dataset --location=US $GOOGLE_CLOUD_PROJECT:gbif_jp
-- then run:
--   bq query --use_legacy_sql=false --dataset_id=$GOOGLE_CLOUD_PROJECT:gbif_jp \
--     --maximum_bytes_billed=300000000000 < setup.sql
-- If the project has a daily query quota below 300 GB, raise it for this run.
CREATE OR REPLACE TABLE gbif_jp.occurrences
PARTITION BY RANGE_BUCKET(year, GENERATE_ARRAY(1900, 2031, 1))
CLUSTER BY class, geometry
AS
SELECT
  GENERATE_UUID() AS id,
  ST_GEOGPOINT(decimallongitude, decimallatitude) AS geometry,
  class,
  `order`,
  species,
  year,
  month
FROM `bigquery-public-data.gbif.occurrences`
WHERE countrycode = 'JP'
  AND decimallatitude BETWEEN -90 AND 90
  AND decimallongitude BETWEEN -180 AND 180;
