# Slack 雨通知のサムネイル画像（地図＋雨雲＋地点ピン）

## このドキュメントで分かること

- Slack の「もうすぐ雨」通知に、雨雲レーダーの画像（地図＋雨雲＋地点ピン）を出す**拡張設計**
- Worker の **`GET /api/v1/radar/thumb.png`** の契約と合成の仕方
- **n8n** ワークフローの変更（Block Kit image block）と、画像が出ないときの落とし方

本書は **拡張（informative + 新規契約）** です。Worker 側は本リポジトリ、n8n 側は ysk373/n8n の別 PR で実装します。既存の判定 API（`design/11`）と地図 UI（`design/02`）は変えません。

---

## 1. なぜこの形か

| 役割 | 担当 |
|------|------|
| 画像の合成（地図タイル＋雨雲タイル＋地点ピン → PNG） | **Cloudflare Workers**（rainmap API に追加） |
| 取得確認・Slack 投稿 | **n8n**（`ysk373/n8n` の `workflows/upcoming-rain-slack.json`） |
| 地図で状況確認 | **GitHub Pages** の雨雲 UI（`map_url`、従来どおり） |

- Slack のリンク展開はページの OGP を読む。地図ページ（GitHub Pages）の `index.html` に OGP が無く（確認済み）、静的ホストなので URL ごとにプレビュー画像を変えられない。→ **メッセージに画像を直接載せる**（Block Kit の `image` block）
- 既存の雨雲タイル（`/tiles/nowc/...`、JMA HRPNs）と地点アラート API の仕組み（メタ・KV・タイル取得・キャッシュ）をそのまま使う

```
  n8n: 降水アラートAPI → 応答チェック → 通知すべき？ → 重複抑制と文面
                                                          │  thumbUrl を組み立てる
                                                          ▼
  GET /api/v1/radar/thumb.png?lat=&lon=&frame_id=   （事前確認）
        │ 200 かつ image/png ?
        ├─ yes → Slack 投稿（Block Kit: section 本文 ＋ image）── 失敗時は → Slack 投稿（テキスト）
        └─ no  → Slack 投稿（テキストのみ、従来と同じ）
```

---

## 2. API 契約: `GET /api/v1/radar/thumb.png`

### クエリ

| パラメータ | 必須 | 既定 | 説明 |
|------------|------|------|------|
| `lat` | MUST | — | 緯度（WGS84）。`alerts/precip` と同じ検証・coverage 判定・エラーコード |
| `lon` | MUST | — | 経度（同上） |
| `frame_id` | MUST | — | 表示するコマ（`14桁_14桁`）。メタの `frames`（`elements` 未指定または `hrpns` を含む行）に含まれること。暗黙の既定コマは作らない |
| `z` | MAY | `8` | ズーム。`ZOOM_MIN`〜`ZOOM_MAX` に収め、**偶数に丸める**（`clampEvenZoom` と同じ。既定 8 は判定の `z` 既定・`map_url` と同じ）。非数・空は既定 8 |

### 応答

- **200**: `Content-Type: image/png`、**256×256**、RGBA 8-bit。
  `Cache-Control: public, max-age=86400`、既存の `corsHeaders` を付ける（`immutable` は付けない。ベースマップは OSM のタイルで不変と確認していないため）
- 画像の内容:
  - **画像の中心 = `(lat, lon)`**。ズーム `z` の世界画素座標で地点を `(gx, gy)` とし、左上を `(floor(gx) − 128, floor(gy) − 128)` とする **256×256 の窓**を切り出して描く
  - 窓が重なる XYZ タイル（x: 1〜2 枚、y: 1〜2 枚、**最大 4 枚**）を使う。ベースマップと雨雲は同じタイル集合（雨雲は `frame_id`）
  - **ベースマップ**: OpenStreetMap タイル（Web と同じタイル）を下に敷く
  - **雨雲**: 同じタイルの HRPNs タイル（`frame_id`）を重ねる。合成式は `α = 0.75 × a`（`a` は雨雲画素の alpha、0〜1）、`out = base × (1 − α) + radar × α`（Web のレイヤー `opacity: 0.75` と同じ掛かり方）
  - **地点ピン**: 画像の中心 `(128, 128)` に同心円。画素 `(i, j)` の中心 `(i+0.5, j+0.5)` との距離 `d` で: `d ≤ 8` → 黒 alpha 0.55 を合成、`d ≤ 6` → 白で置換、`d ≤ 4` → 赤 `#d32f2f` で置換。中心固定なので端で欠けない
  - 窓に必要なタイルのどれかが取れない（非 2xx・時間切れ・空本文）・256×256 でない・デコード失敗のときは、部分的な絵を返さず 502 `upstream_error`
  - 文字・地名・帰属表示は**画像に描かない**（フォントを持たない）。帰属は Slack の本文に書く（§5）

### ステータスとエラー（JSON は既存 `errorJson` と同じ形、エラーは `no-store`）

順序: (1) 全ルート共通の本番フェイクガード（`production_fake_forbidden`、既存）→ (2) サムネ用の判定。

| 場合 | HTTP | `error_code` |
|------|------|--------------|
| `lat` / `lon` が不正（欠落・範囲外を含む） | 400 | `invalid_lat_lon` |
| coverage（日本域）外 | 400 | `out_of_coverage` |
| `frame_id` が欠落、または形式が不正 | 400 | `invalid_frame_id` |
| `frame_id` がメタの `frames` に無い | 404 | `frame_not_found` |
| KV スナップショットが無い（本番） | 503 | `warming_up`、`Retry-After: 120`（`alerts/precip` と同じ） |
| KV スナップショットが無い（非本番、オンデマンド取得も失敗） | 503 | `meta_unavailable`（同上） |
| スナップショットはあるがコマが空 | 503 | `meta_empty`（同上） |
| ベースマップ／雨雲タイルの取得失敗（非 2xx・例外・4 秒の時間切れ・空本文）、デコード失敗、サイズ不一致（256×256 でない）、PNG エンコード失敗 | 502 | `upstream_error` |
| `FAKE_PROVIDER` 有効（非本番） | 404 | `not_found`（偽画像は作らない） |

- 上流 404 の雨雲タイルは、`/tiles/nowc/...` の 404 `tile_not_found` ではなく 502 `upstream_error` にする（`alerts/precip` の「コマ失敗」と同じ扱い。n8n は 200 以外をすべて本文のみ投稿に落とすので区別は不要）
- 判定の順序は `lat`/`lon` 検証・coverage 判定（`alerts/precip` と同じ。非本番フェイクでも 400）→ 非本番フェイクなら `frame_id` の形式不正も 404 `not_found` に付け替え（フェイクの `onset.frame_id` は `fake_forecast` で形式に合わないため）→ `frame_id` 検証・KV 状態
- GET 以外は既存ルートと同じく 404 `not_found` に落ちる（ルート条件に GET を含める）
- スナップショットが `stale` でも、`frames` にある `frame_id` なら 200 で返す（コマは `frame_id` で不変。`alerts/precip` が stale でも評価を続けるのと同じ）

### 使うもの（共通化）

既存の部品をそのまま使う。同等の処理を新しく作らない。

| 処理 | 使う既存部品 |
|------|--------------|
| `lat`/`lon` 検証・coverage | `pointInCoverage`、`alerts/precip` と同じ検証コード（`index.ts`） |
| タイル座標・画素位置 | thumb は `thumb.ts` の `lonLatToWorldPixel`（`latLonToTilePixel` と同じ式の連続版）だけを使う。`latLonToTilePixel` は alerts 経路で未変更 |
| ズームの丸め・範囲 | `clampEvenZoom`（`precip.ts`）、`zoomBounds`（`index.ts`、非 export のまま `index.ts` 内で使用） |
| `frame_id` 分割・検証 | `parseFrameParts`（`index.ts` から `thumb.ts` へ移設して export。`/tiles/nowc/...` と thumb で共用） |
| コマの存在確認 | メタと同じ `buildRadarMetaV1(...).frames`（`catalog.ts`）を再利用（hrpns フィルタを別実装しない） |
| PNG デコード | `decodePng`（`png.ts`）。対応は **color type 3（bit depth 4/8）と type 6（8-bit）のみ**、interlace は非対応。OSM は type 3 8-bit、雨雲は type 3 4-bit（実測、interlace 0）で範囲内 |
| 雨雲タイル取得 | `fetchUpstreamTile`（`provider.ts`。上流 JMA・UA `rainmap-worker/0.1`） |
| タイル／画像のキャッシュ | `workersTileCache`（`tile_cache.ts` の Cache API。キーは URL 文字列） |

新しく作るもの:

- `worker/src/thumb.ts`（純粋関数と定数。ルートは `index.ts` に追加）
  - `parseThumbQuery(params, zoomBounds)` → `{ ok, lat, lon, frameId, zoom }` または `{ ok: false, status, error_code, message }`（`lat`/`lon`/`frame_id`/`z` の解釈と検証。テスト対象）
  - `findFrame(frames, frameId)`（テスト対象）
  - `thumbCacheKey(origin, lat, lon, frameId, zoom)` → 正規化 URL 文字列（`String(Number(lat))` 等の数値表記、`z` は実効ズーム）
  - `lonLatToWorldPixel(lat, lon, z)` → `{ gx, gy }`（連続の世界画素座標。テスト対象）
  - `thumbTileSet(gx, gy)` → 窓が重なるタイル（`{ x, y, dx, dy }` 最大 4 枚。`dx`/`dy` は窓内への貼り付け位置。テスト対象）
  - `renderThumbPng(baseTiles, radarTiles, placements): Promise<Uint8Array>` — 必要なタイル（各 256×256）をデコード → 窓へ敷く → 雨雲合成 → 中心ピン → エンコード
  - `encodePng(rgba, width, height): Promise<Uint8Array>` — IHDR（8-bit RGBA）／IDAT（`CompressionStream("deflate")`）／IEND、CRC32 は自前
  - `fetchBasemapTile(z, x, y, signal)` — OSM タイル。URL `https://tile.openstreetmap.org/{z}/{x}/{y}.png`、UA `rainmap-worker/0.1 (+https://github.com/ysk373/rainmap)`
  - `THUMB_BASEMAP_URL`、UA などの定数

### キャッシュ

- 受信時: 正規化キー（上の `thumbCacheKey`）で `workersTileCache(...).match(key)` を**明示的に**引く。ヒットなら保存バイトをそのまま 200（ヘッダは §2 の 200 と同じ）で返し、計算しない
- ミス時:
  1. 窓に必要なタイル（ベースマップ最大 4 枚＋雨雲最大 4 枚）を**並列**に取得。合計 **4 秒**の `AbortSignal.timeout(4000)` を全部に渡す（`fetchUpstreamTile` に signal を渡す）
  2. 雨雲タイルのキャッシュキーは `upstreamTileUrl(...)`（`precip.ts` と同じキー。同じタイルを二重に上流取得しない）。OSM は OSM の URL
  3. 取得・デコード・合成・エンコードに成功したものだけ put（失敗はキャッシュしない。`precip` と同じ規則）。`ctx.waitUntil` で待たせない
  4. 完成 PNG を正規化キーで put（`max-age=86400`）
- 壊れたキャッシュ（デコード失敗）は取得し直さず 502 `upstream_error`（`precip` の fail-closed と同じ）
- キャッシュは `caches.default`（データセンターごと）。n8n の事前確認と Slackbot の取得が別データセンターに当たるとヒットしない（§6 の残る危険）

### 前提（実測・出典。確かめたことだけ）

- Cloudflare アカウントに **Workers Paid の契約はない**（`cf accounts subscriptions get` 実測）→ Workers Free。**CPU 10ms/リクエスト**、メモリ 128MB、サブリクエスト 50/リクエスト（公式 Limits / Pricing）
- 既存 `alerts/precip` は 1 回で 12〜13 枚の雨雲タイルをデコードして Free プランで 200 を返している（実測）→ デコード 1 枚は予算内
- OSM タイル: 256×256、color type 3（8-bit indexed）、約 19KB、`Cache-Control: max-age≈87558`（実測）。OSM Tile Usage Policy は識別可能な UA・キャッシュ・大量アクセス禁止を求める
- 雨雲タイル: 256×256、color type 3（4-bit indexed）＋tRNS、約 3.5KB（実測）
- Slack `image` block: `image_url` は公開 URL、対応形式 `png`/`jpg`/`jpeg`/`gif`、`alt_text` 必須（2,000 文字）、`image_url` 3,000 文字まで（公式）。Slack は投稿時に Slackbot が URL を取得する
- **Slack の画像取得に失敗するとメッセージ全体が `invalid_blocks` で拒否される**——外部の実測記事（2026-10-02）では 404・SVG・10 秒超で拒否。同じ記事で、Slackbot は投稿時に同じ URL を短時間に複数回取得する。**公式ドキュメントでは未確認**。この挙動を前提に §4 の事前確認とフォールバックを入れる
- 距離の計算（式からの計算値、実測ではない）: z=8 の 1 タイル（256px）は緯度 35.45° で約 127km 四方、z=10 で約 32km 四方
- 現行 n8n ワークフローの `監視地点` ノードの出力には `api_base`（env `RAINMAP_API_BASE`）がある（`workflows/upcoming-rain-slack.json` 確認済み）

### 画像サイズ・ズームを 256×256・既定 8 にする理由

- Free の CPU 10ms を考え、画素処理は 256×256 の 1 窓（65,536 画素）に抑える。タイルは最大 4 枚（ベース＋雨雲で最大 8 枚のデコード。既存 `alerts/precip` の 12〜13 枚より少ない）。512×512 の画像にすると画素処理もエンコードも 4 倍になるのでやらない
- 既定ズーム 8 は判定の `z` 既定・地図リンク `map_url` と同じで、通知の判定と画像の範囲が一致する

---

## 3. n8n の変更（`ysk373/n8n`）

対象: `workflows/upcoming-rain-slack.json`

1. **`重複抑制と文面` コードノード**に追加:
   - `thumbUrl` = `${watch.api_base}/api/v1/radar/thumb.png?lat=${lat}&lon=${lon}&frame_id=${alert.onset.frame_id}`（`z` は付けない = 既定 8）
   - `text` の最終行を `出典: 気象庁ナウキャスト（rainmap）/ 地図データ: © OpenStreetMap contributors（https://www.openstreetmap.org/copyright）` に変更
   - `slackBlocksJson`（**JSON 文字列**）= `JSON.stringify({ blocks: [ section(本文 text), image(image_url=thumbUrl, alt_text=`${place} の雨雲（${etaText}・${label}）`, title=plain_text `${place} の雨雲レーダー`) ] })`（`sns-to-slack.json` の既存の渡し方に合わせる）
2. **`サムネイル確認`**（HTTP Request）: `method: GET`、`thumbUrl`、タイムアウト **8 秒**（Worker の上流 4 秒＋合成より長く、Slack の取得拒否の目安 10 秒より短い）、`fullResponse: true`・`neverError: true`・`responseFormat: "file"`（`json = { headers, statusCode, statusMessage }`、`headers` のキーは小文字の `content-type`）。**On Error は「Continue (using error output)」**（接続エラー・タイムアウト時はエラー出力へ）
3. **`サムネイルあり？`**（IF）: 型をそろえた式 `Number($json.statusCode)` が 200 に等しい かつ `String($json.headers?.['content-type'] ?? '')` が `image/png` を含む → true（strict 検証で型エラーにしない）。**On Error を「Continue (using error output)」**にし、エラー出力（`main[2]`）→ `Slack投稿`
4. **`Slack投稿（画像）`**（Slack ノード）: `messageType: block`、`blocksUi: ={{ $('重複抑制と文面').first().json.slackBlocksJson }}`、`text: ={{ $('重複抑制と文面').first().json.text }}`（`サムネイル確認` の後は `$json` が応答ヘッダ・ステータスに置き換わる。エラー出力経由でも pairedItem に依存しないよう `.first()` で参照する）。**On Error を「Continue (using error output)」**にする
5. **`Slack投稿`**（既存のテキスト投稿）: `text` の参照を `={{ $('重複抑制と文面').first().json.text }}` に変える（エラー出力からも同じ本文を出せるようにする）

接続: `未通知のonset？` true → `サムネイル確認`
- 正常出力 → `サムネイルあり？`
  - true → `Slack投稿（画像）`。その**エラー出力** → `Slack投稿`
  - false → `Slack投稿`
- `サムネイル確認` の**エラー出力** → `Slack投稿`

反映: n8n への再インポートは手動（`ysk373/n8n` の README に手順を書く）。

---

## 4. 失敗したときの動き（状態と経路）

| 状況 | 動き |
|------|------|
| `サムネイル確認` が接続エラー・8 秒タイムアウト | エラー出力 → **本文のみ投稿**（警報は届く） |
| Worker が 4xx / 404 / 503 / フェイク 404 | `サムネイル確認` は 200 以外を返す → `サムネイルあり？` false → **本文のみ投稿**（警報は届く） |
| Worker が 502 | 同上 → **本文のみ投稿** |
| 雨雲タイル・OSM タイルの上流失敗 | Worker 502 → 本文のみ投稿 |
| `サムネイル確認` は 200 だが Slack の取得だけ失敗 | `Slack投稿（画像）` がエラー → エラー出力から **`Slack投稿`（本文のみ）** に落ちる |
| `サムネイルあり？`（IF）が式・型検証で失敗 | error 出力（`main[2]`）→ **本文のみ投稿**（警報は届く） |
| 同じ onset の重複 | 従来どおり投稿しない（変更なし） |

事前確認の GET で完成画像が Cache API に入るので、**同じデータセンターに Slack の取得が当たれば**キャッシュヒットになる（保証はしない。§6）。

---

## 5. 帰属・出典

- 雨雲: `出典: 気象庁ナウキャスト（rainmap）`（現行 n8n 本文のまま。気象庁データの利用条件は既存の雨通知・地図と同じ扱い）
- 地図: `地図データ: © OpenStreetMap contributors（https://www.openstreetmap.org/copyright）`（本文に追記。画像内には描かない）
- 画像の `alt_text` に地点・時間・強度を入れ、スクリーンリーダーでも内容が分かるようにする

---

## 6. 未決・危険

- **Slack の画像取得失敗でメッセージが拒否される挙動**は公式ドキュメントで未確認（外部の実測記事のみ）。事前確認と On Error のフォールバックで警報到達は守るが、フォールバックの本文投稿も失敗する場合は残る（既存のテキスト投稿と同じ失敗確率）。
- **Free プラン CPU 10ms に合成＋PNG エンコードが収まるかは未実測**。超える場合は Workers Paid（$5/月）か、合成の軽量化を検討する。デプロイ後に `wrangler tail` と応答時間で確かめる。
- OSM タイルを Cloudflare の egress から取得できるかは未確認（取得できなければ Worker 502 → 本文のみ投稿。切り替え先は地理院タイルだが、color type 2 (RGB) のタイルが混ざるため `decodePng` の拡張が必要）。
- キャッシュはデータセンター単位。n8n の事前確認と Slack の取得が別データセンターだと事前確認のウォームは効かない（Slack 側は 1 回目を計算で返す。時間切れなら投稿されない）。
- 256×256 は Slack 上で拡大表示されると粗く見える可能性。
- n8n ワークフローの反映は手動インポート（ユウスケの画面操作）。

---

## 7. 変更ファイル（予定）

- `worker/src/thumb.ts`（新規）
- `worker/src/index.ts`（ルート追加）
- `worker/test/thumb.test.mjs`（新規）、`worker/tsconfig.test.json`（include に thumb.ts）
- `design/12-slack-rain-thumbnail.md`（本書）、`design/00-index.md`、`design/06-minimal-stack-apis-and-services.md`（公開 API 一覧に追記）、`README.md`
- `reviews/2026-12-25-design-12-review.md`（設計レビュー記録）
- `ysk373/n8n`: `workflows/upcoming-rain-slack.json`、`README.md`

---

## 8. テスト

- `worker/test/thumb.test.mjs`（`node:test`、`thumb.ts` の純粋関数を対象）
  - `encodePng` → `decodePng` の往復で全画素が一致する
  - `lonLatToWorldPixel`: z=8 の既知地点で世界画素座標が式どおり（例: 35.450234, 139.634223 → tile 227/101 付近）
  - `thumbTileSet`: 窓がタイル境界をまたぐとき 2〜4 枚と貼り付け位置 `dx`/`dy` を返す。またがないとき 1 枚
  - `renderThumbPng`: ベース画素が残る／雨雲の不透明画素が `α = 0.75` で混ざる／半透明画素は `0.75 × a` で混ざる／透過の雨雲画素はベースのまま／4 枚のタイルが正しい象限に敷かれる（タイル境界をまたぐ地点）／画像中心 `(128, 128)` にピンの赤が乗る
  - 入力タイルが 256×256 でないとき失敗する
  - `parseThumbQuery`: `invalid_lat_lon`・`out_of_coverage`・`invalid_frame_id`（欠落・形式）・`z` の偶数丸めと既定 8
  - `findFrame`: 無いコマ → not found
- 既存 `npm test` / `npm run typecheck` が通る
- HTTP ハンドラ（`index.ts`）は既存のテスト対象外なので、ルートは薄く保ち、上の純粋関数に判定を寄せる。HTTP の 200・ヘッダ・502 はデプロイ後に `curl` で確認
- 手動: 実タイル 1 組から PNG を作って目視確認（スクラッチ出力。確認後に削除）
- デプロイ後の確認（ユウスケの OK 後）: `curl` で 200・`image/png`、Slackbot UA で 200、n8n の手動実行で Slack 投稿の見た目

---

## 変更履歴

- rev.1: 初版（Slack 雨通知のサムネイル画像。Worker の thumb エンドポイントと n8n の Block Kit 化）
- rev.2: 設計レビュー（`reviews/2026-12-25-design-12-review.md`）反映。ピン位置は「タイル 1 枚の `(px, py)`」に統一（中心ではない）、キャッシュの hit/miss 手順とキー規則、`immutable` 撤回、KV 状態・入力不正・フェイクの判定順、時間上限（Worker 4 秒・n8n 8 秒）、ズームを判定と同じ 8 に統一、合成式とピンの画素規則、帰属文言、n8n の失敗フォールバック、テスト範囲
- rev.4: PR レビュー（Grok Build・grok-4.7）反映。フェイク時の判定順の記述を実装に合わせ、`parseFrameParts` の置き場と `latLonToTilePixel` の扱いを明記、n8n は `blocksUi` を JSON 文字列（`slackBlocksJson`）にし参照を `.first()` に、`サムネイルあり？` は型をそろえた式と error output（`main[2]`）で失敗時も本文へ落とす
- rev.3: 実装中の目視で、地点を含むタイル 1 枚だけだと地点が画像の端に寄り、ピンが欠け、周囲の雨（北側など）が切れることが分かったため、**画像の中心 = 地点**に変更（256×256 の窓を最大 4 枚のタイルから切り出す。ピンは中心固定で欠けない）。n8n の `サムネイル確認` は onError を error output にして失敗経路を明確化（`サムネイルあり？` は正常出力のみ受ける）
