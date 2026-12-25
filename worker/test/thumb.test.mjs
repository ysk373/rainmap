// design/12 §8: thumb.ts の純粋関数（エンコード・合成・クエリ解釈・コマ照合）。
// 実行: cd worker && npm test（= tsc -p tsconfig.test.json && node --test test/）
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";

const require = createRequire(import.meta.url);
const { encodePng, renderThumbPng, parseThumbQuery, findFrame, thumbCacheKey } = require(
  "../dist/test-build/thumb.js",
);
const { decodePng } = require("../dist/test-build/png.js");

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function makePng(width, height, pixelAt) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const o = y * (1 + width * 4);
    raw[o] = 0;
    for (let x = 0; x < width; x++) {
      raw.set(pixelAt(x, y), o + 1 + x * 4);
    }
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}
const solid = ([r, g, b, a]) => () => [r, g, b, a];
function rgbaAt(decoded, x, y) {
  const o = (y * decoded.width + x) * 4;
  return [...decoded.rgba.subarray(o, o + 4)];
}

test("encodePng → decodePng の往復で全画素が一致する", async () => {
  const width = 256;
  const height = 256;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 31 + 7) & 0xff;
  const png = await encodePng(rgba, width, height);
  const decoded = await decodePng(png);
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(decoded.rgba, rgba);
});

test("renderThumbPng: ベース残存・雨雲の合成（不透明／半透明／透過）・ピン", async () => {
  const baseColor = [40, 80, 120, 255];
  const basePng = makePng(256, 256, solid(baseColor));
  const radarPng = makePng(256, 256, (x, y) => {
    if (x === 10 && y === 10) return [200, 100, 0, 255]; // 不透明
    if (x === 20 && y === 20) return [0, 200, 100, 128]; // 半透明
    if (x === 30 && y === 30) return [255, 255, 255, 0]; // 完全透過
    return [0, 0, 0, 0];
  });
  const png = await renderThumbPng(basePng, radarPng, 200, 200);
  const out = await decodePng(png);

  // 透過の雨雲画素はベースのまま
  assert.deepEqual(rgbaAt(out, 30, 30), baseColor);
  assert.deepEqual(rgbaAt(out, 50, 50), baseColor);

  // 不透明画素: α = 0.75
  assert.deepEqual(rgbaAt(out, 10, 10), [
    Math.round(40 * 0.25 + 200 * 0.75),
    Math.round(80 * 0.25 + 100 * 0.75),
    Math.round(120 * 0.25 + 0 * 0.75),
    255,
  ]);

  // 半透明画素: α = 0.75 × (128 / 255)
  const alpha = 0.75 * (128 / 255);
  assert.deepEqual(rgbaAt(out, 20, 20), [
    Math.round(40 * (1 - alpha) + 0 * alpha),
    Math.round(80 * (1 - alpha) + 200 * alpha),
    Math.round(120 * (1 - alpha) + 100 * alpha),
    255,
  ]);

  // ピン: 中心は赤、距離 5 は白、距離 7 は黒 alpha 0.55 合成
  assert.deepEqual(rgbaAt(out, 200, 200), [0xd3, 0x2f, 0x2f, 255]);
  assert.deepEqual(rgbaAt(out, 205, 200), [255, 255, 255, 255]);
  assert.deepEqual(rgbaAt(out, 207, 200), [
    Math.round(40 * 0.45),
    Math.round(80 * 0.45),
    Math.round(120 * 0.45),
    255,
  ]);
});

test("renderThumbPng: ピンが端（px=0 / px=255）でも画像外へはみ出さない", async () => {
  const baseColor = [40, 80, 120, 255];
  const basePng = makePng(256, 256, solid(baseColor));
  const transparentPng = makePng(256, 256, solid([0, 0, 0, 0]));

  for (const [px, py, edgeX, farX] of [
    [0, 0, 0, 10],
    [255, 255, 255, 245],
  ]) {
    const out = await decodePng(await renderThumbPng(basePng, transparentPng, px, py));
    assert.equal(out.width, 256);
    assert.equal(out.height, 256);
    assert.deepEqual(rgbaAt(out, edgeX, py), [0xd3, 0x2f, 0x2f, 255]);
    assert.deepEqual(rgbaAt(out, farX, py), baseColor);
  }
});

test("renderThumbPng: 入力サイズが 256×256 でないとき失敗する", async () => {
  const basePng = makePng(256, 256, solid([1, 2, 3, 255]));
  const smallPng = makePng(128, 128, solid([1, 2, 3, 255]));
  const transparentPng = makePng(256, 256, solid([0, 0, 0, 0]));
  await assert.rejects(renderThumbPng(smallPng, transparentPng, 128, 128));
  await assert.rejects(renderThumbPng(basePng, smallPng, 128, 128));
});

test("parseThumbQuery: lat/lon・coverage・frame_id・z の検証と偶数丸め", () => {
  const bounds = { min: 4, max: 10 };
  const frameId = "20261225013000_20261225013000";
  const parse = (q) => parseThumbQuery(new URLSearchParams(q), bounds);

  assert.deepEqual(
    parse({ lat: "35", lon: "135", frame_id: frameId }).ok,
    true,
  );

  // lat / lon 不正（欠落・範囲外）
  for (const q of [
    { lon: "135", frame_id: frameId },
    { lat: "35", frame_id: frameId },
    { lat: "91", lon: "135", frame_id: frameId },
    { lat: "-91", lon: "135", frame_id: frameId },
    { lat: "35", lon: "181", frame_id: frameId },
    { lat: "abc", lon: "135", frame_id: frameId },
  ]) {
    const r = parse(q);
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.error_code, "invalid_lat_lon");
  }

  // coverage 外
  const out = parse({ lat: "0", lon: "0", frame_id: frameId });
  assert.equal(out.ok, false);
  assert.equal(out.status, 400);
  assert.equal(out.error_code, "out_of_coverage");

  // frame_id 欠落・形式不正
  for (const q of [
    { lat: "35", lon: "135" },
    { lat: "35", lon: "135", frame_id: "abc" },
    { lat: "35", lon: "135", frame_id: "20261225013000" },
    { lat: "35", lon: "135", frame_id: "2026122501300_20261225013000" },
    { lat: "35", lon: "135", frame_id: "fake_forecast" },
  ]) {
    const r = parse(q);
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.error_code, "invalid_frame_id");
  }

  // z の既定 8・非数・クランプ・偶数丸め
  const zOf = (z) => {
    const q = { lat: "35", lon: "135", frame_id: frameId };
    if (z !== undefined) q.z = z;
    const r = parse(q);
    assert.equal(r.ok, true);
    return r.zoom;
  };
  assert.equal(zOf(undefined), 8);
  assert.equal(zOf(""), 8);
  assert.equal(zOf("abc"), 8);
  assert.equal(zOf("9"), 8);
  assert.equal(zOf("7"), 6);
  assert.equal(zOf("3"), 4);
  assert.equal(zOf("11"), 10);

  const ok = parse({ lat: "35.450234", lon: "139.634223", frame_id: frameId, z: "8" });
  assert.equal(ok.ok, true);
  assert.equal(ok.lat, 35.450234);
  assert.equal(ok.lon, 139.634223);
  assert.equal(ok.frameId, frameId);
  assert.equal(ok.zoom, 8);
});

test("findFrame: 一致するコマを返し、無いコマは null", () => {
  const frames = [
    { id: "20261225013000_20261225013000", time: "x", zoom_range: { min: 4, max: 10 } },
    { id: "20261225013000_20261225013500", time: "y", zoom_range: { min: 4, max: 10 } },
  ];
  assert.equal(findFrame(frames, frames[1].id), frames[1]);
  assert.equal(findFrame(frames, "20261225013000_20261225014000"), null);
  assert.equal(findFrame([], frames[0].id), null);
});

test("thumbCacheKey: 数値表記と実効ズームで正規化する", () => {
  const frameId = "20261225013000_20261225013000";
  assert.equal(
    thumbCacheKey("https://api.example/", 35.0, 139.5, frameId, 8),
    `https://api.example/api/v1/radar/thumb.png?lat=35&lon=139.5&frame_id=${frameId}&z=8`,
  );
  const bounds = { min: 4, max: 10 };
  const a = parseThumbQuery(new URLSearchParams({ lat: "35", lon: "135", frame_id: frameId }), bounds);
  const b = parseThumbQuery(
    new URLSearchParams({ lat: "35.0", lon: "135", frame_id: frameId, z: "9" }),
    bounds,
  );
  assert.equal(a.ok && b.ok, true);
  assert.equal(
    thumbCacheKey("https://api.example", a.lat, a.lon, a.frameId, a.zoom),
    thumbCacheKey("https://api.example", b.lat, b.lon, b.frameId, b.zoom),
  );
});
