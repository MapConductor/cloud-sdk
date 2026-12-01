import type { BBox } from './types.ts';

// Geohash cells as lat/lng rectangles. Each character adds five bits,
// alternating longitude and latitude, longitude first.

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/** Width and height of a cell, in degrees. */
export function geohashCellSize(precision: number): [number, number] {
  const bits = precision * 5;
  const lonBits = Math.ceil(bits / 2);
  const latBits = Math.floor(bits / 2);
  return [360 / 2 ** lonBits, 180 / 2 ** latBits];
}

export function decodeGeohash(hash: string): BBox {
  let west = -180, east = 180, south = -90, north = 90;
  let lon = true;
  for (const ch of hash.toLowerCase()) {
    const value = BASE32.indexOf(ch);
    if (value < 0) throw new Error(`invalid geohash character "${ch}"`);
    for (let bit = 4; bit >= 0; bit--) {
      const on = (value >> bit) & 1;
      if (lon) {
        const mid = (west + east) / 2;
        if (on) west = mid; else east = mid;
      } else {
        const mid = (south + north) / 2;
        if (on) south = mid; else north = mid;
      }
      lon = !lon;
    }
  }
  return [west, south, east, north];
}

/** The cell's rectangle as a GeoJSON polygon. */
export function geohashPolygon(hash: string): { type: 'Polygon'; coordinates: number[][][] } {
  const [w, s, e, n] = decodeGeohash(hash);
  return { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] };
}

/**
 * Grows a box (west <= east) to the boundaries of the cells it touches, so
 * that testing points against the result selects whole cells.
 */
export function widenToCells(bbox: BBox, precision: number): BBox {
  const [dLon, dLat] = geohashCellSize(precision);
  const [west, south, east, north] = bbox;
  const snap = (v: number, origin: number, step: number, up: boolean) =>
    origin + (up ? Math.ceil((v - origin) / step) : Math.floor((v - origin) / step)) * step;
  return [
    Math.max(-180, snap(west, -180, dLon, false)),
    Math.max(-90, snap(south, -90, dLat, false)),
    Math.min(180, snap(east, -180, dLon, true)),
    Math.min(90, snap(north, -90, dLat, true)),
  ];
}

/** How many cells of this precision the boxes touch. */
export function countCells(bboxes: BBox[], precision: number): number {
  const [dLon, dLat] = geohashCellSize(precision);
  let total = 0;
  for (const box of bboxes) {
    const [w, s, e, n] = widenToCells(box, precision);
    total += Math.max(1, Math.round((e - w) / dLon)) * Math.max(1, Math.round((n - s) / dLat));
  }
  return total;
}

/**
 * The precision whose cells come closest to `targetPx` wide on a web map
 * with 256 px tiles at this zoom. Widths step by 4× or 8× per precision, so
 * the result lands within a factor of about three of the target.
 */
export function geohashPrecisionForZoom(zoom: number, options: { min?: number; max?: number; targetPx?: number } = {}): number {
  const { min = 1, max = 12, targetPx = 40 } = options;
  const degreesPerPx = 360 / 256 / 2 ** zoom;
  let best = min;
  let bestError = Infinity;
  for (let p = min; p <= max; p++) {
    const error = Math.abs(Math.log(geohashCellSize(p)[0] / degreesPerPx / targetPx));
    if (error < bestError) {
      best = p;
      bestError = error;
    }
  }
  return best;
}
