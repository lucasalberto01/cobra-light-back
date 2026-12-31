/**
 * Baixa o GeoJSON oficial de bairros da Light, simplifica a geometria e gera
 * public/data/neighborhoods.geojson com chaves normalizadas compatíveis com a API.
 *
 * Uso: npm run geo            (tolerância padrão)
 *      GEO_TOLERANCE=0.0004 npm run geo
 */
import fs from 'node:fs';
import path from 'node:path';
import { geoKey, normalizeMunicipality, prettyName } from '../shared/normalize';

const ROOT = path.resolve(import.meta.dirname, '..');
const SOURCE_URL = 'https://mapa-ocorrencias.light.com.br/bairros.geojson';
const CACHE = path.join(ROOT, 'data', 'cache', 'bairros.source.geojson');
const OUT_DIR = path.join(ROOT, 'public', 'data');
const OUT = path.join(OUT_DIR, 'neighborhoods.geojson');
const TOLERANCE = Number(process.env.GEO_TOLERANCE ?? 0.00035);

type P = [number, number];
type Geometry = { type: 'Polygon'; coordinates: P[][] } | { type: 'MultiPolygon'; coordinates: P[][][] };
interface RawFeature {
  type: 'Feature';
  properties: { NM_BAIRRO: string; NM_MUN: string };
  geometry: Geometry;
}

function sqSegDist(p: P, a: P, b: P): number {
  let x = a[0];
  let y = a[1];
  let dx = b[0] - x;
  let dy = b[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = b[0];
      y = b[1];
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  dx = p[0] - x;
  dy = p[1] - y;
  return dx * dx + dy * dy;
}

function simplifyStep(points: P[], first: number, last: number, sqTol: number, out: P[]): void {
  let maxSqDist = sqTol;
  let index = -1;
  for (let i = first + 1; i < last; i++) {
    const sqDist = sqSegDist(points[i], points[first], points[last]);
    if (sqDist > maxSqDist) {
      index = i;
      maxSqDist = sqDist;
    }
  }
  if (maxSqDist > sqTol) {
    if (index - first > 1) simplifyStep(points, first, index, sqTol, out);
    out.push(points[index]);
    if (last - index > 1) simplifyStep(points, index, last, sqTol, out);
  }
}

function simplifyRadial(points: P[], sqTol: number): P[] {
  let prev = points[0];
  const out: P[] = [prev];
  for (let i = 1; i < points.length - 1; i++) {
    const sqDist = (points[i][0] - prev[0]) ** 2 + (points[i][1] - prev[1]) ** 2;
    if (sqDist > sqTol) {
      out.push(points[i]);
      prev = points[i];
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

function simplifyOpen(points: P[], tolerance: number): P[] {
  if (points.length <= 3) return points;
  const sqTol = tolerance * tolerance;
  const radial = simplifyRadial(points, sqTol);
  if (radial.length <= 3) return radial;
  const out: P[] = [radial[0]];
  simplifyStep(radial, 0, radial.length - 1, sqTol, out);
  out.push(radial[radial.length - 1]);
  return out;
}

function ringArea(ring: P[]): number {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j][0] + ring[i][0]) * (ring[j][1] - ring[i][1]);
  }
  return Math.abs(area / 2);
}

function simplifyRing(ring: P[], tolerance: number): P[] | null {
  if (ring.length < 4) return null;
  const simplified = simplifyOpen(ring, tolerance);
  // Descarta anéis fechados que colapsaram em linha/zero área.
  if (simplified.length < 4 || ringArea(simplified) < 1e-10) return null;
  const first = simplified[0];
  const last = simplified[simplified.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) simplified.push([first[0], first[1]]);
  const rounded: P[] = simplified.map(([lon, lat]) => [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5]);
  const dedup: P[] = [];
  for (const point of rounded) {
    const prev = dedup[dedup.length - 1];
    if (!prev || prev[0] !== point[0] || prev[1] !== point[1]) dedup.push(point);
  }
  if (dedup.length < 4) return null;
  const f = dedup[0];
  const l = dedup[dedup.length - 1];
  if (f[0] !== l[0] || f[1] !== l[1]) dedup.push([f[0], f[1]]);
  return dedup;
}

function simplifyPolygon(rings: P[][], tolerance: number): P[][] | null {
  const outer = simplifyRing(rings[0], tolerance);
  if (!outer) return null;
  const holes: P[][] = [];
  for (let i = 1; i < rings.length; i++) {
    const hole = simplifyRing(rings[i], tolerance);
    if (hole) holes.push(hole);
  }
  return [outer, ...holes];
}

function roundCoord([lon, lat]: number[]): P {
  return [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5];
}

function quantize(geometry: Geometry): Geometry {
  if (geometry.type === 'Polygon') {
    return { type: 'Polygon', coordinates: geometry.coordinates.map((ring) => ring.map(roundCoord)) };
  }
  return { type: 'MultiPolygon', coordinates: geometry.coordinates.map((poly) => poly.map((ring) => ring.map(roundCoord))) };
}

async function main() {
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  if (!fs.existsSync(CACHE)) {
    console.log('Baixando bairros.geojson…');
    const res = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Falha ao baixar GeoJSON: HTTP ${res.status}`);
    fs.writeFileSync(CACHE, Buffer.from(await res.arrayBuffer()));
  }
  const raw = JSON.parse(fs.readFileSync(CACHE, 'utf8')) as { features: RawFeature[] };
  const features: Array<Record<string, unknown>> = [];
  let dropped = 0;
  let rawPoints = 0;
  let outPoints = 0;

  for (const feature of raw.features) {
    const { NM_BAIRRO, NM_MUN } = feature.properties;
    let geometry: Geometry | null = null;
    if (feature.geometry.type === 'Polygon') {
      rawPoints += feature.geometry.coordinates.reduce((s, r) => s + r.length, 0);
      const simplified = simplifyPolygon(feature.geometry.coordinates as P[][], TOLERANCE);
      if (simplified) geometry = { type: 'Polygon', coordinates: simplified };
    } else {
      rawPoints += feature.geometry.coordinates.flat().reduce((s, r) => s + r.length, 0);
      const polys = (feature.geometry.coordinates as P[][][])
        .map((poly) => simplifyPolygon(poly, TOLERANCE))
        .filter((p): p is P[][] => Boolean(p));
      if (polys.length) geometry = { type: 'MultiPolygon', coordinates: polys };
    }
    if (!geometry) {
      dropped++;
      continue;
    }
    outPoints += geometry.type === 'Polygon' ? geometry.coordinates.reduce((s, r) => s + r.length, 0) : geometry.coordinates.flat().reduce((s, r) => s + r.length, 0);
    features.push({
      type: 'Feature',
      properties: {
        key: geoKey(NM_MUN, NM_BAIRRO),
        mkey: normalizeMunicipality(NM_MUN),
        name: prettyName(NM_BAIRRO),
        municipality: prettyName(NM_MUN),
      },
      geometry,
    });
  }

  const fc = { type: 'FeatureCollection', name: 'bairros_light_normalizado', features };
  fs.writeFileSync(OUT, JSON.stringify(fc));
  const rawSize = fs.statSync(CACHE).size;
  const outSize = fs.statSync(OUT).size;
  console.log(`Features: ${raw.features.length} → ${features.length} (${dropped} descartadas)`);
  console.log(`Pontos: ${rawPoints.toLocaleString('pt-BR')} → ${outPoints.toLocaleString('pt-BR')}`);
  console.log(`Tamanho: ${(rawSize / 1e6).toFixed(1)} MB → ${(outSize / 1e6).toFixed(2)} MB`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
