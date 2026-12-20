# 磁力搜索 API 使用方法

P2PSpider 磁力库的 **JSON 接口**（`controllers/apiController.js`），2026-12-20 上线。
过滤语义与 `dsearch` CLI、网页搜索**完全一致**（三者共用 `utils/magnetKinds.js`）。

基地址：`http://192.168.1.254:8080`

> 姊妹文档：[磁力搜索使用方法.md](./磁力搜索使用方法.md)（dsearch CLI + 网页过滤）

## 0. 端点一览

| 端点 | 说明 | 对应 CLI |
|---|---|---|
| `GET /api` | 自描述索引（端点+参数说明） | `dsearch --help` |
| `GET /api/search` | 按名称搜索（JSON） | `dsearch search` / `dsearch -j` |
| `GET /api/latest` | 最新发现 = search 不带 q | `dsearch latest` |
| `GET /api/info/:infohash` | 单个资源完整详情（含全部文件） | `dsearch info` |
| `GET /api/stats` | 库概览 | `dsearch stats` |
| `GET /api/count` | 纯文本总数（旧接口，未动） | — |

所有端点返回 `Content-Type: application/json`；错误也是 JSON：`{"error":"..."}` +
状态码（400 参数错 / 404 未找到 / 500 内部错）。

## 1. GET /api/search

```
/api/search?q=<关键词...>&n=15&sort=date&order=desc&files=0&kind=&zip=&pwd=&minvideo=&minSize=&maxSize=
```

### 参数

| 参数 | 别名 | 默认 | 说明 |
|---|---|---|---|
| `q` | `query` | （空） | 关键词；**空格分隔多个词，须全部匹配（AND）**；LIKE 子串匹配，大小写不敏感；无最短长度限制（网页要 ≥3） |
| `n` | `limit` | 15 | 最多返回条数；`0` = 不限 |
| `sort` | — | `date` | `size`（体积）\| `date`（发现时间）\| `name` |
| `order` | — | `desc` | `asc` \| `desc` |
| `files` | — | 0 | `1` 时每条附 `files` 数组（全部文件，按体积倒序） |
| `kind` | — | — | 主内容类型：`video` `archive` `audio` `image` `doc` `other`；**含别名与中文**（`zip`/`压缩`、`视频`/`电影`、`music`/`音乐`…见 §5） |
| `zip` | — | — | `heavy`（只留压缩为主）\| `none`（排除压缩为主）；也接受 `1/0/yes/no/true/false` |
| `pwd` | — | — | `1` 只留密码类 \| `0` 排除密码类（见 §6） |
| `minvideo` | `minVideo` `min-video` | — | 视频字节下限，如 `500M` `1.5G` `2T` |
| `minSize` | `minsize` `min-size` | — | SQL 级体积下限（totalSize） |
| `maxSize` | `maxsize` `max-size` | — | SQL 级体积上限 |

坏参数一律 400 + 说明文字，例如 `?kind=nonsense` →
`{"error":"kind must be one of: video, archive(zip), audio, image, doc, other (aliases OK, e.g. 视频 / 压缩包 / music)"}`

### 响应

```json
{
  "total": 3162,          // 过滤后总数（精确值）
  "returned": 15,         // 本次实际返回条数
  "results": [ { …资源对象… } ]
}
```

资源对象（与 `dsearch -j` 字段一致，另多 `size` 人类可读）：

```json
{
  "name": "[SubsPlease] Tower of God S2 - 25 (1080p) [412E8FDB].mkv",
  "infohash": "c90b04b6f41d3e9f2069aa82757fad33f4ca03c1",
  "magnet": "magnet:?xt=urn:btih:c90b04b6…",
  "totalSize": 1449000000,     // 字节（totalSize=0 时回退为 files 之和）
  "size": "1.35 GB",           // 人类可读
  "fileCount": 1,
  "kind": "video",             // 主内容（字节最大的桶），无文件时 null
  "zipHeavy": false,           // 压缩字节 > 视频字节
  "pwd": false,               // 卖密码类（名称/文件含 密码|password|pwd）
  "kinds":   { "video": 1449000000, "archive": 0, … },  // 每桶字节
  "kindCounts": { "video": 1, "archive": 0, … },          // 每桶文件数
  "fetchedAt": "2026-12-20T09:42:34.035Z",               // ISO 或 null
  "files": [ { "path": "…", "size": 1449000000 } ]       // 仅 files=1 时
}
```

### 示例（curl + jq）

```bash
B=http://192.168.1.254:8080/api

# 基本搜索
curl -s "$B/search?q=1080p&n=20" | jq '.results[] | {name, size}'

# 多关键词 AND（空格要 URL 编码成 + 或 %20）
curl -s "$B/search?q=summer+pockets" | jq '.total'

# 排除「zip 为主」污染（= CLI 的 --no-zip）
curl -s "$B/search?q=1080p&zip=none&sort=size&n=50" | jq -r '.results[].name'

# 只看大体积视频（中文别名 kind=视频 也行）
curl -s "$B/search?q=1080p&kind=video&minvideo=1G&minSize=2G" | jq '.total'

# 密码类 / 压缩为主
curl -s "$B/search?q=pack&pwd=1" | jq '.results[].name'
curl -s "$B/search?q=pack&zip=heavy" | jq '.total'

# 附文件列表，按体积升序找小种子
curl -s "$B/search?q=.&sort=size&order=asc&files=1&n=10" | jq '.results[0].files'
```

## 2. GET /api/latest

= `/api/search` 不带 q（默认 `sort=date&order=desc`，即最新发现在前），
其余参数（n/sort/order/files/kind/zip/pwd/minvideo/minSize/maxSize）完全相同。

```bash
curl -s "$B/latest?n=10" | jq -r '.results[] | "\(.size)\t\(.name)"'
curl -s "$B/latest?kind=archive&n=20" | jq '.total'   # 最新入库的压缩类
```

## 3. GET /api/info/:infohash

单个资源完整详情；`files` **恒有**（全部文件，按体积倒序），不需要 `files=1`。
infohash 大小写不敏感（先按小写查，未中再按原样查）。

```bash
curl -s "$B/info/c90b04b6f41d3e9f2069aa82757fad33f4ca03c1" | jq
# → 同 §1 资源对象，另含 files
# 40 位 hex 校验失败 → 400 {"error":"infohash must be 40 hexadecimal characters"}
# 库中无此磁头     → 404 {"error":"not found: …"}
```

等价 CLI：`dsearch info c90b04b6…`（或 `dsearch c90b04b6…`）。

## 4. GET /api/stats

库概览（实时全表扫描，无缓存；13 万行级以内 ~0.2s）：

```json
{
  "magnets": 25404,
  "totalSize": 83900000000000,
  "totalSizeHuman": "76.1 TB",
  "zipHeavy": 2208,            // 压缩字节>视频字节的资源数
  "pwd": 164,                  // 密码类资源数
  "oldest": "2026-12-20T06:45:43.181Z",
  "newest":  "2026-12-20T09:42:34.035Z",
  "contentMix": {
    "video":   { "torrents": 17188, "bytes": 0, "human": "…" },
    "archive": { … }, "audio": { … }, "image": { … },
    "doc": { … }, "other": { … }
  },
  "largest": [ { "name", "infohash", "totalSize", "size" } ×5 ],
  "newest":  [ { "name", "infohash", "totalSize", "size", "fetchedAt" } ×5 ]
}
```

## 5. kind 别名（API / CLI / 网页通用）

`normalizeKind` 大小写不敏感，含中文：

- video：`vid` `movie` `film` `movies` `视频` `电影` `影片`
- archive：`zip` `rars` `pack` `packs` `压缩` `压缩包` `打包`
- audio：`music` `songs` `mp3` `音乐` `音频`
- image：`img` `photos` `pics` `图片` `照片`
- doc：`docs` `books` `ebook` `ebooks` `pdf` `文档` `书` `书籍` `电子书`
- other：`misc` `其他`

## 6. zip / pwd 语义速查

- `zip=heavy`：archive 字节 > video 字节（「压缩文件过多」桶）。
- `pwd=1`：名称或任一文件路径命中 `/密码|password|pwd/i`（「卖密码型」）。
- 集合关系：密码∧zip-heavy ⊆ zip-heavy → **`zip=none` 单独即盖住卖密码污染**；
  `pwd=0` 是更大的网（连 TIKB 型网盘指针资源也排除）。

## 7. 与 CLI / 网页的参数对照

| 语义 | API | CLI | 网页 |
|---|---|---|---|
| 关键词 | `q`（多词 AND） | `dsearch search a b` | `?q=`（单关键词） |
| 条数 | `n` / `limit` | `-n` | 固定 15/页，`?p=` 翻页 |
| 排序 | `sort` + `order` | `-s` + `-a` | 无 |
| 文件列表 | `files=1` | `-f`（`-F N` 截断） | 卡片内截断 5 个 |
| 内容类型 | `kind=` | `-k` | `?kind=` |
| 压缩为主 | `zip=heavy/none` | `--zip-heavy` / `--no-zip` | `?zip=heavy/none` |
| 密码类 | `pwd=1/0` | `--pwd` / `--no-pwd` | `?pwd=1/0` |
| 视频下限 | `minvideo=` | `--min-video` | `?minvideo=` |
| 体积范围 | `minSize` / `maxSize` | `--min-size` / `--max-size` | 无 |
| 磁力链接 | 恒有（`magnet` 字段） | `-m` | 卡片按钮 |

## 8. 备注

- **无缓存**：search/latest/info/stats 都是实时查库（与 dsearch 一致）；
  网页 HTML 搜索另有 30 分钟缓存，数字可能比 API 旧。
- `total` 语义：带内容过滤（kind/zip/pwd/minvideo）时为过滤后精确数；
  不带 q 且无内容过滤时走共享计数器（与 `/api/count` 同源，保存时递增）。
- `q` 为 40 位 infohash 时**不做**磁头直查（那是 `/api/info/:hash` 的职责；
  网页 `/search?q=<40hex>` 才有直查快捷方式）。
- LIKE 特殊字符：API 自动转义 `\ % _`（`q=a_b` 精确匹配下划线，CLI 同款）。
- Elasticsearch 未启用时 API 与网页同源 SQLite；`DB_TYPE=mongodb` 时
  多词搜索走 RegExp `$and`，单参数语义不变。
- 实现文件：`controllers/apiController.js`（路由见 `routes/index.js`）。
  改后需 `pm2 restart p2pspider`（生产环境 view/模块缓存）。