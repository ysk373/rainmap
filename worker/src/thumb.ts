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

export async function renderThumbPng(
  basePng: Uint8Array,
  radarPng: Uint8Array,
  px: number,
  py: number,
): Promise<Uint8Array> {
  const base = await decodePng(basePng);
  const radar = await decodePng(radarPng);
  if (
    base.width !== THUMB_SIZE ||
    base.height !== THUMB_SIZE ||
    radar.width !== THUMB_SIZE ||
    radar.height !== THUMB_SIZE
  ) {
    throw new Error("thumb_unexpected_size");
  }

  const out = new Uint8Array(base.rgba);
  for (let o = 0; o < out.length; o += 4) {
    const a = radar.rgba[o + 3]! / 255;
    if (a <= 0) continue;
    const alpha = RADAR_OPACITY * a;
    const inv = 1 - alpha;
    out[o] = Math.round(out[o]! * inv + radar.rgba[o]! * alpha);
    out[o + 1] = Math.round(out[o + 1]! * inv + radar.rgba[o + 1]! * alpha);
    out[o + 2] = Math.round(out[o + 2]! * inv + radar.rgba[o + 2]! * alpha);
  }

  const y0 = Math.max(0, py - 8);
  const y1 = Math.min(THUMB_SIZE - 1, py + 8);
  const x0 = Math.max(0, px - 8);
  const x1 = Math.min(THUMB_SIZE - 1, px + 8);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - px, y - py);
      if (d > 8) continue;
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
