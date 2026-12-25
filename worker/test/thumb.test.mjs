// design/12 §8: thumb.ts の純粋関数（エンコード・合成・クエリ解釈・コマ照合・窓タイル）。
// 実行: cd worker && npm test（= tsc -p tsconfig.test.json && node --test test/）
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";

const require = createRequire(import.meta.url);
const {
  encodePng,
  renderThumbPng,
  parseThumbQuery,
  findFrame,
  thumbCacheKey,
  lonLatToWorldPixel,
  thumbTileSet,
} = require("../dist/test-build/thumb.js");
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

test("lonLatToWorldPixel: z=8 の既知地点で tile 227/101 付近の連続世界画素座標", () => {
  const { gx, gy } = lonLatToWorldPixel(35.450234, 139.634223, 8);
  assert.ok(Math.abs(gx - 58187.63455146667) < 1e-6);
  assert.ok(Math.abs(gy - 25858.33229129541) < 1e-6);
  assert.equal(Math.floor(gx / 256), 227);
  assert.equal(Math.floor(gy / 256), 101);
  assert.equal(Math.floor(gx) - 128, 58059);
  assert.equal(Math.floor(gy) - 128, 25730);
});

test("thumbTileSet: 境界をまたぐと 4 枚と貼り付け位置 dx/dy を返す", () => {
  const { gx, gy } = lonLatToWorldPixel(35.450234, 139.634223, 8);
  assert.deepEqual(thumbTileSet(gx, gy), [
    { x: 226, y: 100, dx: -203, dy: -130 },
    { x: 227, y: 100, dx: 53, dy: -130 },
    { x: 226, y: 101, dx: -203, dy: 126 },
    { x: 227, y: 101, dx: 53, dy: 126 },
  ]);
});

test("thumbTileSet: 窓がタイルに収まると 1 枚、片軸だけまたぐと 2 枚", () => {
  assert.deepEqual(thumbTileSet(256 * 10 + 128, 256 * 20 + 128), [
    { x: 10, y: 20, dx: 0, dy: 0 },
  ]);
  assert.deepEqual(thumbTileSet(1000, 256 * 5 + 128), [
    { x: 3, y: 5, dx: -104, dy: 0 },
    { x: 4, y: 5, dx: 152, dy: 0 },
  ]);
});

test("renderThumbPng: 4 枚のタイルが正しい象限に敷かれ、中心にピンが乗る", async () => {
  const placements = thumbTileSet(58187.63455146667, 25858.33229129541);
  assert.equal(placements.length, 4);
  const colors = new Map([
    ["226,100", [10, 20, 30, 255]],
    ["227,100", [40, 50, 60, 255]],
    ["226,101", [70, 80, 90, 255]],
    ["227,101", [100, 110, 120, 255]],
  ]);
  const baseTiles = placements.map((p) =>
    makePng(256, 256, solid(colors.get(`${p.x},${p.y}`))),
  );
  const radarTiles = placements.map(() =>
    makePng(256, 256, solid([0, 0, 0, 0])),
  );
  const out = await decodePng(await renderThumbPng(baseTiles, radarTiles, placements));

  // 窓の左上 (58059, 25730): タイル境界 x=53 / y=126 で象限が切り替わる
  assert.deepEqual(rgbaAt(out, 0, 0), [10, 20, 30, 255]); // x=226, y=100 の内側
  assert.deepEqual(rgbaAt(out, 52, 125), [10, 20, 30, 255]);
  assert.deepEqual(rgbaAt(out, 53, 125), [40, 50, 60, 255]); // x=227, y=100
  assert.deepEqual(rgbaAt(out, 52, 126), [70, 80, 90, 255]); // x=226, y=101
  assert.deepEqual(rgbaAt(out, 53, 126), [100, 110, 120, 255]); // x=227, y=101
  assert.deepEqual(rgbaAt(out, 255, 255), [100, 110, 120, 255]);

  // ピンは常に画像中心
  assert.deepEqual(rgbaAt(out, 128, 128), [0xd3, 0x2f, 0x2f, 255]);
});

test("renderThumbPng: ベース残存・雨雲の合成（不透明／半透明／透過）・中心ピン", async () => {
  const placements = [{ x: 0, y: 0, dx: 0, dy: 0 }];
  const baseColor = [40, 80, 120, 255];
  const basePng = makePng(256, 256, solid(baseColor));
  const radarPng = makePng(256, 256, (x, y) => {
    if (x === 10 && y === 10) return [200, 100, 0, 255]; // 不透明
    if (x === 20 && y === 20) return [0, 200, 100, 128]; // 半透明
    if (x === 30 && y === 30) return [255, 255, 255, 0]; // 完全透過
    return [0, 0, 0, 0];
  });
  const png = await renderThumbPng([basePng], [radarPng], placements);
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

  // ピン: 中心 (128,128)、画素中心 (i+0.5, j+0.5) との距離で判定
  assert.deepEqual(rgbaAt(out, 128, 128), [0xd3, 0x2f, 0x2f, 255]);
  assert.deepEqual(rgbaAt(out, 131, 128), [0xd3, 0x2f, 0x2f, 255]); // d≈3.54 ≤ 4
  assert.deepEqual(rgbaAt(out, 133, 127), [255, 255, 255, 255]); // d≈5.52 ≤ 6
  assert.deepEqual(rgbaAt(out, 135, 128), [
    Math.round(40 * 0.45),
    Math.round(80 * 0.45),
    Math.round(120 * 0.45),
    255,
  ]); // d≈7.52 ≤ 8（黒 alpha 0.55 合成）
  assert.deepEqual(rgbaAt(out, 137, 128), baseColor); // d≈9.51 > 8
});

test("renderThumbPng: 入力が 256×256 でない・枚数が合わないとき失敗する", async () => {
  const placements = [{ x: 0, y: 0, dx: 0, dy: 0 }];
  const basePng = makePng(256, 256, solid([1, 2, 3, 255]));
  const smallPng = makePng(128, 128, solid([1, 2, 3, 255]));
  const transparentPng = makePng(256, 256, solid([0, 0, 0, 0]));
  await assert.rejects(renderThumbPng([smallPng], [transparentPng], placements));
  await assert.rejects(renderThumbPng([basePng], [smallPng], placements));
  await assert.rejects(renderThumbPng([basePng], [], placements));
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
