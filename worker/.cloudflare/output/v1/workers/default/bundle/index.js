var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/domain.ts
var JMA_NOWC_TIME_PARSE_MODE = "utc_digits";
function jmaNowcTimeToUtcIso(jma) {
  if (!/^\d{14}$/.test(jma)) {
    throw new Error(`invalid_jma_time:${jma}`);
  }
  const y = jma.slice(0, 4);
  const mo = jma.slice(4, 6);
  const d = jma.slice(6, 8);
  const h = jma.slice(8, 10);
  const mi = jma.slice(10, 12);
  const s = jma.slice(12, 14);
  const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  if (Number.isNaN(ms)) {
    throw new Error(`invalid_jma_time_parse:${jma}`);
  }
  return new Date(ms).toISOString();
}
__name(jmaNowcTimeToUtcIso, "jmaNowcTimeToUtcIso");
var JAPAN_COVERAGE_BBOX = [
  122,
  24,
  154,
  46
];
function parseTargetTimesJson(text, maxBytes = 512e3) {
  const enc = new TextEncoder().encode(text);
  if (enc.byteLength > maxBytes) {
    throw new Error("target_times_too_large");
  }
  const data = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw new Error("target_times_not_array");
  }
  return data.map((row) => {
    if (!row || typeof row !== "object") throw new Error("target_times_row_invalid");
    const o = row;
    if (typeof o.basetime !== "string" || typeof o.validtime !== "string") {
      throw new Error("target_times_missing_fields");
    }
    return {
      basetime: o.basetime,
      validtime: o.validtime,
      elements: Array.isArray(o.elements) ? o.elements.map(String) : void 0
    };
  });
}
__name(parseTargetTimesJson, "parseTargetTimesJson");
function frameIdForEntry(e) {
  return `${e.basetime}_${e.validtime}`;
}
__name(frameIdForEntry, "frameIdForEntry");
function frameRoleFromEntry(e) {
  return e.basetime === e.validtime ? "analysis" : "forecast";
}
__name(frameRoleFromEntry, "frameRoleFromEntry");
function mergeTargetTimeEntries(n1, n2) {
  const map = /* @__PURE__ */ new Map();
  for (const e of n2) {
    map.set(frameIdForEntry(e), e);
  }
  for (const e of n1) {
    map.set(frameIdForEntry(e), e);
  }
  return [...map.values()];
}
__name(mergeTargetTimeEntries, "mergeTargetTimeEntries");
function defaultFrameIndexForInitialView(framesAsc, nowMs) {
  const n = framesAsc.length;
  if (n === 0) return 0;
  for (let i = 0; i < n; i++) {
    const ms = Date.parse(framesAsc[i].time);
    if (!Number.isNaN(ms) && ms >= nowMs) return i;
  }
  let latestAnalysisIdx = 0;
  let anyAnalysis = false;
  for (let i = 0; i < n; i++) {
    if (framesAsc[i].role === "analysis") {
      latestAnalysisIdx = i;
      anyAnalysis = true;
    }
  }
  if (anyAnalysis) return latestAnalysisIdx;
  return n - 1;
}
__name(defaultFrameIndexForInitialView, "defaultFrameIndexForInitialView");
function xyzTileBoundsWgs84(z, x, y) {
  const n = 2 ** z;
  const west = x / n * 360 - 180;
  const east = (x + 1) / n * 360 - 180;
  const north = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI;
  const south = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 1) / n))) * 180 / Math.PI;
  return { west, south, east, north };
}
__name(xyzTileBoundsWgs84, "xyzTileBoundsWgs84");
function tileIntersectsCoverageBbox(z, x, y, bbox) {
  const [cw, cs, ce, cn] = bbox;
  const t = xyzTileBoundsWgs84(z, x, y);
  return !(t.east < cw || t.west > ce || t.north < cs || t.south > cn);
}
__name(tileIntersectsCoverageBbox, "tileIntersectsCoverageBbox");

// src/catalog.ts
var STALE_AFTER_MS = 15 * 60 * 1e3;
function buildRadarMetaV1(input) {
  const { apiOrigin: apiOrigin2, entries, fetchedAtMs, zoomMin, zoomMax } = input;
  const now = Date.now();
  const stale = entries.length === 0 || now - fetchedAtMs > STALE_AFTER_MS;
  const framesAsc = [...entries].filter((e) => !e.elements || e.elements.includes("hrpns")).map((e) => {
    const time = jmaNowcTimeToUtcIso(e.validtime);
    const role = frameRoleFromEntry(e);
    return {
      id: frameIdForEntry(e),
      time,
      zoom_range: { min: zoomMin, max: zoomMax },
      role
    };
  }).sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0);
  let latestAnalysis = null;
  for (const f of framesAsc) {
    if (f.role === "analysis") {
      if (!latestAnalysis || f.time > latestAnalysis) latestAnalysis = f.time;
    }
  }
  const latest_available_time = latestAnalysis;
  const latest_analysis_time = latestAnalysis;
  const forecast_available = framesAsc.some((f) => f.role === "forecast");
  const defaultIdx = defaultFrameIndexForInitialView(framesAsc, now);
  const default_frame_id = framesAsc.length === 0 ? null : framesAsc[defaultIdx].id;
  const tile_url_template = `${apiOrigin2}/tiles/nowc/{frame_id}/{z}/{x}/{y}.png`;
  return {
    contract_version: "1",
    crs: "EPSG:3857",
    tile_url_template,
    latest_available_time,
    latest_analysis_time,
    forecast_available,
    default_frame_id,
    stale,
    coverage: {
      bbox: JAPAN_COVERAGE_BBOX,
      tile_matrix: "XYZ"
    },
    frames: framesAsc,
    time_estimated: false,
    provider_attribution: "\u51FA\u5178\uFF1A\u6C17\u8C61\u5E81\uFF08\u9632\u707D\u6C17\u8C61\u60C5\u5831\u30FB\u30CA\u30A6\u30AD\u30E3\u30B9\u30C8\u7B49\uFF09\u3002\u5229\u7528\u6761\u4EF6\u306F\u516C\u5F0F\u30B5\u30A4\u30C8\u3092\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044\u3002"
  };
}
__name(buildRadarMetaV1, "buildRadarMetaV1");
function fakeMeta(apiOrigin2) {
  const tAnalysis = "2020-01-01T00:00:00Z";
  const tForecast = "2020-01-01T01:00:00Z";
  return {
    contract_version: "1",
    crs: "EPSG:3857",
    tile_url_template: `${apiOrigin2}/tiles/nowc/{frame_id}/{z}/{x}/{y}.png`,
    latest_available_time: tAnalysis,
    latest_analysis_time: tAnalysis,
    forecast_available: true,
    stale: true,
    coverage: {
      bbox: JAPAN_COVERAGE_BBOX,
      tile_matrix: "XYZ"
    },
    frames: [
      {
        id: "fake_analysis",
        time: tAnalysis,
        zoom_range: { min: 4, max: 10 },
        role: "analysis"
      },
      {
        id: "fake_forecast",
        time: tForecast,
        zoom_range: { min: 4, max: 10 },
        role: "forecast"
      }
    ],
    default_frame_id: "fake_analysis",
    time_estimated: true,
    provider_attribution: "FAKE PROVIDER\uFF08\u958B\u767A\u30FB\u30C6\u30B9\u30C8\u7528\uFF09"
  };
}
__name(fakeMeta, "fakeMeta");

// src/geocode.ts
var GSI_ADDRESS_SEARCH_URL = "https://msearch.gsi.go.jp/address-search/AddressSearch";
var MAX_QUERY_LENGTH = 120;
var MAX_RESULTS = 8;
var FETCH_TIMEOUT_MS = 8e3;
var GSI_GEOCODE_ATTRIBUTION = "\u4F4F\u6240\u691C\u7D22: \u56FD\u571F\u5730\u7406\u9662\uFF08\u5730\u7406\u9662\u5730\u56F3\u3002https://maps.gsi.go.jp/ \uFF09";
function pointInJapanCoverage(lon, lat) {
  const [w, s, e, n] = JAPAN_COVERAGE_BBOX;
  return lon >= w && lon <= e && lat >= s && lat <= n;
}
__name(pointInJapanCoverage, "pointInJapanCoverage");
function normalizeGeocodeQuery(raw) {
  const query = raw.trim().replace(/\s+/g, " ");
  if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
    return null;
  }
  return query;
}
__name(normalizeGeocodeQuery, "normalizeGeocodeQuery");
function parseGsiFeatures(body) {
  if (!Array.isArray(body)) {
    return [];
  }
  const results = [];
  for (const row of body) {
    if (row.type !== "Feature") continue;
    const coords = row.geometry?.coordinates;
    const label = row.properties?.title?.trim();
    if (!coords || coords.length < 2 || !label) continue;
    const lon = coords[0];
    const lat = coords[1];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!pointInJapanCoverage(lon, lat)) continue;
    results.push({ label, lat, lon });
    if (results.length >= MAX_RESULTS) break;
  }
  return results;
}
__name(parseGsiFeatures, "parseGsiFeatures");
async function searchJapaneseAddress(query) {
  const url = `${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "rainmap-worker/0.1"
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(`gsi_geocode_http_${res.status}`);
  }
  const body = await res.json();
  return {
    query,
    results: parseGsiFeatures(body),
    provider_attribution: GSI_GEOCODE_ATTRIBUTION
  };
}
__name(searchJapaneseAddress, "searchJapaneseAddress");

// src/provider.ts
var JMA_TARGET_TIMES_N1 = "https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json";
var JMA_TARGET_TIMES_N2 = "https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N2.json";
var FETCH_TIMEOUT_MS2 = 1e4;
var MAX_TARGET_TIMES_BYTES = 512e3;
async function fetchTargetTimesJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "rainmap-worker/0.1" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS2)
  });
  if (!res.ok) {
    throw new Error(`jma_target_times_http_${res.status}`);
  }
  const text = await res.text();
  if (new TextEncoder().encode(text).byteLength > MAX_TARGET_TIMES_BYTES) {
    throw new Error("jma_target_times_too_large");
  }
  return text;
}
__name(fetchTargetTimesJson, "fetchTargetTimesJson");
async function fetchJmaTargetTimesN1Body() {
  return fetchTargetTimesJson(JMA_TARGET_TIMES_N1);
}
__name(fetchJmaTargetTimesN1Body, "fetchJmaTargetTimesN1Body");
async function fetchJmaTargetTimesN2Body() {
  return fetchTargetTimesJson(JMA_TARGET_TIMES_N2);
}
__name(fetchJmaTargetTimesN2Body, "fetchJmaTargetTimesN2Body");
function parseTargetTimesBody(body) {
  return parseTargetTimesJson(body, MAX_TARGET_TIMES_BYTES);
}
__name(parseTargetTimesBody, "parseTargetTimesBody");
function upstreamTileUrl(basetime, validtime, z, x, y) {
  return `https://www.jma.go.jp/bosai/jmatile/data/nowc/${basetime}/none/${validtime}/surf/hrpns/${z}/${x}/${y}.png`;
}
__name(upstreamTileUrl, "upstreamTileUrl");
async function fetchUpstreamTile(basetime, validtime, z, x, y, signal) {
  const url = upstreamTileUrl(basetime, validtime, z, x, y);
  return fetch(url, {
    headers: { "User-Agent": "rainmap-worker/0.1" },
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS2)
  });
}
__name(fetchUpstreamTile, "fetchUpstreamTile");

// src/png.ts
function readUint32(bytes, offset) {
  return (bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3]) >>> 0;
}
__name(readUint32, "readUint32");
async function inflateZlib(data) {
  const ds = new DecompressionStream("deflate");
  const stream = new Blob([data]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}
__name(inflateZlib, "inflateZlib");
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
__name(paethPredictor, "paethPredictor");
function unfilterRows(raw, height, bytesPerRow, bpp) {
  const out = new Uint8Array(height * bytesPerRow);
  let src = 0;
  let prev = new Uint8Array(bytesPerRow);
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const cur = raw.subarray(src, src + bytesPerRow);
    src += bytesPerRow;
    const row = new Uint8Array(bytesPerRow);
    for (let i = 0; i < bytesPerRow; i++) {
      const x = cur[i];
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a & 255;
          break;
        case 2:
          v = x + b & 255;
          break;
        case 3:
          v = x + (a + b >> 1) & 255;
          break;
        case 4:
          v = x + paethPredictor(a, b, c) & 255;
          break;
        default:
          throw new Error(`png_unknown_filter:${filter}`);
      }
      row[i] = v;
    }
    out.set(row, y * bytesPerRow);
    prev = row;
  }
  return out;
}
__name(unfilterRows, "unfilterRows");
function expandIndexed4(packed, width, height, bytesPerRow) {
  const indices = new Uint8Array(width * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * bytesPerRow;
    for (let x = 0; x < width; x++) {
      const byte = packed[rowOff + (x >> 1)];
      indices[o++] = x & 1 ? byte & 15 : byte >> 4;
    }
  }
  return indices;
}
__name(expandIndexed4, "expandIndexed4");
function paletteToRgba(indices, plte, trns) {
  const rgba = new Uint8Array(indices.length * 4);
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    const p = idx * 3;
    const o = i * 4;
    rgba[o] = plte[p] ?? 0;
    rgba[o + 1] = plte[p + 1] ?? 0;
    rgba[o + 2] = plte[p + 2] ?? 0;
    rgba[o + 3] = idx < trns.length ? trns[idx] : 255;
  }
  return rgba;
}
__name(paletteToRgba, "paletteToRgba");
async function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error("png_invalid_signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let plte = null;
  let trns = new Uint8Array(0);
  const idatParts = [];
  while (offset + 8 <= bytes.length) {
    const len = readUint32(bytes, offset);
    offset += 4;
    const type = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
    offset += 4;
    if (offset + len + 4 > bytes.length) throw new Error("png_truncated_chunk");
    const data = bytes.subarray(offset, offset + len);
    offset += len + 4;
    if (type === "IHDR") {
      width = readUint32(data, 0);
      height = readUint32(data, 4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "PLTE") {
      plte = data.slice();
    } else if (type === "tRNS") {
      trns = data.slice();
    } else if (type === "IDAT") {
      idatParts.push(data.slice());
    } else if (type === "IEND") {
      break;
    }
  }
  if (!width || !height) throw new Error("png_missing_ihdr");
  if (width > 1024 || height > 1024) throw new Error("png_too_large");
  let idatLen = 0;
  for (const p of idatParts) idatLen += p.length;
  const idat = new Uint8Array(idatLen);
  let idatOff = 0;
  for (const p of idatParts) {
    idat.set(p, idatOff);
    idatOff += p.length;
  }
  const inflated = await inflateZlib(idat);
  if (colorType === 3) {
    if (!plte) throw new Error("png_missing_plte");
    if (bitDepth !== 4 && bitDepth !== 8) {
      throw new Error(`png_unsupported_bit_depth:${bitDepth}`);
    }
    const bpp = 1;
    const bytesPerRow = bitDepth === 8 ? width : Math.ceil(width * bitDepth / 8);
    const packed = unfilterRows(inflated, height, bytesPerRow, bpp);
    const indices = bitDepth === 8 ? (() => {
      const out = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) {
        out.set(packed.subarray(y * bytesPerRow, y * bytesPerRow + width), y * width);
      }
      return out;
    })() : expandIndexed4(packed, width, height, bytesPerRow);
    return {
      width,
      height,
      indices,
      rgba: paletteToRgba(indices, plte, trns)
    };
  }
  if (colorType === 6 && bitDepth === 8) {
    const bytesPerPixel = 4;
    const bytesPerRow = width * bytesPerPixel;
    const rgba = unfilterRows(inflated, height, bytesPerRow, bytesPerPixel);
    return { width, height, indices: null, rgba };
  }
  throw new Error(`png_unsupported_color_type:${colorType}`);
}
__name(decodePng, "decodePng");

// src/precip.ts
var HRPNS_INDEX_MMH = [
  0,
  // 0 transparent
  0,
  // 1 transparent
  0.5,
  // 2 #f2f2ff  〜1
  3,
  // 3 #a0d2ff  1〜5
  7.5,
  // 4 #218cff  5〜10
  15,
  // 5 #0041ff 10〜20
  25,
  // 6 #faf500 20〜30
  40,
  // 7 #ff9900 30〜50
  65,
  // 8 #ff2800 50〜80
  90
  // 9 #b40068 80〜
];
var HRPNS_RGB_MMH = [
  { r: 242, g: 242, b: 255, mmh: 0.5 },
  { r: 160, g: 210, b: 255, mmh: 3 },
  { r: 33, g: 140, b: 255, mmh: 7.5 },
  { r: 0, g: 65, b: 255, mmh: 15 },
  { r: 250, g: 245, b: 0, mmh: 25 },
  { r: 255, g: 153, b: 0, mmh: 40 },
  { r: 255, g: 40, b: 0, mmh: 65 },
  { r: 180, g: 0, b: 104, mmh: 90 }
];
var STALE_AFTER_MS2 = 15 * 60 * 1e3;
var TILE_SIZE = 256;
var TILE_FETCH_TIMEOUT_MS = 1e4;
var PRECIP_TILE_BUDGET_MS = 8e3;
var PRECIP_TILE_CONCURRENCY = 4;
var PRECIP_OK_CACHE_CONTROL = "max-age=60, stale-while-revalidate=120";
var UPSTREAM_ERROR_MESSAGES = {
  all_frames_failed: "\u6C17\u8C61\u5E81\u30BF\u30A4\u30EB\u306E\u53D6\u5F97\u306B\u5931\u6557\u3057\u307E\u3057\u305F\uFF08\u5168\u30B3\u30DE\uFF09\u3002\u3057\u3070\u3089\u304F\u3057\u3066\u518D\u8A66\u884C\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
  current_frame_failed: "\u73FE\u5728\u306E\u30B3\u30DE\u306E\u6C17\u8C61\u5E81\u30BF\u30A4\u30EB\u3092\u53D6\u5F97\u3067\u304D\u307E\u305B\u3093\u3067\u3057\u305F\u3002\u3057\u3070\u3089\u304F\u3057\u3066\u518D\u8A66\u884C\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
  no_current_frame: "\u73FE\u5728\u6642\u523B\u306E\u30B3\u30DE\u304C\u898B\u3064\u304B\u3089\u306A\u3044\u305F\u3081\u5224\u5B9A\u3067\u304D\u307E\u305B\u3093\u3002"
};
function intensityLabelJa(mmh) {
  if (mmh <= 0) return "\u306A\u3057";
  if (mmh < 1) return "\u3054\u304F\u5F31\u3044\u96E8";
  if (mmh < 5) return "\u5F31\u3044\u96E8";
  if (mmh < 10) return "\u3084\u3084\u5F37\u3044\u96E8";
  if (mmh < 20) return "\u5F37\u3044\u96E8";
  if (mmh < 30) return "\u6FC0\u3057\u3044\u96E8";
  if (mmh < 50) return "\u975E\u5E38\u306B\u6FC0\u3057\u3044\u96E8";
  return "\u731B\u70C8\u306A\u96E8";
}
__name(intensityLabelJa, "intensityLabelJa");
function latLonToTilePixel(lat, lon, z, tileSize = TILE_SIZE) {
  const n = 2 ** z;
  const xFloat = (lon + 180) / 360 * n;
  const latRad = lat * Math.PI / 180;
  const yFloat = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2 * n;
  const x = Math.floor(xFloat);
  const y = Math.floor(yFloat);
  const px = Math.min(tileSize - 1, Math.max(0, Math.floor((xFloat - x) * tileSize)));
  const py = Math.min(tileSize - 1, Math.max(0, Math.floor((yFloat - y) * tileSize)));
  return { x, y, px, py };
}
__name(latLonToTilePixel, "latLonToTilePixel");
function clampEvenZoom(z, min, max) {
  let v = Math.round(z);
  if (v < min) v = min;
  if (v > max) v = max;
  if (v % 2 !== 0) {
    const down = v - 1;
    const up = v + 1;
    if (down >= min) v = down;
    else if (up <= max) v = up;
    else v = min % 2 === 0 ? min : min + 1;
  }
  return v;
}
__name(clampEvenZoom, "clampEvenZoom");
function rgbToMmh(r, g, b, a) {
  if (a < 16) return 0;
  let best = 0;
  let bestDist = Infinity;
  for (const c of HRPNS_RGB_MMH) {
    const dr = r - c.r;
    const dg = g - c.g;
    const db = b - c.b;
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      bestDist = d;
      best = c.mmh;
    }
  }
  if (bestDist > 40 * 40) return 0;
  return best;
}
__name(rgbToMmh, "rgbToMmh");
function sampleIntensityFromDecoded(decoded, px, py, radiusPx) {
  const { width, height, indices, rgba } = decoded;
  let maxMmh = 0;
  const r = Math.max(0, Math.min(8, Math.floor(radiusPx)));
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const x = Math.min(width - 1, Math.max(0, px + dx));
      const y = Math.min(height - 1, Math.max(0, py + dy));
      const i = y * width + x;
      let mmh = 0;
      if (indices) {
        const idx = indices[i];
        mmh = HRPNS_INDEX_MMH[idx] ?? 0;
      } else {
        const o = i * 4;
        mmh = rgbToMmh(rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]);
      }
      if (mmh > maxMmh) maxMmh = mmh;
    }
  }
  return maxMmh;
}
__name(sampleIntensityFromDecoded, "sampleIntensityFromDecoded");
function pointInCoverage(lat, lon) {
  const [west, south, east, north] = JAPAN_COVERAGE_BBOX;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}
__name(pointInCoverage, "pointInCoverage");
function buildMapUrl(webBase, lat, lon, z) {
  if (!webBase || !webBase.trim()) return null;
  const base = webBase.replace(/\/?$/, "/");
  const u = new URL(base);
  u.searchParams.set("lat", String(lat));
  u.searchParams.set("lon", String(lon));
  u.searchParams.set("z", String(z));
  return u.toString();
}
__name(buildMapUrl, "buildMapUrl");
function precipHttpResult(evaluation) {
  if (!evaluation.ok) {
    return { status: 502, cacheControl: "no-store", body: evaluation.error };
  }
  return {
    status: 200,
    cacheControl: evaluation.alert.complete ? PRECIP_OK_CACHE_CONTROL : "no-store",
    body: evaluation.alert
  };
}
__name(precipHttpResult, "precipHttpResult");
var FrameFailure = class extends Error {
  constructor(kind, httpStatus = null) {
    super(kind);
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
  kind;
  httpStatus;
  static {
    __name(this, "FrameFailure");
  }
};
function isAbortLike(e) {
  const name = e?.name;
  return name === "AbortError" || name === "TimeoutError";
}
__name(isAbortLike, "isAbortLike");
async function evaluateFrame(e, z, tile, radiusPx, fetchTile, tileCache, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return { ok: false, error: "timeout", http_status: null };
  const timeoutMs = Math.min(TILE_FETCH_TIMEOUT_MS, remaining);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new FrameFailure("timeout"));
    }, timeoutMs);
  });
  const work = /* @__PURE__ */ __name(async () => {
    const key = upstreamTileUrl(e.basetime, e.validtime, z, tile.x, tile.y);
    let bytes = null;
    let fromCache = false;
    if (tileCache) {
      try {
        bytes = await tileCache.match(key);
        fromCache = bytes !== null && bytes.byteLength > 0;
      } catch {
        bytes = null;
      }
    }
    if (!fromCache) {
      let res;
      try {
        res = await fetchTile(e.basetime, e.validtime, z, tile.x, tile.y, controller.signal);
      } catch (err) {
        throw new FrameFailure(isAbortLike(err) ? "timeout" : "fetch_error");
      }
      if (!res.ok) throw new FrameFailure("http_error", res.status);
      try {
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw new FrameFailure(isAbortLike(err) ? "timeout" : "fetch_error");
      }
      if (bytes.byteLength === 0) throw new FrameFailure("fetch_error");
    }
    let mmh;
    try {
      const decoded = await decodePng(bytes);
      if (decoded.width !== TILE_SIZE || decoded.height !== TILE_SIZE) {
        throw new Error("unexpected_tile_size");
      }
      mmh = sampleIntensityFromDecoded(decoded, tile.px, tile.py, radiusPx);
    } catch {
      throw new FrameFailure("decode_error");
    }
    return { mmh, bytes, fromCache };
  }, "work");
  let done;
  try {
    done = await Promise.race([work(), timeout]);
  } catch (err) {
    if (err instanceof FrameFailure) {
      return { ok: false, error: err.kind, http_status: err.httpStatus };
    }
    return { ok: false, error: "fetch_error", http_status: null };
  } finally {
    if (timer !== void 0) clearTimeout(timer);
  }
  if (tileCache && !done.fromCache) {
    try {
      await tileCache.put(upstreamTileUrl(e.basetime, e.validtime, z, tile.x, tile.y), done.bytes);
    } catch {
    }
  }
  return { ok: true, intensity_mmh: done.mmh };
}
__name(evaluateFrame, "evaluateFrame");
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}
__name(mapWithConcurrency, "mapWithConcurrency");
function selectFramesForHorizon(entries, nowMs, horizonMinutes) {
  const horizonMs = horizonMinutes * 6e4;
  const filtered = entries.filter((e) => !e.elements || e.elements.includes("hrpns")).map((e) => ({ e, ms: Date.parse(jmaNowcTimeToUtcIso(e.validtime)) })).filter((x) => !Number.isNaN(x.ms)).sort((a, b) => a.ms - b.ms);
  let latestPast = null;
  const future = [];
  for (const row of filtered) {
    if (row.ms <= nowMs) latestPast = row;
    else if (row.ms <= nowMs + horizonMs) future.push(row);
  }
  const out = [];
  if (latestPast) out.push(latestPast.e);
  for (const f of future) out.push(f.e);
  if (out.length === 0 && filtered.length > 0) {
    return filtered.slice(-8).map((x) => x.e);
  }
  if (out.length > 13) {
    const head = out[0];
    const rest = out.slice(1);
    const step = Math.ceil(rest.length / 12);
    const sampled = [head];
    for (let i = 0; i < rest.length; i += step) sampled.push(rest[i]);
    const last = out[out.length - 1];
    if (sampled[sampled.length - 1] !== last) sampled.push(last);
    return sampled;
  }
  return out;
}
__name(selectFramesForHorizon, "selectFramesForHorizon");
async function evaluatePrecipAtPoint(input) {
  const {
    lat,
    lon,
    entries,
    fetchedAtMs,
    nowMs,
    horizonMinutes,
    minIntensityMmh,
    zoomMin,
    zoomMax,
    radiusPx,
    webPublicBase
  } = input;
  const z = clampEvenZoom(input.zoom, zoomMin, zoomMax);
  const tile = latLonToTilePixel(lat, lon, z);
  const fetchTile = input.fetchTile ?? fetchUpstreamTile;
  const deadlineMs = Date.now() + (input.budgetMs ?? PRECIP_TILE_BUDGET_MS);
  const stale = entries.length === 0 || nowMs - fetchedAtMs > STALE_AFTER_MS2;
  const frames = selectFramesForHorizon(entries, nowMs, horizonMinutes);
  const forecast_available = entries.some(
    (e) => (!e.elements || e.elements.includes("hrpns")) && frameRoleFromEntry(e) === "forecast"
  );
  const outcomes = await mapWithConcurrency(
    frames,
    input.concurrency ?? PRECIP_TILE_CONCURRENCY,
    (e) => evaluateFrame(e, z, tile, radiusPx, fetchTile, input.tileCache, deadlineMs)
  );
  const samples = frames.map((e, i) => {
    const base = {
      frame_id: frameIdForEntry(e),
      time: jmaNowcTimeToUtcIso(e.validtime),
      role: frameRoleFromEntry(e)
    };
    const o = outcomes[i];
    if (o.ok) {
      return {
        ...base,
        ok: true,
        error: null,
        http_status: null,
        intensity_mmh: o.intensity_mmh,
        intensity_label: intensityLabelJa(o.intensity_mmh),
        raining: o.intensity_mmh >= minIntensityMmh
      };
    }
    return {
      ...base,
      ok: false,
      error: o.error,
      http_status: o.http_status,
      intensity_mmh: null,
      intensity_label: null,
      raining: null
    };
  });
  const failed_frames = samples.filter((s) => !s.ok).map((s) => ({
    frame_id: s.frame_id,
    time: s.time,
    role: s.role,
    error: s.error,
    http_status: s.http_status
  }));
  const complete = failed_frames.length === 0;
  let currentSample = null;
  for (const s of samples) {
    const ms = Date.parse(s.time);
    if (!Number.isNaN(ms) && ms <= nowMs) {
      if (!currentSample || Date.parse(currentSample.time) <= ms) currentSample = s;
    }
  }
  const upstreamError = /* @__PURE__ */ __name((reason) => ({
    ok: false,
    error: {
      error_code: "upstream_error",
      reason,
      message: UPSTREAM_ERROR_MESSAGES[reason],
      complete: false,
      failed_frames
    }
  }), "upstreamError");
  if (samples.length === 0) return upstreamError("no_current_frame");
  if (samples.every((s) => !s.ok)) return upstreamError("all_frames_failed");
  if (!currentSample) return upstreamError("no_current_frame");
  if (!currentSample.ok) return upstreamError("current_frame_failed");
  const okSamples = samples.filter((s) => s.ok);
  let onset = null;
  let peak = null;
  for (const s of okSamples) {
    const ms = Date.parse(s.time);
    if (!Number.isNaN(ms) && ms > nowMs && s.raining && !onset) onset = s;
    if (!peak || s.intensity_mmh > peak.intensity_mmh) peak = s;
  }
  if (peak && peak.intensity_mmh <= 0) peak = null;
  const currently_raining = currentSample.raining === true;
  const raining_soon = currently_raining || okSamples.some((s) => {
    const ms = Date.parse(s.time);
    return !Number.isNaN(ms) && ms > nowMs && s.raining;
  });
  let eta_minutes = null;
  if (currently_raining) {
    eta_minutes = 0;
  } else if (onset) {
    const ms = Date.parse(onset.time);
    if (!Number.isNaN(ms)) {
      eta_minutes = Math.max(0, Math.round((ms - nowMs) / 6e4));
    }
  }
  const notify_recommended = complete && !currently_raining && onset !== null && (eta_minutes ?? 0) <= horizonMinutes;
  return {
    ok: true,
    alert: {
      contract_version: "1",
      lat,
      lon,
      zoom: z,
      horizon_minutes: horizonMinutes,
      min_intensity_mmh: minIntensityMmh,
      stale,
      forecast_available,
      currently_raining,
      raining_soon,
      notify_recommended,
      eta_minutes,
      onset,
      peak,
      samples,
      complete,
      failed_frames,
      map_url: buildMapUrl(webPublicBase, lat, lon, Math.min(10, Math.max(6, z))),
      tile_xy: { z, x: tile.x, y: tile.y, px: tile.px, py: tile.py },
      provider_attribution: "\u51FA\u5178\uFF1A\u6C17\u8C61\u5E81\uFF08\u9632\u707D\u6C17\u8C61\u60C5\u5831\u30FB\u30CA\u30A6\u30AD\u30E3\u30B9\u30C8\u7B49\uFF09\u3002\u5229\u7528\u6761\u4EF6\u306F\u516C\u5F0F\u30B5\u30A4\u30C8\u3092\u78BA\u8A8D\u3057\u3066\u304F\u3060\u3055\u3044\u3002"
    }
  };
}
__name(evaluatePrecipAtPoint, "evaluatePrecipAtPoint");
function fakePrecipAlert(input) {
  const z = clampEvenZoom(input.zoom, 4, 10);
  const tile = latLonToTilePixel(input.lat, input.lon, z);
  const onset = {
    frame_id: "fake_forecast",
    time: "2020-01-01T01:00:00.000Z",
    role: "forecast",
    ok: true,
    error: null,
    http_status: null,
    intensity_mmh: 3,
    intensity_label: intensityLabelJa(3),
    raining: true
  };
  return {
    contract_version: "1",
    lat: input.lat,
    lon: input.lon,
    zoom: z,
    horizon_minutes: input.horizonMinutes,
    min_intensity_mmh: input.minIntensityMmh,
    stale: true,
    forecast_available: true,
    currently_raining: false,
    raining_soon: true,
    notify_recommended: true,
    eta_minutes: 15,
    onset,
    peak: onset,
    samples: [
      {
        frame_id: "fake_analysis",
        time: "2020-01-01T00:00:00.000Z",
        role: "analysis",
        ok: true,
        error: null,
        http_status: null,
        intensity_mmh: 0,
        intensity_label: "\u306A\u3057",
        raining: false
      },
      onset
    ],
    complete: true,
    failed_frames: [],
    map_url: buildMapUrl(input.webPublicBase, input.lat, input.lon, z),
    tile_xy: { z, x: tile.x, y: tile.y, px: tile.px, py: tile.py },
    provider_attribution: "FAKE PROVIDER\uFF08\u958B\u767A\u30FB\u30C6\u30B9\u30C8\u7528\uFF09"
  };
}
__name(fakePrecipAlert, "fakePrecipAlert");

// src/tile_cache.ts
var TILE_CACHE_CONTROL = "public, max-age=86400";
function workersTileCache(waitUntil) {
  return {
    async match(key) {
      try {
        const hit = await caches.default.match(new Request(key));
        if (!hit || !hit.ok) return null;
        const bytes = new Uint8Array(await hit.arrayBuffer());
        return bytes.byteLength > 0 ? bytes : null;
      } catch {
        return null;
      }
    },
    async put(key, bytes) {
      const p = caches.default.put(
        new Request(key),
        new Response(bytes, {
          status: 200,
          headers: { "Content-Type": "image/png", "Cache-Control": TILE_CACHE_CONTROL }
        })
      ).catch(() => void 0);
      if (waitUntil) waitUntil(p);
      else await p;
    }
  };
}
__name(workersTileCache, "workersTileCache");

// src/index.ts
var KV_SNAPSHOT = "radar:nowc:snapshot_v1";
var KV_LEGACY_BODY = "radar:nowc:target_times_body";
var KV_LEGACY_AT = "radar:nowc:fetched_at_ms";
var TRANSPARENT_PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
  (c) => c.charCodeAt(0)
);
function isFakeEnabled(env) {
  const v = (env.FAKE_PROVIDER || "").toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}
__name(isFakeEnabled, "isFakeEnabled");
function productionFakeViolation(env) {
  return (env.ENVIRONMENT || "").toLowerCase() === "production" && isFakeEnabled(env);
}
__name(productionFakeViolation, "productionFakeViolation");
function isProduction(env) {
  return (env.ENVIRONMENT || "").toLowerCase() === "production";
}
__name(isProduction, "isProduction");
function parseAllowedOrigins(raw) {
  return raw.split(",").map((s) => s.trim()).filter(Boolean).map((o) => o.replace(/\/$/, ""));
}
__name(parseAllowedOrigins, "parseAllowedOrigins");
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS || "");
  const headers = {
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400"
  };
  if (origin && allowed.includes(origin.replace(/\/$/, ""))) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}
__name(corsHeaders, "corsHeaders");
function jsonResponse(request, env, body, init = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(request, env),
    ...init.extraHeaders || {}
  });
  if (init.cacheControl) {
    headers.set("Cache-Control", init.cacheControl);
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}
__name(jsonResponse, "jsonResponse");
function errorJson(request, env, status, error_code, message, opts) {
  return jsonResponse(request, env, { error_code, message }, { status, ...opts });
}
__name(errorJson, "errorJson");
function apiOrigin(request, env) {
  if (env.API_PUBLIC_ORIGIN && env.API_PUBLIC_ORIGIN.trim()) {
    return env.API_PUBLIC_ORIGIN.replace(/\/$/, "");
  }
  const o = new URL(request.url).origin;
  if (isProduction(env) && o.startsWith("http://")) {
    throw new Error(
      "\u672C\u756A\u3067\u306F API_PUBLIC_ORIGIN \u306B HTTPS \u306E\u516C\u958B API \u30AA\u30EA\u30B8\u30F3\u3092\u8A2D\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044\u3002"
    );
  }
  return o;
}
__name(apiOrigin, "apiOrigin");
function zoomBounds(env) {
  const min = Number.parseInt(env.ZOOM_MIN || "4", 10);
  const max = Number.parseInt(env.ZOOM_MAX || "10", 10);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    return { min: 4, max: 10 };
  }
  return { min, max };
}
__name(zoomBounds, "zoomBounds");
async function writeSnapshotV2(env, input) {
  const payload = JSON.stringify({
    v: 2,
    n1Body: input.n1Body,
    n2Body: input.n2Body,
    fetchedAtMs: input.fetchedAtMs,
    n2FetchOk: input.n2FetchOk
  });
  await env.RADAR_KV.put(KV_SNAPSHOT, payload);
}
__name(writeSnapshotV2, "writeSnapshotV2");
async function readSnapshot(env) {
  const snap = await env.RADAR_KV.get(KV_SNAPSHOT);
  if (snap) {
    try {
      const o = JSON.parse(snap);
      if (o.v === 2 && typeof o.n1Body === "string" && typeof o.fetchedAtMs === "number") {
        const n1 = parseTargetTimesBody(o.n1Body);
        let n2 = [];
        const n2FetchOkStored = o.n2FetchOk === true;
        if (n2FetchOkStored && typeof o.n2Body === "string" && o.n2Body.length > 0) {
          try {
            n2 = parseTargetTimesBody(o.n2Body);
          } catch {
          }
        }
        const entries = mergeTargetTimeEntries(n1, n2);
        return {
          entries,
          fetchedAtMs: o.fetchedAtMs,
          n2FetchOk: n2FetchOkStored
        };
      }
      if (o.v === 1 && typeof o.body === "string" && typeof o.fetchedAtMs === "number") {
        const entries = parseTargetTimesBody(o.body);
        return { entries, fetchedAtMs: o.fetchedAtMs, n2FetchOk: false };
      }
    } catch {
      return null;
    }
  }
  const [legacyBody, legacyAt] = await Promise.all([
    env.RADAR_KV.get(KV_LEGACY_BODY),
    env.RADAR_KV.get(KV_LEGACY_AT)
  ]);
  if (!legacyBody || !legacyAt) return null;
  const fetchedAtMs = Number.parseInt(legacyAt, 10);
  if (!Number.isFinite(fetchedAtMs)) return null;
  try {
    const entries = parseTargetTimesBody(legacyBody);
    await writeSnapshotV2(env, {
      n1Body: legacyBody,
      n2Body: "",
      fetchedAtMs,
      n2FetchOk: false
    });
    return { entries, fetchedAtMs, n2FetchOk: false };
  } catch {
    return null;
  }
}
__name(readSnapshot, "readSnapshot");
async function ingestNowc(env, correlationId) {
  const settled = await Promise.allSettled([
    fetchJmaTargetTimesN1Body(),
    fetchJmaTargetTimesN2Body()
  ]);
  const r1 = settled[0];
  const r2 = settled[1];
  if (r1.status !== "fulfilled") {
    throw new Error(r1.status === "rejected" ? String(r1.reason) : "n1_missing");
  }
  const n1Body = r1.value;
  parseTargetTimesBody(n1Body);
  let n2Body = "";
  let n2FetchOk = false;
  if (r2.status === "fulfilled") {
    try {
      parseTargetTimesBody(r2.value);
      n2Body = r2.value;
      n2FetchOk = true;
    } catch (e) {
      console.log(
        JSON.stringify({
          outcome: "n2_parse_error",
          correlation_id: correlationId,
          message: String(e)
        })
      );
    }
  } else {
    console.log(
      JSON.stringify({
        outcome: "n2_fetch_failed",
        correlation_id: correlationId,
        message: r2.status === "rejected" ? String(r2.reason) : ""
      })
    );
  }
  const now = Date.now();
  await writeSnapshotV2(env, { n1Body, n2Body, fetchedAtMs: now, n2FetchOk });
  const n2Entries = n2FetchOk && n2Body.length > 0 ? parseTargetTimesBody(n2Body) : [];
  const merged = mergeTargetTimeEntries(parseTargetTimesBody(n1Body), n2Entries);
  console.log(
    JSON.stringify({
      outcome: "ingest_ok",
      correlation_id: correlationId,
      fetched_at_ms: now,
      n1_ok: true,
      n2_ok: n2FetchOk,
      merged_frame_count: merged.length
    })
  );
}
__name(ingestNowc, "ingestNowc");
function parseFrameParts(frameId) {
  let id = frameId;
  try {
    id = decodeURIComponent(frameId);
  } catch {
  }
  const idx = id.indexOf("_");
  if (idx <= 0 || idx === id.length - 1) return null;
  const basetime = id.slice(0, idx);
  const validtime = id.slice(idx + 1);
  if (!/^\d{14}$/.test(basetime) || !/^\d{14}$/.test(validtime)) return null;
  return { basetime, validtime };
}
__name(parseFrameParts, "parseFrameParts");
var index_default = {
  async scheduled(event, env) {
    if (productionFakeViolation(env)) {
      console.log(
        JSON.stringify({
          outcome: "scheduled_skip",
          reason: "production_fake_forbidden"
        })
      );
      return;
    }
    if (isFakeEnabled(env)) {
      console.log(
        JSON.stringify({
          outcome: "scheduled_skip",
          reason: "fake_enabled"
        })
      );
      return;
    }
    const correlationId = event.cron ?? "cron";
    try {
      await ingestNowc(env, correlationId);
    } catch (e) {
      console.log(
        JSON.stringify({
          outcome: "ingest_error",
          correlation_id: correlationId,
          message: String(e)
        })
      );
    }
  },
  async fetch(request, env, ctx) {
    const correlationId = request.headers.get("x-correlation-id") || crypto.randomUUID();
    if (productionFakeViolation(env)) {
      return errorJson(
        request,
        env,
        503,
        "production_fake_forbidden",
        "\u672C\u756A\u3067\u306F\u30D5\u30A7\u30A4\u30AF\u30D7\u30ED\u30D0\u30A4\u30C0\u3092\u6709\u52B9\u306B\u3067\u304D\u307E\u305B\u3093\u3002"
      );
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    let originForMeta;
    try {
      originForMeta = apiOrigin(request, env);
    } catch (e) {
      return errorJson(request, env, 500, "config_error", String(e));
    }
    if (path === "/healthz" && request.method === "GET") {
      const snap = await readSnapshot(env);
      return jsonResponse(
        request,
        env,
        {
          ok: true,
          environment: env.ENVIRONMENT,
          fake_provider: isFakeEnabled(env),
          last_ingest_ms: snap ? snap.fetchedAtMs : null,
          n2_ok: snap ? snap.n2FetchOk : null,
          jma_nowc_time_parse: JMA_NOWC_TIME_PARSE_MODE
        },
        { cacheControl: "no-store" }
      );
    }
    if (path === "/api/v1/radar/meta" && request.method === "GET") {
      const zb = zoomBounds(env);
      if (isFakeEnabled(env)) {
        return jsonResponse(request, env, fakeMeta(originForMeta), {
          cacheControl: "no-store",
          extraHeaders: { "X-Rainmap-Jma-Nowc-Time": JMA_NOWC_TIME_PARSE_MODE }
        });
      }
      let snap = await readSnapshot(env);
      if (!snap) {
        if (!isProduction(env)) {
          try {
            await ingestNowc(env, correlationId);
            snap = await readSnapshot(env);
          } catch (e) {
            return errorJson(
              request,
              env,
              503,
              "meta_unavailable",
              `\u4E0A\u6D41\u306E\u53D6\u5F97\u306B\u5931\u6557\u3057\u307E\u3057\u305F: ${String(e)}`
            );
          }
        } else {
          return errorJson(
            request,
            env,
            503,
            "warming_up",
            "\u521D\u56DE\u30C7\u30FC\u30BF\u3092 Cron \u3067\u53D6\u5F97\u4E2D\u3067\u3059\u3002\u6570\u5206\u5F8C\u306B\u518D\u8A66\u884C\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
            {
              cacheControl: "no-store",
              extraHeaders: { "Retry-After": "120" }
            }
          );
        }
      }
      if (!snap || snap.entries.length === 0) {
        return errorJson(request, env, 503, "meta_empty", "\u30E1\u30BF\u30C7\u30FC\u30BF\u3092\u69CB\u7BC9\u3067\u304D\u307E\u305B\u3093\u3002");
      }
      const meta = buildRadarMetaV1({
        apiOrigin: originForMeta,
        entries: snap.entries,
        fetchedAtMs: snap.fetchedAtMs,
        zoomMin: zb.min,
        zoomMax: zb.max
      });
      return jsonResponse(request, env, meta, {
        cacheControl: "max-age=30, stale-while-revalidate=120",
        extraHeaders: { "X-Rainmap-Jma-Nowc-Time": JMA_NOWC_TIME_PARSE_MODE }
      });
    }
    if (path === "/api/v1/geocode/search" && request.method === "GET") {
      const query = normalizeGeocodeQuery(url.searchParams.get("q") || "");
      if (!query) {
        return errorJson(request, env, 400, "invalid_query", "\u691C\u7D22\u8A9E\u3092 1\u301C120 \u6587\u5B57\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044\u3002");
      }
      try {
        const payload = await searchJapaneseAddress(query);
        return jsonResponse(request, env, payload, {
          cacheControl: "public, max-age=300, stale-while-revalidate=600"
        });
      } catch (e) {
        return errorJson(
          request,
          env,
          502,
          "geocode_upstream_error",
          "\u4F4F\u6240\u691C\u7D22\u30B5\u30FC\u30D3\u30B9\u3078\u306E\u63A5\u7D9A\u306B\u5931\u6557\u3057\u307E\u3057\u305F\u3002"
        );
      }
    }
    if (path === "/api/v1/alerts/precip" && request.method === "GET") {
      const lat = Number.parseFloat(url.searchParams.get("lat") || "");
      const lon = Number.parseFloat(url.searchParams.get("lon") || "");
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        return errorJson(
          request,
          env,
          400,
          "invalid_lat_lon",
          "lat / lon \u3092\u5341\u9032\u5EA6\uFF08WGS84\uFF09\u3067\u6307\u5B9A\u3057\u3066\u304F\u3060\u3055\u3044\u3002"
        );
      }
      if (!pointInCoverage(lat, lon)) {
        return errorJson(
          request,
          env,
          400,
          "out_of_coverage",
          "\u6307\u5B9A\u5730\u70B9\u306F rainmap \u306E coverage\uFF08\u65E5\u672C\u57DF\uFF09\u5916\u3067\u3059\u3002"
        );
      }
      const horizonMinutes = Math.min(
        60,
        Math.max(5, Number.parseInt(url.searchParams.get("horizon_minutes") || "60", 10) || 60)
      );
      const minIntensityMmh = Math.min(
        80,
        Math.max(0.1, Number.parseFloat(url.searchParams.get("min_mmh") || "1") || 1)
      );
      const zb = zoomBounds(env);
      const zoomRaw = Number.parseInt(url.searchParams.get("z") || "8", 10);
      const zoom = Number.isFinite(zoomRaw) ? zoomRaw : 8;
      const radiusPx = Math.min(
        8,
        Math.max(0, Number.parseInt(url.searchParams.get("radius_px") || "2", 10) || 2)
      );
      const webBase = env.WEB_PUBLIC_BASE || "";
      if (isFakeEnabled(env)) {
        return jsonResponse(
          request,
          env,
          fakePrecipAlert({
            lat,
            lon,
            zoom,
            horizonMinutes,
            minIntensityMmh,
            webPublicBase: webBase
          }),
          { cacheControl: "no-store" }
        );
      }
      let snap = await readSnapshot(env);
      if (!snap) {
        if (!isProduction(env)) {
          try {
            await ingestNowc(env, correlationId);
            snap = await readSnapshot(env);
          } catch (e) {
            return errorJson(
              request,
              env,
              503,
              "meta_unavailable",
              `\u4E0A\u6D41\u306E\u53D6\u5F97\u306B\u5931\u6557\u3057\u307E\u3057\u305F: ${String(e)}`
            );
          }
        } else {
          return errorJson(
            request,
            env,
            503,
            "warming_up",
            "\u521D\u56DE\u30C7\u30FC\u30BF\u3092 Cron \u3067\u53D6\u5F97\u4E2D\u3067\u3059\u3002\u6570\u5206\u5F8C\u306B\u518D\u8A66\u884C\u3057\u3066\u304F\u3060\u3055\u3044\u3002",
            {
              cacheControl: "no-store",
              extraHeaders: { "Retry-After": "120" }
            }
          );
        }
      }
      if (!snap || snap.entries.length === 0) {
        return errorJson(request, env, 503, "meta_empty", "\u30E1\u30BF\u30C7\u30FC\u30BF\u3092\u69CB\u7BC9\u3067\u304D\u307E\u305B\u3093\u3002");
      }
      try {
        const evaluation = await evaluatePrecipAtPoint({
          lat,
          lon,
          entries: snap.entries,
          fetchedAtMs: snap.fetchedAtMs,
          nowMs: Date.now(),
          horizonMinutes,
          minIntensityMmh,
          zoom,
          zoomMin: zb.min,
          zoomMax: zb.max,
          radiusPx,
          webPublicBase: webBase,
          tileCache: workersTileCache(ctx ? (p) => ctx.waitUntil(p) : void 0)
        });
        const result = precipHttpResult(evaluation);
        return jsonResponse(request, env, result.body, {
          status: result.status,
          cacheControl: result.cacheControl
        });
      } catch (e) {
        return errorJson(
          request,
          env,
          502,
          "precip_eval_failed",
          `\u964D\u6C34\u8A55\u4FA1\u306B\u5931\u6557\u3057\u307E\u3057\u305F: ${String(e)}`,
          { cacheControl: "no-store" }
        );
      }
    }
    const tileMatch = /^\/tiles\/nowc\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
    if (tileMatch && request.method === "GET") {
      const [, frameId, zs, xs, ys] = tileMatch;
      const z = Number.parseInt(zs, 10);
      const x = Number.parseInt(xs, 10);
      const y = Number.parseInt(ys, 10);
      const zb = zoomBounds(env);
      if (isFakeEnabled(env)) {
        if (frameId === "fake_frame" || frameId === "fake_analysis" || frameId === "fake_forecast") {
          return new Response(TRANSPARENT_PNG, {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=60",
              ...corsHeaders(request, env)
            }
          });
        }
        return errorJson(request, env, 404, "tile_not_found", "\u4E0D\u660E\u306A\u30D5\u30EC\u30FC\u30E0\u3067\u3059\u3002");
      }
      const parts = parseFrameParts(frameId);
      if (!parts) {
        return errorJson(request, env, 400, "invalid_frame_id", "frame_id \u306E\u5F62\u5F0F\u304C\u4E0D\u6B63\u3067\u3059\u3002");
      }
      if (z < zb.min || z > zb.max) {
        return errorJson(request, env, 404, "zoom_out_of_range", "\u30BA\u30FC\u30E0\u304C\u7BC4\u56F2\u5916\u3067\u3059\u3002", {
          cacheControl: "public, max-age=60"
        });
      }
      if (!tileIntersectsCoverageBbox(z, x, y, JAPAN_COVERAGE_BBOX)) {
        return errorJson(request, env, 404, "out_of_coverage", "coverage \u5916\u306E\u30BF\u30A4\u30EB\u3067\u3059\u3002", {
          cacheControl: "public, max-age=300"
        });
      }
      const upstream = await fetchUpstreamTile(parts.basetime, parts.validtime, z, x, y);
      const headers = new Headers({
        ...corsHeaders(request, env)
      });
      if (upstream.ok) {
        headers.set("Content-Type", upstream.headers.get("Content-Type") || "image/png");
        headers.set("Cache-Control", "public, max-age=86400, immutable");
        return new Response(upstream.body, { status: 200, headers });
      }
      if (upstream.status === 404) {
        return errorJson(request, env, 404, "tile_not_found", "\u30BF\u30A4\u30EB\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3002", {
          cacheControl: "public, max-age=60"
        });
      }
      return errorJson(
        request,
        env,
        502,
        "upstream_error",
        `\u4E0A\u6D41\u304C\u30A8\u30E9\u30FC\u3092\u8FD4\u3057\u307E\u3057\u305F: ${upstream.status}`
      );
    }
    return errorJson(request, env, 404, "not_found", "\u30D1\u30B9\u304C\u898B\u3064\u304B\u308A\u307E\u305B\u3093\u3002");
  }
};
export {
  index_default as default,
  ingestNowc
};
//# sourceMappingURL=index.js.map
