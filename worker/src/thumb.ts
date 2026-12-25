/**
 * Slack 雨通知のサムネイル（地図＋雨雲＋地点ピン）向けの純粋関数と定数。
 */

import type { RadarMetaV1 } from "./types";
import { decodePng } from "./png";
import { clampEvenZoom, pointInCoverage } from "./precip";

export const THUMB_SIZE = 256;
export const THUMB_DEFAULT_ZOOM = 8;
export const THUMB_UPSTREAM_TIMEOUT_MS = 4_000;
export const THUMB_CACHE_CONTROL = "public, max-age=86400";
export const THUMB_BASEMAP_URL = "https://tile.openstreetmap.org";
export const THUMB_BASEMAP_USER_AGENT =
  "rainmap-worker/0.1 (+https://github.com/ysk373/rainmap)";

const RADAR_OPACITY = 0.75;
const PIN_RED: readonly [number, number, number] = [0xd3, 0x2f, 0x2f];

export type ThumbQueryResult =
  | { ok: true; lat: number; lon: number; frameId: string; zoom: number }
  | { ok: false; status: number; error_code: string; message: string };

export function parseFrameParts(frameId: string): { basetime: string; validtime: string } | null {
  let id = frameId;
  try {
    id = decodeURIComponent(frameId);
  } catch {
    /* そのまま */
  }
  const idx = id.indexOf("_");
  if (idx <= 0 || idx === id.length - 1) return null;
  const basetime = id.slice(0, idx);
  const validtime = id.slice(idx + 1);
  if (!/^\d{14}$/.test(basetime) || !/^\d{14}$/.test(validtime)) return null;
  return { basetime, validtime };
}

export function parseThumbQuery(
  params: URLSearchParams,
  zoomBounds: { min: number; max: number },
): ThumbQueryResult {
  const lat = Number.parseFloat(params.get("lat") || "");
  const lon = Number.parseFloat(params.get("lon") || "");
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return {
      ok: false,
      status: 400,
      error_code: "invalid_lat_lon",
      message: "lat / lon を十進度（WGS84）で指定してください。",
    };
  }
  if (!pointInCoverage(lat, lon)) {
    return {
      ok: false,
      status: 400,
      error_code: "out_of_coverage",
      message: "指定地点は rainmap の coverage（日本域）外です。",
    };
  }

  const frameId = params.get("frame_id") || "";
  if (!parseFrameParts(frameId)) {
    return {
      ok: false,
      status: 400,
      error_code: "invalid_frame_id",
      message: "frame_id の形式が不正です。",
    };
  }

  const zoomRaw = Number.parseInt(params.get("z") || String(THUMB_DEFAULT_ZOOM), 10);
  const zoom = clampEvenZoom(
    Number.isFinite(zoomRaw) ? zoomRaw : THUMB_DEFAULT_ZOOM,
    zoomBounds.min,
    zoomBounds.max,
  );

  return { ok: true, lat, lon, frameId, zoom };
}

export function findFrame(
  frames: RadarMetaV1["frames"],
  frameId: string,
): RadarMetaV1["frames"][number] | null {
  return frames.find((f) => f.id === frameId) ?? null;
}

export function thumbCacheKey(
  origin: string,
  lat: number,
  lon: number,
  frameId: string,
  zoom: number,
): string {
  const base = origin.replace(/\/$/, "");
  return `${base}/api/v1/radar/thumb.png?lat=${Number(lat)}&lon=${Number(lon)}&frame_id=${encodeURIComponent(frameId)}&z=${Number(zoom)}`;
}

export function basemapTileUrl(z: number, x: number, y: number): string {
  return `${THUMB_BASEMAP_URL}/${z}/${x}/${y}.png`;
}

export function lonLatToWorldPixel(
  lat: number,
  lon: number,
  z: number,
): { gx: number; gy: number } {
  const n = 2 ** z;
  const gx = ((lon + 180) / 360) * n * THUMB_SIZE;
  const latRad = (lat * Math.PI) / 180;
  const gy = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n * THUMB_SIZE;
  return { gx, gy };
}

export type ThumbTilePlacement = { x: number; y: number; dx: number; dy: number };

/** 中心 (gx, gy) の 256×256 窓が重なる XYZ タイル（最大 4 枚）と窓内の貼り付け位置 */
export function thumbTileSet(gx: number, gy: number): ThumbTilePlacement[] {
  const left = Math.floor(gx) - THUMB_SIZE / 2;
  const top = Math.floor(gy) - THUMB_SIZE / 2;
  const x0 = Math.floor(left / THUMB_SIZE);
  const x1 = Math.floor((left + THUMB_SIZE - 1) / THUMB_SIZE);
  const y0 = Math.floor(top / THUMB_SIZE);
  const y1 = Math.floor((top + THUMB_SIZE - 1) / THUMB_SIZE);
  const tiles: ThumbTilePlacement[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      tiles.push({ x, y, dx: x * THUMB_SIZE - left, dy: y * THUMB_SIZE - top });
    }
  }
  return tiles;
}

export async function fetchBasemapTile(
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(basemapTileUrl(z, x, y), {
    headers: { "User-Agent": THUMB_BASEMAP_USER_AGENT },
    signal: signal ?? AbortSignal.timeout(THUMB_UPSTREAM_TIMEOUT_MS),
  });
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeUint32Be(out: Uint8Array, offset: number, value: number): void {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32Be(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  writeUint32Be(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

export async function encodePng(
  rgba: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const dst = y * (1 + rowBytes);
    raw[dst] = 0; // filter: none
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1);
  }
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
  const idat = new Uint8Array(await new Response(stream).arrayBuffer());

  const ihdr = new Uint8Array(13);
  writeUint32Be(ihdr, 0, width);
  writeUint32Be(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    png.set(c, off);
    off += c.length;
  }
  return png;
}

async function decodeThumbTile(png: Uint8Array) {
  const decoded = await decodePng(png);
  if (decoded.width !== THUMB_SIZE || decoded.height !== THUMB_SIZE) {
    throw new Error("thumb_unexpected_size");
  }
  return decoded;
}

function tileOverlap(dx: number, dy: number): { x0: number; x1: number; y0: number; y1: number } {
  return {
    x0: Math.max(0, -dx),
    x1: Math.min(THUMB_SIZE, THUMB_SIZE - dx),
    y0: Math.max(0, -dy),
    y1: Math.min(THUMB_SIZE, THUMB_SIZE - dy),
  };
}

export async function renderThumbPng(
  baseTiles: readonly Uint8Array[],
  radarTiles: readonly Uint8Array[],
  placements: readonly ThumbTilePlacement[],
): Promise<Uint8Array> {
  if (baseTiles.length !== placements.length || radarTiles.length !== placements.length) {
    throw new Error("thumb_tile_count_mismatch");
  }
  const bases = await Promise.all(baseTiles.map(decodeThumbTile));
  const radars = await Promise.all(radarTiles.map(decodeThumbTile));

  const out = new Uint8Array(THUMB_SIZE * THUMB_SIZE * 4);
  for (let n = 0; n < placements.length; n++) {
    const p = placements[n]!;
    const tile = bases[n]!;
    const { x0, x1, y0, y1 } = tileOverlap(p.dx, p.dy);
    for (let ty = y0; ty < y1; ty++) {
      const wy = p.dy + ty;
      const src = (ty * THUMB_SIZE + x0) * 4;
      const dst = (wy * THUMB_SIZE + p.dx + x0) * 4;
      out.set(tile.rgba.subarray(src, src + (x1 - x0) * 4), dst);
    }
  }

  for (let n = 0; n < placements.length; n++) {
    const p = placements[n]!;
    const tile = radars[n]!;
    const { x0, x1, y0, y1 } = tileOverlap(p.dx, p.dy);
    for (let ty = y0; ty < y1; ty++) {
      const wy = p.dy + ty;
      for (let tx = x0; tx < x1; tx++) {
        const si = (ty * THUMB_SIZE + tx) * 4;
        const a = tile.rgba[si + 3]! / 255;
        if (a <= 0) continue;
        const alpha = RADAR_OPACITY * a;
        const inv = 1 - alpha;
        const di = (wy * THUMB_SIZE + p.dx + tx) * 4;
        out[di] = Math.round(out[di]! * inv + tile.rgba[si]! * alpha);
        out[di + 1] = Math.round(out[di + 1]! * inv + tile.rgba[si + 1]! * alpha);
        out[di + 2] = Math.round(out[di + 2]! * inv + tile.rgba[si + 2]! * alpha);
      }
    }
  }

  const cx = THUMB_SIZE / 2;
  const cy = THUMB_SIZE / 2;
  const r = 8;
  const px0 = Math.max(0, Math.floor(cx - r) - 1);
  const px1 = Math.min(THUMB_SIZE - 1, Math.ceil(cx + r) + 1);
  const py0 = Math.max(0, Math.floor(cy - r) - 1);
  const py1 = Math.min(THUMB_SIZE - 1, Math.ceil(cy + r) + 1);
  for (let y = py0; y <= py1; y++) {
    for (let x = px0; x <= px1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d > r) continue;
      const o = (y * THUMB_SIZE + x) * 4;
      if (d <= 4) {
        out[o] = PIN_RED[0];
        out[o + 1] = PIN_RED[1];
        out[o + 2] = PIN_RED[2];
        out[o + 3] = 255;
      } else if (d <= 6) {
        out[o] = 255;
        out[o + 1] = 255;
        out[o + 2] = 255;
        out[o + 3] = 255;
      } else {
        out[o] = Math.round(out[o]! * 0.45);
        out[o + 1] = Math.round(out[o + 1]! * 0.45);
        out[o + 2] = Math.round(out[o + 2]! * 0.45);
        out[o + 3] = Math.round(255 * 0.55 + out[o + 3]! * 0.45);
      }
    }
  }

  return encodePng(out, THUMB_SIZE, THUMB_SIZE);
}
