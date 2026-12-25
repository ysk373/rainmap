# 最小構成における API・外部サービス整理

## このドキュメントで分かること

- **rainmap が「どこからデータを取り」「何をブラウザに公開するか」** の整理（上流 API・自前 API・地図 API の違い）
- **最小構成でブラウザから呼ぶ HTTP API** の例（エンドポイントの論理名）
- **GitHub Pages と Cloudflare がそれぞれ何を担当するか**
- なぜ MVP の規範構成に Vercel 等を含めないか（参考説明）

論理設計は **単一バックエンド**（イングエスト〜API）に寄せる（`02-system-architecture.md`）。**物理デプロイ**は **`09-deployment-github-pages-and-cloudflare.md`** に従い、**GitHub Pages（フロント）＋ Cloudflare Workers（API）** とする。

本書は API の区分と、上記方針におけるサービス役割を整理する。

---

## 三種類の API のイメージ（初心者向け）

ブラウザとサーバのまわりには、名前が似ていて紛らわしい **3 種類の「API」** が出てきます。役割を分けると設計が読みやすくなります。

```
        [ 気象データなどの提供者 ]
                 │
                 │  上流 API（サーバが pull）
                 ▼
        ┌─────────────────────┐
        │ Cloudflare Workers   │  ← 自前 API（公開面）
        │ （rainmap バックエンド）│     ブラウザが HTTPS で呼ぶ
        └─────────────────────┘
                 ▲
                 │  メタ・タイル取得など
                 │
        ┌─────────────────────┐
        │  ユーザーのブラウザ   │
        └─────────────────────┘
                 │
                 │  ベース地図のタイルなど
                 ▼
        [ 第三者の地図 API ]
        （OSM 等。地図タイルの提供者）
```

- **上流 API**: rainmap の **裏側（Workers）が向き合う**データ取得先。ユーザーは直接呼ばないことが多い。
- **自前 API（公開面）**: **ブラウザが rainmap 用に呼ぶ** HTTPS API（この設計では Workers）。
- **第三者の地図 API**: **地図の下地**（道路・国名など）を表示するため、多くの場合 **ブラウザが別ホストから直接**タイル等を取得する。利用規約・API キーはプロバイダ次第。

---

## 1. API の区分（用語）

| 区分 | 説明 | 例 |
|------|------|-----|
| **上流 API** | 当システムが **pull** するデータ取得先 | 気象レーダー画像・タイル・格子データの HTTP(S) エンドポイント |
| **自前 API（公開面）** | ブラウザが呼ぶ **HTTPS API**（本プロジェクトでは **Cloudflare Workers のオリジン**） | メタデータ JSON、タイル GET、ヘルス |
| **第三者の地図 API** | ベースマップ表示のためクライアントが取得するタイル等 | OSM 公式タイル、または別プロバイダのベクトル／ラスタタイル（利用規約・キーはプロバイダ依存） |

※ 「上流」の具体 URL は **利用規約・再配布可否を確認したうえで実装時に固定**する。設計では **`RadarProvider` アダプタの背後**として抽象化する。

---

## 2. 上流 API（データソース）の型（実装時にどれか選ぶ）

最小構成では **次のいずれか 1 系統**から開始する想定（複数ソース合成は後回し）。

| 型 | 概要 | 当システム側の仕事 |
|----|------|---------------------|
| **タイル URL 型** | 既に XYZ/WebMercator 等のタイル URL が並んでいる | フェッチして **`TileStore` に載せ替え／キャッシュ**（パススルーに近い） |
| **単時刻画像型** | PNG/WebP 等の広域画像 1 枚＋ジオ参照情報 | **切り抜き／再投影／タイル分割**が必要になりやすい |
| **格子データ API 型** | JSON／バイナリグリッド | **デコード・正規化・レンダ**が必要 |

開発・CI では **フェイク上流**（静的ファイルまたはモックサーバ）でよい（本番での有効化は `01-requirements-and-scope.md` の MUST NOT に従う）。

---

## 3. 自前 API（公開面）— 最小セット

ブラウザから見える **rainmap の HTTP API** は **Cloudflare Workers** で提供する。

| エンドポイント（論理） | 役割 |
|------------------------|------|
| `GET /api/v1/radar/meta` | メタデータ JSON（契約は `02`）。**現行実装**は応答ヘッダ **`X-Rainmap-Jma-Nowc-Time`**（`utc_digits` 等）を付与。**Cache-Control**: 本番メタは **`max-age=30, stale-while-revalidate=120`**（フェイク時は `no-store`） |
| `GET /tiles/nowc/{frame_id}/{z}/{x}/{y}.png` | HRPNs タイルの **オンデマンドプロキシ**。成功時 **`Cache-Control: public, max-age=86400, immutable`**（`worker/src/index.ts`） |
| `GET /api/v1/alerts/precip` | 地点の短期降水評価（タイル画素サンプリング）。`notify_recommended` 等。詳細は `11`。**Cache-Control**: `max-age=60, stale-while-revalidate=120` |
| `GET /api/v1/radar/thumb.png` | 雨通知用のサムネイル画像（地図＋雨雲＋地点ピン、256×256 PNG）。詳細は `12`。**Cache-Control**: `public, max-age=86400` |
| `GET /api/v1/geocode/search` | 日本語住所のジオコード（国土地理院）。n8n で地名→座標にするときにも使える |
| `GET /healthz` | 死活・鮮度の目安。**JSON**: `ok`, `environment`, `fake_provider`, `last_ingest_ms`, `n2_ok`, **`jma_nowc_time_parse`**。**Cache-Control**: `no-store` |

**参照 Web（`web/src/main.ts`）**: メタ `fetch` は `cache: "no-store"`、**約 120s** ポーリング、可視タブ復帰時に再取得。タイムラインは **最大 56 コマ**（`frames` 末尾スライス）。

**オリジン分割（規範）**: フロントは **GitHub Pages**、API は **別オリジンの Workers**。そのため **`tile_url_template` は絶対 URL**、`Access-Control-Allow-Origin` は **`09`** に従いフロントオリジンを許可する。

---

## 4. サービス役割（本プロジェクト）

| サービス | 役割 |
|----------|------|
| **GitHub Pages** | SPA の静的配信のみ |
| **Cloudflare Workers** | メタ・タイル・上流フェッチ・（論理の）ワーカー／スケジューラ相当 |
| **Workers KV / Cron / Cache API** | KV はメタ索引・短期状態、Cron は定期ジョブ、Cache API は高頻度タイルキャッシュ（詳細は `09`） |

**Vercel・Railway・自前 VPS** は MVP の規範構成では使わない（無料枠・運用の都合で **将来の代替**としてよい）。比較・無料枠の話は `08-free-tier-hosting-options.md`。

---

## 5. Vercel を規範に含めない理由（informative）

サーバレスのみで **タイル大量 GET** と **長めの Cron 駆動パイプライン**を載せると、実行時間・コールドスタート・帯域で不利になりやすい。**エッジ＋キャッシュ**が効く Cloudflare Workers と、静的ホストに慣れた GitHub Pages の組み合わせを優先する。

---

## 6. 設計書との対応

- 物理デプロイ（規範）: `09-deployment-github-pages-and-cloudflare.md`
- メタデータ／タイルの契約: `02-system-architecture.md`
- 公開順序・ポーリング: `03-data-pipeline-and-timing.md`
- フェイク・本番ガード: `01-requirements-and-scope.md`
- 無料枠・代替構成の議論: `08-free-tier-hosting-options.md`

---

## 変更履歴

- rev.3: `GET /api/v1/alerts/precip` / geocode を公開面表に追記（`11`）
- rev.1: 最小構成での API・サービス整理を追加（Vercel／Cloudflare は任意と明示）。
- rev.2: **GitHub Pages ＋ Cloudflare Workers** を規範構成として固定し、`09` に委譲。
- rev.3: `coverage` と `{frame_id}` テンプレート、Cache API/KV の役割分担を反映。
- rev.4: 自前 API の **具体パス**、**メタ／タイル／healthz の Cache-Control**、**`X-Rainmap-Jma-Nowc-Time` / `jma_nowc_time_parse`**、参照 Web のポーリング・56 コマを追記。
