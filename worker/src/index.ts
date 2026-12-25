import { buildRadarMetaV1, fakeMeta } from "./catalog";
import { normalizeGeocodeQuery, searchJapaneseAddress } from "./geocode";
import type { Env } from "./types";
import {
  fetchJmaTargetTimesN1Body,
  fetchJmaTargetTimesN2Body,
  fetchUpstreamTile,
  parseTargetTimesBody,
  upstreamTileUrl,
} from "./provider";
import {
  JAPAN_COVERAGE_BBOX,
  JMA_NOWC_TIME_PARSE_MODE,
  mergeTargetTimeEntries,
  tileIntersectsCoverageBbox,
  type TargetTimeEntry,
} from "./domain";
import {
  evaluatePrecipAtPoint,
  fakePrecipAlert,
  pointInCoverage,
  precipHttpResult,
} from "./precip";
import { workersTileCache } from "./tile_cache";
import {
  basemapTileUrl,
  fetchBasemapTile,
  findFrame,
  parseFrameParts,
  parseThumbQuery,
  renderThumbPng,
  THUMB_CACHE_CONTROL,
  THUMB_UPSTREAM_TIMEOUT_MS,
  thumbCacheKey,
  lonLatToWorldPixel,
  thumbTileSet,
} from "./thumb";

const KV_SNAPSHOT = "radar:nowc:snapshot_v1";
/** 後方互換: 旧 2 キー構成からの移行用 */
const KV_LEGACY_BODY = "radar:nowc:target_times_body";
const KV_LEGACY_AT = "radar:nowc:fetched_at_ms";

const TRANSPARENT_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) =>
  c.charCodeAt(0),
);

function isFakeEnabled(env: Env): boolean {
  const v = (env.FAKE_PROVIDER || "").toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function productionFakeViolation(env: Env): boolean {
  return (env.ENVIRONMENT || "").toLowerCase() === "production" && isFakeEnabled(env);
}

function isProduction(env: Env): boolean {
  return (env.ENVIRONMENT || "").toLowerCase() === "production";
}

function parseAllowedOrigins(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((o) => o.replace(/\/$/, ""));
}

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin");
  const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS || "");
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (origin && allowed.includes(origin.replace(/\/$/, ""))) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return headers;
}

function jsonResponse(
  request: Request,
  env: Env,
  body: unknown,
  init: ResponseInit & { cacheControl?: string; extraHeaders?: Record<string, string> } = {},
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(request, env),
    ...(init.extraHeaders || {}),
  });
  if (init.cacheControl) {
    headers.set("Cache-Control", init.cacheControl);
  }
  return new Response(JSON.stringify(body), { ...init, headers });
}

function errorJson(
  request: Request,
  env: Env,
  status: number,
  error_code: string,
  message: string,
  opts?: { cacheControl?: string; extraHeaders?: Record<string, string> },
): Response {
  return jsonResponse(request, env, { error_code, message }, { status, ...opts });
}

function apiOrigin(request: Request, env: Env): string {
  if (env.API_PUBLIC_ORIGIN && env.API_PUBLIC_ORIGIN.trim()) {
    return env.API_PUBLIC_ORIGIN.replace(/\/$/, "");
  }
  const o = new URL(request.url).origin;
  if (isProduction(env) && o.startsWith("http://")) {
    throw new Error(
      "本番では API_PUBLIC_ORIGIN に HTTPS の公開 API オリジンを設定してください。",
    );
  }
  return o;
}

function zoomBounds(env: Env): { min: number; max: number } {
  const min = Number.parseInt(env.ZOOM_MIN || "4", 10);
  const max = Number.parseInt(env.ZOOM_MAX || "10", 10);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) {
    return { min: 4, max: 10 };
  }
  return { min, max };
}

async function writeSnapshotV2(
  env: Env,
  input: { n1Body: string; n2Body: string; fetchedAtMs: number; n2FetchOk: boolean },
): Promise<void> {
  const payload = JSON.stringify({
    v: 2,
    n1Body: input.n1Body,
    n2Body: input.n2Body,
    fetchedAtMs: input.fetchedAtMs,
    n2FetchOk: input.n2FetchOk,
  });
  await env.RADAR_KV.put(KV_SNAPSHOT, payload);
}

async function readSnapshot(env: Env): Promise<{
  entries: TargetTimeEntry[];
  fetchedAtMs: number;
  n2FetchOk: boolean;
} | null> {
  const snap = await env.RADAR_KV.get(KV_SNAPSHOT);
  if (snap) {
    try {
      const o = JSON.parse(snap) as Record<string, unknown>;

      if (
        o.v === 2 &&
        typeof o.n1Body === "string" &&
        typeof o.fetchedAtMs === "number"
      ) {
        const n1 = parseTargetTimesBody(o.n1Body);
        let n2: TargetTimeEntry[] = [];
        const n2FetchOkStored = o.n2FetchOk === true;
        if (n2FetchOkStored && typeof o.n2Body === "string" && o.n2Body.length > 0) {
          try {
            n2 = parseTargetTimesBody(o.n2Body);
          } catch {
            /* N2 本文が破損している場合は観測系のみ */
          }
        }
        const entries = mergeTargetTimeEntries(n1, n2);
        return {
          entries,
          fetchedAtMs: o.fetchedAtMs,
          n2FetchOk: n2FetchOkStored,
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
    env.RADAR_KV.get(KV_LEGACY_AT),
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
      n2FetchOk: false,
    });
    return { entries, fetchedAtMs, n2FetchOk: false };
  } catch {
    return null;
  }
}

export async function ingestNowc(env: Env, correlationId: string): Promise<void> {
  const settled = await Promise.allSettled([
    fetchJmaTargetTimesN1Body(),
    fetchJmaTargetTimesN2Body(),
  ]);
  const r1 = settled[0]!;
  const r2 = settled[1]!;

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
          message: String(e),
        }),
      );
    }
  } else {
    console.log(
      JSON.stringify({
        outcome: "n2_fetch_failed",
        correlation_id: correlationId,
        message: r2.status === "rejected" ? String(r2.reason) : "",
      }),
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
      merged_frame_count: merged.length,
    }),
  );
}

export default {
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    if (productionFakeViolation(env)) {
      console.log(
        JSON.stringify({
          outcome: "scheduled_skip",
          reason: "production_fake_forbidden",
        }),
      );
      return;
    }
    if (isFakeEnabled(env)) {
      console.log(
        JSON.stringify({
          outcome: "scheduled_skip",
          reason: "fake_enabled",
        }),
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
          message: String(e),
        }),
      );
    }
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const correlationId = request.headers.get("x-correlation-id") || crypto.randomUUID();

    if (productionFakeViolation(env)) {
      return errorJson(
        request,
        env,
        503,
        "production_fake_forbidden",
        "本番ではフェイクプロバイダを有効にできません。",
      );
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    let originForMeta: string;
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
          jma_nowc_time_parse: JMA_NOWC_TIME_PARSE_MODE,
        },
        { cacheControl: "no-store" },
      );
    }

    if (path === "/api/v1/radar/meta" && request.method === "GET") {
      const zb = zoomBounds(env);

      if (isFakeEnabled(env)) {
        return jsonResponse(request, env, fakeMeta(originForMeta), {
          cacheControl: "no-store",
          extraHeaders: { "X-Rainmap-Jma-Nowc-Time": JMA_NOWC_TIME_PARSE_MODE },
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
              `上流の取得に失敗しました: ${String(e)}`,
            );
          }
        } else {
          return errorJson(
            request,
            env,
            503,
            "warming_up",
            "初回データを Cron で取得中です。数分後に再試行してください。",
            {
              cacheControl: "no-store",
              extraHeaders: { "Retry-After": "120" },
            },
          );
        }
      }

      if (!snap || snap.entries.length === 0) {
        return errorJson(request, env, 503, "meta_empty", "メタデータを構築できません。");
      }

      const meta = buildRadarMetaV1({
        apiOrigin: originForMeta,
        entries: snap.entries,
        fetchedAtMs: snap.fetchedAtMs,
        zoomMin: zb.min,
        zoomMax: zb.max,
      });

      return jsonResponse(request, env, meta, {
        cacheControl: "max-age=30, stale-while-revalidate=120",
        extraHeaders: { "X-Rainmap-Jma-Nowc-Time": JMA_NOWC_TIME_PARSE_MODE },
      });
    }

    if (path === "/api/v1/geocode/search" && request.method === "GET") {
      const query = normalizeGeocodeQuery(url.searchParams.get("q") || "");
      if (!query) {
        return errorJson(request, env, 400, "invalid_query", "検索語を 1〜120 文字で指定してください。");
      }

      try {
        const payload = await searchJapaneseAddress(query);
        return jsonResponse(request, env, payload, {
          cacheControl: "public, max-age=300, stale-while-revalidate=600",
        });
      } catch (e) {
        return errorJson(
          request,
          env,
          502,
          "geocode_upstream_error",
          "住所検索サービスへの接続に失敗しました。",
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
          "lat / lon を十進度（WGS84）で指定してください。",
        );
      }
      if (!pointInCoverage(lat, lon)) {
        return errorJson(
          request,
          env,
          400,
          "out_of_coverage",
          "指定地点は rainmap の coverage（日本域）外です。",
        );
      }

      const horizonMinutes = Math.min(
        60,
        Math.max(5, Number.parseInt(url.searchParams.get("horizon_minutes") || "60", 10) || 60),
      );
      const minIntensityMmh = Math.min(
        80,
        Math.max(0.1, Number.parseFloat(url.searchParams.get("min_mmh") || "1") || 1),
      );
      const zb = zoomBounds(env);
      const zoomRaw = Number.parseInt(url.searchParams.get("z") || "8", 10);
      const zoom = Number.isFinite(zoomRaw) ? zoomRaw : 8;
      const radiusPx = Math.min(
        8,
        Math.max(0, Number.parseInt(url.searchParams.get("radius_px") || "2", 10) || 2),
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
            webPublicBase: webBase,
          }),
          { cacheControl: "no-store" },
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
              `上流の取得に失敗しました: ${String(e)}`,
            );
          }
        } else {
          return errorJson(
            request,
            env,
            503,
            "warming_up",
            "初回データを Cron で取得中です。数分後に再試行してください。",
            {
              cacheControl: "no-store",
              extraHeaders: { "Retry-After": "120" },
            },
          );
        }
      }

      if (!snap || snap.entries.length === 0) {
        return errorJson(request, env, 503, "meta_empty", "メタデータを構築できません。");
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
          tileCache: workersTileCache(ctx ? (p) => ctx.waitUntil(p) : undefined),
        });
        // 契約（design/11）: 全コマ成功 200＋キャッシュ可、部分失敗 200＋no-store、
        // 解析コマ失敗・全コマ失敗・現在コマなし 502 upstream_error＋no-store
        const result = precipHttpResult(evaluation);
        return jsonResponse(request, env, result.body, {
          status: result.status,
          cacheControl: result.cacheControl,
        });
      } catch (e) {
        return errorJson(
          request,
          env,
          502,
          "precip_eval_failed",
          `降水評価に失敗しました: ${String(e)}`,
          { cacheControl: "no-store" },
        );
      }
    }

    if (path === "/api/v1/radar/thumb.png" && request.method === "GET") {
      const zb = zoomBounds(env);
      const parsed = parseThumbQuery(url.searchParams, zb);
      if (!parsed.ok) {
        if (parsed.error_code === "invalid_frame_id" && isFakeEnabled(env)) {
          return errorJson(request, env, 404, "not_found", "パスが見つかりません。", {
            cacheControl: "no-store",
          });
        }
        return errorJson(request, env, parsed.status, parsed.error_code, parsed.message, {
          cacheControl: "no-store",
        });
      }
      if (isFakeEnabled(env)) {
        return errorJson(request, env, 404, "not_found", "パスが見つかりません。", {
          cacheControl: "no-store",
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
              `上流の取得に失敗しました: ${String(e)}`,
              { cacheControl: "no-store", extraHeaders: { "Retry-After": "120" } },
            );
          }
        } else {
          return errorJson(
            request,
            env,
            503,
            "warming_up",
            "初回データを Cron で取得中です。数分後に再試行してください。",
            { cacheControl: "no-store", extraHeaders: { "Retry-After": "120" } },
          );
        }
      }
      if (!snap || snap.entries.length === 0) {
        return errorJson(request, env, 503, "meta_empty", "メタデータを構築できません。", {
          cacheControl: "no-store",
          extraHeaders: { "Retry-After": "120" },
        });
      }

      const meta = buildRadarMetaV1({
        apiOrigin: originForMeta,
        entries: snap.entries,
        fetchedAtMs: snap.fetchedAtMs,
        zoomMin: zb.min,
        zoomMax: zb.max,
      });
      if (!findFrame(meta.frames, parsed.frameId)) {
        return errorJson(request, env, 404, "frame_not_found", "指定したコマがメタデータにありません。", {
          cacheControl: "no-store",
        });
      }
      const parts = parseFrameParts(parsed.frameId)!;
      const world = lonLatToWorldPixel(parsed.lat, parsed.lon, parsed.zoom);
      const placements = thumbTileSet(world.gx, world.gy);
      const cacheKey = thumbCacheKey(
        originForMeta,
        parsed.lat,
        parsed.lon,
        parsed.frameId,
        parsed.zoom,
      );
      const cache = workersTileCache();
      const okHeaders = {
        "Content-Type": "image/png",
        "Cache-Control": THUMB_CACHE_CONTROL,
        ...corsHeaders(request, env),
      };

      const cached = await cache.match(cacheKey);
      if (cached) {
        return new Response(cached, { status: 200, headers: okHeaders });
      }

      const signal = AbortSignal.timeout(THUMB_UPSTREAM_TIMEOUT_MS);
      type LoadedTile = { key: string; bytes: Uint8Array; fromCache: boolean };
      const loadTile = async (
        key: string,
        fetchTile: () => Promise<Response>,
      ): Promise<LoadedTile> => {
        let bytes: Uint8Array | null = null;
        try {
          bytes = await cache.match(key);
        } catch {
          bytes = null;
        }
        if (bytes) return { key, bytes, fromCache: true };
        const res = await fetchTile();
        if (!res.ok) throw new Error(`thumb_tile_http_${res.status}`);
        const fetched = new Uint8Array(await res.arrayBuffer());
        if (fetched.byteLength === 0) throw new Error("thumb_tile_empty");
        return { key, bytes: fetched, fromCache: false };
      };

      try {
        const [basemap, radar] = await Promise.all([
          Promise.all(
            placements.map((p) =>
              loadTile(basemapTileUrl(parsed.zoom, p.x, p.y), () =>
                fetchBasemapTile(parsed.zoom, p.x, p.y, signal),
              ),
            ),
          ),
          Promise.all(
            placements.map((p) =>
              loadTile(
                upstreamTileUrl(parts.basetime, parts.validtime, parsed.zoom, p.x, p.y),
                () =>
                  fetchUpstreamTile(
                    parts.basetime,
                    parts.validtime,
                    parsed.zoom,
                    p.x,
                    p.y,
                    signal,
                  ),
              ),
            ),
          ),
        ]);
        const png = await renderThumbPng(
          basemap.map((t) => t.bytes),
          radar.map((t) => t.bytes),
          placements,
        );
        for (const t of [...basemap, ...radar]) {
          if (!t.fromCache) await cache.put(t.key, t.bytes);
        }
        await cache.put(cacheKey, png);
        return new Response(png, { status: 200, headers: okHeaders });
      } catch (e) {
        return errorJson(
          request,
          env,
          502,
          "upstream_error",
          `サムネイルを生成できませんでした: ${String(e)}`,
          { cacheControl: "no-store" },
        );
      }
    }

    const tileMatch = /^\/tiles\/nowc\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path);
    if (tileMatch && request.method === "GET") {
      const [, frameId, zs, xs, ys] = tileMatch;
      const z = Number.parseInt(zs!, 10);
      const x = Number.parseInt(xs!, 10);
      const y = Number.parseInt(ys!, 10);
      const zb = zoomBounds(env);

      if (isFakeEnabled(env)) {
        if (
          frameId === "fake_frame" ||
          frameId === "fake_analysis" ||
          frameId === "fake_forecast"
        ) {
          return new Response(TRANSPARENT_PNG, {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=60",
              ...corsHeaders(request, env),
            },
          });
        }
        return errorJson(request, env, 404, "tile_not_found", "不明なフレームです。");
      }

      const parts = parseFrameParts(frameId!);
      if (!parts) {
        return errorJson(request, env, 400, "invalid_frame_id", "frame_id の形式が不正です。");
      }
      if (z < zb.min || z > zb.max) {
        return errorJson(request, env, 404, "zoom_out_of_range", "ズームが範囲外です。", {
          cacheControl: "public, max-age=60",
        });
      }

      if (!tileIntersectsCoverageBbox(z, x, y, JAPAN_COVERAGE_BBOX)) {
        return errorJson(request, env, 404, "out_of_coverage", "coverage 外のタイルです。", {
          cacheControl: "public, max-age=300",
        });
      }

      const upstream = await fetchUpstreamTile(parts.basetime, parts.validtime, z, x, y);
      const headers = new Headers({
        ...corsHeaders(request, env),
      });
      if (upstream.ok) {
        headers.set("Content-Type", upstream.headers.get("Content-Type") || "image/png");
        headers.set("Cache-Control", "public, max-age=86400, immutable");
        return new Response(upstream.body, { status: 200, headers });
      }
      if (upstream.status === 404) {
        return errorJson(request, env, 404, "tile_not_found", "タイルが見つかりません。", {
          cacheControl: "public, max-age=60",
        });
      }
      return errorJson(
        request,
        env,
        502,
        "upstream_error",
        `上流がエラーを返しました: ${upstream.status}`,
      );
    }

    return errorJson(request, env, 404, "not_found", "パスが見つかりません。");
  },
};
