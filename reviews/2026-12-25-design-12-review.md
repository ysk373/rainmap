# 設計レビュー: design/12-slack-rain-thumbnail.md

対象: `design/12-slack-rain-thumbnail.md`（新規）。突き合わせた正本: `design/11-n8n-slack-rain-alerts.md`、`worker/src`（`index.ts`, `precip.ts`, `png.ts`, `provider.ts`, `tile_cache.ts`, `types.ts`）、`worker/test/`。補助として `design/02`・`design/07`・`design/09`、`web/index.html`、`web/src/main.ts`、`worker/tsconfig.test.json`、`README.md` も読んだ。

範囲: リポジトリ内の設計書とコードの突き合わせのみ。`design/12` の「前提（実測・出典）」に書かれた外部事実は、まとめ役が確認済みとして扱った。コードは変更していない。n8n ワークフロー本体（`ysk373/n8n`）はこのツリーに無い。

---

## 重大

### M1. 画像の中心と地点ピンの位置が、同じ節の中で食い違う

`design/12-slack-rain-thumbnail.md:53` は「中心 = `(lat, lon)`。その地点を含む XYZ タイル `z/x/y` を 1 枚使う」と書く。同じ応答仕様の `:56` は、ピンを `latLonToTilePixel` の画素 `(px, py)` に描く。`:111` は「地点ピンを中心に置き」と書く。

`latLonToTilePixel` は、地点を含むタイルの左上を原点にした画素を返す（`worker/src/precip.ts:161-176`）。1 枚のタイルをそのまま 256×256 にするなら、画像の中心はタイル中心であり、地点は一般に `(px, py)` にあって画像中心ではない。地点を画像中心に置くなら、隣接タイルからの切り出しが要り、`:53` の「タイル 1 枚」と `:110` の「タイル 1 枚＋1 パス」とも合わない。

実装者がどちらを正とするかで、取得タイル数・ピン位置・CPU 見積もりが変わる。

### M2. 事前確認 GET が Slack 取得のキャッシュヒットになる、という緩和が既存キャッシュの前提と合わない

`design/12-slack-rain-thumbnail.md:143` と `:146` は、事前確認の GET で完成画像が Cache API に入り、Slack の取得はキャッシュヒットになる、と書く。`:95` も同じ Cache API を完成画像の置き場にする。

既存の `workersTileCache` は `caches.default` を使い、コメントで「データセンターごと（tiered cache なし）」と明記している（`worker/src/tile_cache.ts:5`）。`design/11-n8n-slack-rain-alerts.md:113` も同じ制限を書いている。n8n の事前確認と Slackbot の取得が別データセンターに着くと、完成画像のキャッシュは共有されない。

加えて、Worker へのリクエストは `caches.default` を自動では見ない。既存の precip 経路は、ハンドラが `workersTileCache(...).match` を明示してから上流へ行く（`worker/src/index.ts:531`、`worker/src/precip.ts:341-348`）。`design/12` のキャッシュ節（`:93-97`）は保存キーだけを書き、受信 GET で match してヒット時に合成を飛ばす手順が無い。ヒット時の `Content-Type` / `Cache-Control` / CORS の付け方も無い。

`:143` は、事前確認が 200 でも Slack 取得だけ失敗するとメッセージが拒否される恐れ、を残る危険としている。その緩和として書いたキャッシュヒットが、上記の理由で成立しない。

### M3. 成功応答を `immutable` にする根拠が、合成画像の中身と合わない

`design/12-slack-rain-thumbnail.md:51` は、200 に `Cache-Control: public, max-age=86400, immutable` を付け、理由を「`frame_id` で内容が一意に決まる」とする。

完成画像の内容は `lat` / `lon` / `frame_id` / 実効ズームで決まり（`:97`）、さらに OSM ベースマップを含む（`:54`）。既存で `immutable` を付けているのは、気象庁タイルのプロキシ成功時だけである（`worker/src/index.ts:599`、`design/02-system-architecture.md:130`）。気象庁タイルは `basetime` / `validtime` / `z` / `x` / `y` ごとに変わらない、というのが `workersTileCache` の前提である（`worker/src/tile_cache.ts:3-4`）。OSM タイルに同じ不変性は、設計書のどこにも無い。`:51` の一文は、クエリ全体とベースマップの可変性を落としている。

---

## 中

### C1. KV まわりの状態が、alerts/precip および既存ハンドラと揃っていない

`design/12-slack-rain-thumbnail.md:67` は「KV スナップショットが無い」を 503 `warming_up` だけにする。

既存の `GET /api/v1/alerts/precip` は次を返す。

- 本番でスナップショットが無い: 503 `warming_up` と `Retry-After: 120`（`worker/src/index.ts:498-509`）
- 非本番でスナップショットが無い: その場で ingest を試み、失敗時は 503 `meta_unavailable`（`worker/src/index.ts:484-496`）
- スナップショットはあるが `entries` が空: 503 `meta_empty`（`worker/src/index.ts:513-515`）

`design/11-n8n-slack-rain-alerts.md:51` は「KV 未準備の本番はメタと同様 503 `warming_up`」と書き、`:91` は既存の 400 / 503 として `warming_up`・`meta_unavailable`・`meta_empty` を並べる。`design/02-system-architecture.md:123` も、本番の `warming_up` + `Retry-After: 120` と、非本番のオンデマンド ingest を書く。

`design/12` のステータス表（`:61-69`）には `meta_unavailable`・`meta_empty`・`Retry-After`・非本番 ingest が無い。スナップショットが空のときに `frame_not_found` へ倒すのか `meta_empty` にするのかも無い。`:43` が「`alerts/precip` と同じ」と言っているのは `lat` / `lon` の検証・coverage・エラーコードだけである。

### C2. 入力不正のうち、行き先が表に無いものがある

ステータス表（`design/12-slack-rain-thumbnail.md:61-69`）にあるのは、`lat`/`lon` 不正、coverage 外、`frame_id` 形式不正、スナップショットに無い `frame_id`、スナップショット無し、上流失敗、`FAKE_PROVIDER` である。次の行き先が無い。

- `frame_id` 欠落（`:45` は MUST だが、欠落時の `error_code` が無い）
- `z` が非数・空（alerts/precip は非有限なら既定値へ倒す。`worker/src/index.ts:459-460`。thumb の既定は `:46` の `10` だが、不正値の扱いは無い）
- GET 以外（既存ルートは `request.method === "GET"` を見る。例: `worker/src/index.ts:428`）
- 合成・`encodePng` の失敗（`:68` は取得失敗・サイズ違い・デコード失敗だけを 502 にする）

`:43` は `lat`/`lon` について既存検証と同じ、と書いている。欠落した `lat`/`lon` は既存どおり `invalid_lat_lon` に読める（`worker/src/index.ts:429-438`）。`frame_id` と `z` には同じ一文が無い。

### C3. `FAKE_PROVIDER` 時の 404 が、本番ガードと偽アラートの `frame_id` を見ていない

`design/12-slack-rain-thumbnail.md:69` は、`FAKE_PROVIDER` 有効時に 404 `not_found` とする。

Worker の `fetch` は、ルートより前に本番かつフェイクなら 503 `production_fake_forbidden` を返す（`worker/src/index.ts:307-315`、`README.md:18`、`design/01-requirements-and-scope.md:40`）。この 503 は thumb 表に無い。

非本番フェイクでは、alerts/precip は偽アラートを 200 で返し、`notify_recommended: true`、`onset.frame_id` は `"fake_forecast"` である（`worker/src/index.ts:467-481`、`worker/src/precip.ts:634-644`）。`"fake_forecast"` は `parseFrameParts` を通らない（`worker/src/index.ts:255-267`）。thumb が形式検証をフェイク判定より先にすると、`:69` の 404 ではなく 400 `invalid_frame_id` になる。判定の順序が書かれていない。

### C4. キャッシュヒット／ミスと、失敗タイルを入れない規則が precip と揃っていない

観点 2 のキャッシュヒット／ミスについて、`design/12-slack-rain-thumbnail.md:93-97` は完成画像と入力タイルを Cache API に保存する、とだけ書く。次が無い。

- ミス時に OSM と雨雲を取り、成功時だけ put する手順
- ヒット時に返すヘッダ
- キャッシュ上のバイト列が壊れて `decodePng` に失敗したときの扱い

precip は、取得とデコードに成功したタイルだけを put し、失敗は入れない（`worker/src/precip.ts:338-398`、`design/11-n8n-slack-rain-alerts.md:113`）。壊れたキャッシュヒットはデコード失敗として扱う（`worker/test/precip.test.mjs:209-214`）。thumb が取得直後のバイト列を無条件に put すると、この既存規則とずれる。

雨雲タイルのキャッシュキーも書かれていない。precip のキーは上流 JMA URL（`upstreamTileUrl`、`worker/src/precip.ts:339`、`worker/src/provider.ts:41-49`）である。thumb が別キーにすると、同じタイルを二重に上流取得する。`:83` は「キーは URL 文字列」とだけ書く。

`workersTileCache.put` の保存ヘッダは `Cache-Control: public, max-age=86400` で、`immutable` は付かない（`worker/src/tile_cache.ts:10`、`:27-31`）。HTTP 応答の `:51` と、Cache API に入れる応答は別物である。設計は両者を区別していない。

alerts/precip は `workersTileCache(ctx ? (p) => ctx.waitUntil(p) : undefined)` で put を待たせない（`worker/src/index.ts:531`、`worker/src/tile_cache.ts:12-36`）。thumb が `waitUntil` を渡すかは書かれていない。

### C5. 事前確認の 5 秒と、Worker 側タイル取得の 10 秒が噛み合わない

`design/12-slack-rain-thumbnail.md:123` は、`サムネイル確認` のタイムアウトを 5 秒とする。`:90` の `fetchBasemapTile` はタイムアウト 10 秒。既存の `fetchUpstreamTile` も、呼び出し側 signal が無ければ 10 秒である（`worker/src/provider.ts:9`、`:51-64`）。

キャッシュミスで上流が 5 秒を超えると、Worker はまだ処理中でも n8n は 200 以外として本文のみ投稿する（`:140` のタイムアウト行）。行き先自体はある。一方 `:146` は、事前確認 GET がキャッシュのウォームを兼ねる、と書く。n8n が 5 秒で切ったあと Worker が完走して put するかは書かれていない。`:105` の「Slack は 10 秒超で拒否」（前提節）と、n8n の 5 秒も別の上限である。

Worker 側に、precip の全体 8 秒予算（`worker/src/precip.ts:117`、`design/11-n8n-slack-rain-alerts.md:114`）に相当する上限は無い。

### C6. 判定ズームの既定と、サムネの `z=10` が別である

`design/11-n8n-slack-rain-alerts.md:48` と実装（`worker/src/index.ts:459-460`）では、alerts/precip の `z` 既定は `8` である。`map_url` のズームは評価ズームを 6〜10 に収めた値である（`worker/src/precip.ts:615`）。

`design/12-slack-rain-thumbnail.md:120` は thumb の `z=10` を固定する。`:46` の API 既定も `10` である。通知の有無を決めた画素サンプルと、Slack に出す雨雲タイルのズームが一致しない。設計書はこの差に触れていない。

### C7. `decodePng` の対応範囲の書き方が、実装より広い

`design/12-slack-rain-thumbnail.md:81` は「color type 3 indexed・type 6 RGBA に対応済み」と書く。実装が読むのは IHDR の width / height / bitDepth / colorType だけで（`worker/src/png.ts:161-165`）、interlace は見ていない。type 3 は bit depth 4 と 8 のみ（`:192-194`）。type 6 は 8-bit のみ（`:217`）。それ以外は例外（`:224`）。ファイル先頭のコメントも「indexed, 4/8-bit + tRNS」と「RGBA 8-bit」に限る（`worker/src/png.ts:1-5`）。

`:162` は地理院タイルについて color type 2 なら `decodePng` の拡張が要る、と正しく書いている。`:81` の「対応済み」は、bit depth と interlace の制限を落としている。前提節（`:103-104`）の OSM / 雨雲の color type 自体は、まとめ役確認済みとしてここでは再判定しない。

### C8. 「既存部品をそのまま使う」対象の一部が、ハンドラから呼べる形になっていない／キー規則が部品と一致しない

`parseFrameParts` は `index.ts` 内の非 export 関数である（`worker/src/index.ts:255-268`）。ルートを `index.ts` に足すなら同一ファイルから呼べる。`thumb.ts` から使うなら export か移設が要る。`:80` と `:171`（ルート追加は `index.ts`）のどちらで検証するかが分かれていない。

`clampEvenZoom` は `(z, min, max)` を取る（`worker/src/precip.ts:180-192`）。`ZOOM_MIN` / `ZOOM_MAX` の読み取りは `index.ts` の非 export `zoomBounds` である（`worker/src/index.ts:111-118`）。`:46` は `ZOOM_MIN`〜`ZOOM_MAX` と書くが、その読み取り部品には触れていない。

`workersTileCache` の `TileCache` 型は `match`/`put` が `Uint8Array` である（`worker/src/precip.ts:135-138`）。完成 PNG の保存には使える。ただし put は常に `Content-Type: image/png` を付ける（`worker/src/tile_cache.ts:30`）。用途としては足りる。問題は C4 のキーと、成功時のみ put、である。

新規の `encodePng`・`fetchBasemapTile`・`renderThumbPng`（`:87-91`）は、既存にエンコーダも OSM 取得も合成も無い（`.p50-survey.md` 相当の事実として、`worker/src/png.ts` はデコーダのみ、`worker/src/index.ts:593-601` は上流 PNG の中継のみ）。ここは既存部品の取り違えではない。

### C9. 計画テストが、契約の状態遷移をほぼ見ていない

`design/12-slack-rain-thumbnail.md:181-184` の自動テストは、`encodePng`→`decodePng` の往復、`renderThumbPng` の合成、入力サイズ不正、だけである。`:185` は既存の `npm test` / `typecheck` が通ること。

既存テストは `evaluatePrecipAtPoint` の fail-closed に限られ（`worker/test/precip.test.mjs:125-223`）、`index.ts` の HTTP ハンドラは見ていない（`worker/tsconfig.test.json:9` の include は `src/precip.ts` のみ）。その既存範囲のままでは、thumb の次の経路は自動では確かめられない。

- 400 `invalid_lat_lon` / `out_of_coverage` / `invalid_frame_id`
- 404 `frame_not_found` / フェイク時 404
- 503 `warming_up`（および C1 の `meta_empty` / `meta_unavailable`）
- 502（OSM 失敗、雨雲失敗、サイズ違い、デコード失敗）
- キャッシュヒットで上流に行かないこと、失敗タイルを入れないこと
- 200 の `Content-Type` と `Cache-Control`
- `z` の偶数丸めと欠落時の既定
- ピンがタイル端（`px`/`py` が 0 付近または 255 付近）にあるとき円が画像外へ出ること

`:186-187` の手動確認は、実タイル 1 組の目視と、デプロイ後の 200 確認である。上の失敗経路は含まれない。

`tsconfig.test.json` の include に `thumb.ts` を足す（`:173`）だけでは、`thumb.ts` が `png.ts` / `precip.ts` を import すれば依存はコンパイルされる。HTTP を試すなら `index.ts` 側が要るが、計画に無い。

### C10. n8n 側の偽経路のうち、Slack 投稿失敗の行き先が無い

`design/12-slack-rain-thumbnail.md:127-144` は、サムネイル確認が 200 かつ `image/png` なら画像付き投稿、それ以外は既存のテキスト投稿、とする。重複 onset は従来どおり送らない（`:144`）。

画像付き `Slack投稿（画像）` 自体が失敗したとき（`:143` の `invalid_blocks` を含む）に、既存テキスト投稿へ倒す接続は `:127-130` に無い。`:143` は「メッセージ拒否の恐れ（残る危険）」と書くだけで、その後に警報が届くかどうかの行が §4 の表に無い。Worker 側の 502・タイムアウトは本文のみ投稿へ落ちる（`:140-142`）ので、警報到達の穴は Slack 投稿段に残る。

`thumbUrl` の組み立て（`:120`）は `watch.api_base` を使う。`design/11-n8n-slack-rain-alerts.md:131` の設定名は `RAINMAP_API_BASE` である。n8n ワークフローはこのリポジトリに無く、ノード内の変数名が一致するかはここでは確認できない。

### C11. 帰属の「既存」文言が、このリポジトリの正本と一致しない。OSM の出し方も Web と違う

`design/12-slack-rain-thumbnail.md:121` と `:152` は、雨雲の帰属を `出典: 気象庁ナウキャスト（rainmap）` とし、「既存」と書く。

このリポジトリで確認できる気象庁帰属は次である。

- API: `出典：気象庁（防災気象情報・ナウキャスト等）。利用条件は公式サイトを確認してください。`（`worker/src/catalog.ts:72-73`、`worker/src/precip.ts:617-618`）
- 設計: UI に「出典：気象庁」等（`design/07-concrete-sources-and-line-bot-integration.md:50`）
- `design/11` の通知文例（`:137-141`）には帰属行が無い

n8n の現行本文はこのツリーに無いので、「既存」が n8n 側の現行文言かどうかは確認できない。少なくとも design/11 と Worker の `provider_attribution` とは別文言である。

地図について、Web はリンク付きの `&copy; OpenStreetMap contributors`（`web/src/main.ts:287-288`）と、画面下部の `https://www.openstreetmap.org/copyright` 参照（`:421`）を出す。`design/12` の Slack 本文は `地図データ: © OpenStreetMap contributors` で、copyright への URL が無い（`:121`、`:153`）。画像内に描かない判断（`:57`）自体はフォントが無いことと整合するが、本文側の OSM 表示が Web より短い。

`:57` は帰属の参照先を「§4」とする。帰属の節は §5（`:150-154`）で、§4 は失敗時の動き（`:134-146`）である。

`design/07-concrete-sources-and-line-bot-integration.md:55` は、自動取得・再配布が利用規約で許される範囲を公開前に確認する、と書く。`design/05-non-functional-and-risks.md:64` は利用条件の記載と属性表示をリスクに挙げる。`design/12` は OSM の帰属を本文に足す一方、合成画像を Slack に載せて再配布することについての気象庁側の利用条件には触れていない。前提節 `:103` の OSM Tile Usage Policy はまとめ役確認済みとして扱い、ここでは「設計書が利用条件の確認を書いていない」ことだけを指摘する。

### C12. 前提節の外で、確認の所在が無い断定がある

「前提（実測・出典）」は `:99-106` に限られる。次はそれ以外の節で、確認済みのように読める。

- `:9` 「拡張（informative + **実装済み契約**）」。thumb ルートは `worker/src/index.ts` に無く、`:169-171` 自身が新規実装予定と書く。`design/11-n8n-slack-rain-alerts.md:9` の同じ言い回しは、既に実装された alerts/precip 向けである。
- `:95` 「Slack は投稿時に同じ画像 URL を短時間に複数回取得する」。前提節 `:105` にあるのは「投稿時に Slackbot が URL を取得する」までで、複数回取得は前提節に無い。
- `:111` 「既定ズーム 10 では 1 タイル ≈ 30km 四方」。前提節にこの距離は無い。
- `:21` Slack unfurl が静的 HTML の OGP を読む、という外部挙動。`web/index.html:1-11` に OGP が無いことと、静的 Pages では URL ごとに画像を変えられないことは、このツリーで確認できる。unfurl の読み方自体は前提節に無い。

`:103` の「利用は 1 アラートあたり 1 枚＋キャッシュで、範囲内」は前提節の中にある。まとめ役確認済みの外部事実としては再判定しない。ただし M1 のとおりタイル 1 枚が設計内で確定していないので、「1 枚」の回数前提は M1 の結論に依存する。

---

## 軽

### L1. 200 応答の CORS が書かれていない

既存のタイル PNG 成功時は `corsHeaders` を付ける（`worker/src/index.ts:593-596`）。`errorJson` も CORS を付ける（`:76-85`）。`design/09-deployment-github-pages-and-cloudflare.md:70-73` は Workers API の CORS を MUST とする。`design/12-slack-rain-thumbnail.md:50-51` の 200 は `Content-Type` と `Cache-Control` だけを書く。Slack / n8n の取得は CORS を使わないが、同じ API オリジンの新しい GET として既存タイル応答と揃っていない。

### L2. 雨雲の重ねが、画素 alpha とレイヤー opacity のどちらか書かれていない

Web は Leaflet の `opacity: 0.75` でレイヤー全体を重ねる（`web/src/main.ts:108`、`:333`）。雨雲 PNG は tRNS 付き indexed で、画素ごとに alpha を持つ（`worker/src/png.ts:108-123`、設計 `:104`）。`design/12-slack-rain-thumbnail.md:55` は「alpha 0.75 で重ねる（Web の `opacity: 0.75` と同じ）」と書く。`:183` のテストは「不透明画素が alpha 0.75 で混ざる」「透過画素はベースのまま」とする。

不透明／完全透過だけなら両者は一致する。tRNS が中間 alpha のパレットを持つ場合、レイヤー opacity 0.75 は画素 alpha に 0.75 を掛ける動きになり、「alpha を 0.75 にする」とは結果が違う。合成式（画素 alpha を残すか、0.75 で置き換えるか）が本文に無い。

### L3. スナップショット照合が、メタの `frames` と同じ hrpns フィルタか書かれていない

`design/12-slack-rain-thumbnail.md:45` は「KV スナップショットのコマに含まれること」と書く。メタの `frames` は `elements` が未指定または `hrpns` を含む行だけである（`worker/src/catalog.ts:24-26`、`design/02-system-architecture.md:125`）。alerts/precip の評価対象も同じフィルタである（`worker/src/precip.ts:422-423`）。thumb がスナップショットの全 entry と照合するか、hrpns 行だけかは書かれていない。`onset.frame_id` は評価済みサンプルから来るので通常は hrpns 行だが、API 契約としては任意の `frame_id` を受け取る。

### L4. スナップショットが stale でも画像を返すかが無い

alerts/precip は stale でも評価を続け、応答の `stale` で示す（`worker/src/precip.ts:481`、`design/11-n8n-slack-rain-alerts.md:66`）。thumb は画像だけを返すので `stale` フィールドは無い。古いスナップショットに残っている `frame_id` を 200 で描くのか、拒否するのかが `:45` と `:61-69` に無い。

### L5. ピン円のクリップと、描画順以外の画素規則が無い

`:56` は半径 8 / 6 / 4 の同心円を `(px, py)` に描く。`px`/`py` は 0〜255 に収まる（`worker/src/precip.ts:174-175`）が、半径 8 の円はタイル端では画像外にはみ出す。クリップの有無、円の内側判定（距離の比較）、alpha 0.55 の黒を既存画素へどう乗せるかが無い。`:183` のテストは「中心にピンの赤が乗る」だけである。

### L6. 変更ファイル一覧に、公開 API 一覧を持つ設計書が無い

`:169-175` の変更予定は `design/12`・`design/00-index.md`・`README.md` である。現行の公開 API 表は `design/06-minimal-stack-apis-and-services.md:80-84` にあり、alerts/precip もそこに載っている。thumb を足したあともその表は古いままになる。`design/00-index.md:39` と `README.md:89` は既に `12` へ誘導する追記がある（作業ツリー上の変更）。

### L7. 完成画像キャッシュの正規化で、「数値」の表記が無い

`:97` は `lat=<数値>&lon=<数値>` と書く。`Number.parseFloat` の結果をどう文字列化するか（入力文字列のままか、`String(number)` か）が無い。ハンドラが毎回クエリを解釈してからキーを作るなら、Slack が叩く URL 文字列とキー文字列が一致する必要は無い。キー生成をリクエスト URL そのものにすると、`z` 省略時と `z=10` 指定時が別エントリになる。`:46` は `z` を MAY かつ既定 `10` とし、`:97` は実効ズームをキーに含めるので、正規化する実装なら省略と `z=10` は同じキーになる。その手順はキャッシュ節に無い。

### L8. §4 の表が、§2 の 4xx / 503 / フェイクを個別に書いていない

`:140-142` は 502・停止・タイムアウト・雨雲失敗・OSM 失敗を本文のみ投稿へ落とす。`:30-32` の分岐は「200 かつ image/png 以外はテキストのみ」なので、400 / 404 / 503 / フェイク 404 も同じ行き先に読める。§4 の表（`:138-144`）にはそれらの行が無く、読み手が §2 と §3 を突き合わせないと辿れない。行き先が無い、とまでは言えない。

### L9. `fetchUpstreamTile` の戻りは HTTP エラーでも Response であり、空本文の扱いが無い

`fetchUpstreamTile` は `fetch` の Response を返す（`worker/src/provider.ts:51-64`）。`res.ok` の判定は呼び出し側である（タイルルートは `worker/src/index.ts:597-613`、precip は `worker/src/precip.ts:357-363`）。precip は空本文を `fetch_error` にする（`:363`）。`design/12-slack-rain-thumbnail.md:68` は「取得失敗」と書くが、非 2xx・空本文・例外のどれを 502 にするかの列挙は precip / design/11 ほど細かくない。

### L10. 上流 404 の雨雲タイルを、タイルルートの 404 と thumb の 502 のどちらに揃えるかが、既存二系統のあいだで説明されていない

`/tiles/nowc/...` は上流 404 を 404 `tile_not_found` にする（`worker/src/index.ts:602-605`）。alerts/precip は上流 404 をコマ失敗 `http_error` とし、現在コマなら 502 にする（`design/11-n8n-slack-rain-alerts.md:78`、`:88`）。thumb の `:68` は取得失敗をまとめて 502 `upstream_error` にする。n8n は 200 以外を本文のみ投稿にする（`:32`、`:140`）ので通知到達は同じだが、thumb がタイルルート側の 404 に倒す実装もあり得る。`:68` に 502 と書いてあるので契約としては 502 に読める。既存タイルルートとの差の説明が無い、という点だけ残る。

---

## 観点との対応（索引）

| 観点 | 該当 |
|------|------|
| 1. 既存の作り・契約との矛盾 | M1, M3, C1, C3, C6, C8, C11, L1, L3, L10 |
| 2. 状態と移り変わりの行き先 | M2, C1, C2, C3, C4, C5, C10, L4, L8 |
| 3. 共通化と既存部品の前提 | M2, C4, C7, C8, L2 |
| 4. 裏付けの無い前提を確認済みのように書いていないか | M3, C12（前提節そのものの外部事実は再判定していない） |
| 5. テストで振る舞いを確かめられるか | C9, L5 |
| 6. 帰属表示・利用条件の抜け | C11 |

## このレビューで見ていないもの

- `design/12` 「前提（実測・出典）」の外部事実の再確認（Workers の制限、OSM / 雨雲タイルの実バイト、Slack の公式制限、記事上の `invalid_blocks`）
- `ysk373/n8n` の現行ワークフロー JSON と README（このツリーに無い）
- ネットワーク上のタイル取得、Slack 実投稿、CPU 時間の実測
