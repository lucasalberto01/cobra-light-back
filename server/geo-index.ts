import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './db';

export interface GeoFeatureProperties {
  key: string;
  mkey: string;
  name: string;
  municipality: string;
}

export interface GeoIndex {
  /** Chaves de polígono disponíveis no GeoJSON normalizado. */
  keys: Set<string>;
  polygons: number;
  municipalities: number;
  featureCount: number;
  generatedAt: string | null;
  path: string;
  exists: boolean;
}

const GEO_PATH = path.join(ROOT, 'public', 'data', 'neighborhoods.geojson');

let cached: GeoIndex | null = null;

export function getGeoIndex(): GeoIndex {
  if (cached) return cached;
  try {
    const raw = JSON.parse(fs.readFileSync(GEO_PATH, 'utf8')) as {
      features: Array<{ properties: GeoFeatureProperties }>;
    };
    const keys = new Set<string>();
    const municipalities = new Set<string>();
    for (const feature of raw.features) {
      if (feature.properties?.key) keys.add(feature.properties.key);
      if (feature.properties?.mkey) municipalities.add(feature.properties.mkey);
    }
    cached = {
      keys,
      polygons: raw.features.length,
      municipalities: municipalities.size,
      featureCount: raw.features.length,
      generatedAt: fs.statSync(GEO_PATH).mtime.toISOString(),
      path: GEO_PATH,
      exists: true,
    };
  } catch {
    cached = {
      keys: new Set(),
      polygons: 0,
      municipalities: 0,
      featureCount: 0,
      generatedAt: null,
      path: GEO_PATH,
      exists: false,
    };
  }
  return cached;
}
