import type { MetricOp } from './aggregate.ts';
import type { FilterExpression } from './filter.ts';

export type ColumnType = 'string' | 'number' | 'boolean';

/** [west, south, east, north] in degrees. west > east crosses the antimeridian. */
export type BBox = [number, number, number, number];

/** Reserved for point-and-radius sources (e.g. Mapbox Tilequery); not implemented in v1. */
export interface Near {
  lon: number;
  lat: number;
  radiusMeters: number;
}

export interface QueryRequest {
  source: string;
  where?: FilterExpression;
  bbox?: BBox;
  select?: string[];
  limit?: number;
  cursor?: string | null;
  /** Groups and metrics instead of features. Not combinable with select or cursor. */
  aggregate?: {
    groupBy?: (['geohash', number] | ['get', string])[];
    metrics: Record<string, [MetricOp] | [MetricOp, string]>;
    orderBy?: [string, 'asc' | 'desc'][];
    limit?: number;
  };
}

export interface Capabilities {
  bbox: boolean;
  near: boolean;
  /** "server": the source filters; "client": filtered after the source's limit; false: no filter. */
  where: 'server' | 'client' | false;
  maxLimit: number;
  aggregate:
    | false
    | {
        /** Grid types with their [min, max] precision. */
        grids: { geohash?: [number, number] };
        metrics: MetricOp[];
        maxGroups: number;
      };
}

export interface SourceDescriptor {
  id: string;
  columns: { name: string; type: ColumnType }[];
  capabilities: Capabilities;
}

export interface SourcesResponse {
  sources: SourceDescriptor[];
}

export interface Feature {
  type: 'Feature';
  id?: string | number;
  properties: Record<string, unknown>;
  geometry: GeoJsonGeometry | null;
}

export interface GeoJsonGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: GeoJsonGeometry[];
}

export interface QueryResponse {
  type: 'FeatureCollection';
  features: Feature[];
  /** "dataset": the whole source was searched. "loaded-tiles": only what the client had loaded. */
  scope: 'dataset' | 'loaded-tiles';
  /** More rows matched than were returned. */
  truncated: boolean;
  /** The filter ran after the source's own limit, so matches may be missing. */
  filteredAfterLimit?: boolean;
  cursor?: string;
  stats?: { bytesProcessed?: number; bytesBilled?: number };
  /** Present on aggregate responses. */
  aggregate?: {
    /** Metrics that are estimates. */
    approximate: string[];
    /** "cells": the bbox selected whole cells. "exact": each point was tested. */
    spatial: 'cells' | 'exact';
  };
}
