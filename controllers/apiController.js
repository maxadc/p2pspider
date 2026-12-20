'use strict';

// controllers/apiController.js — JSON API over the same magnet database.
//
// Mirrors the dsearch CLI (both build on utils/magnetKinds), so filters,
// classification and result fields agree:
//   curl 'http://192.168.1.254:8080/api/search?q=1080p&kind=video&n=5'
//   dsearch search 1080p -k video -n 5 -j
//
// Endpoints: GET /api (index), /api/search, /api/latest,
// GET /api/info/:infohash, GET /api/stats.
// (/api/count stays plain-text, owned by magnetController.)

const { getDatabase } = require('../models/db');
const {
  KINDS,
  classifyFiles,
  formatSize,
  matchesContentFilters,
  normalizeKind,
  parseSize,
  pwdHintOf,
} = require('../utils/magnetKinds');

// Shares the Database instance with magnetController (same totalCount cache).
const db = getDatabase();

const DEFAULT_LIMIT = 15;
const SORT_COLUMNS = { size: 'totalSize', date: 'fetchedAt', name: 'name' };

// --- helpers -------------------------------------------------------------------

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// First non-empty value among query-parameter aliases, e.g.
// pick(q, ['minvideo', 'minVideo', 'min-size']) — null when all absent/empty.
function pick(query, names) {
  for (const name of names) {
    const v = query[name];
    if (v != null && String(v) !== '') return String(v);
  }
  return null;
}

// One DB row -> one API result object (field-compatible with `dsearch -j`).
function toResult(row, includeFiles) {
  const res = classifyFiles(row.files);
  const size = row.totalSize || res.total;
  const o = {
    name: row.name,
    infohash: row.infohash,
    magnet: row.magnet,
    totalSize: size,
    size: formatSize(size),
    fileCount: res.fileCount,
    kind: res.dominant,
    zipHeavy: res.zipHeavy,
    pwd: pwdHintOf(row.name, res),
    kinds: res.bytes,
    kindCounts: res.counts,
    fetchedAt: row.fetchedAt ? new Date(row.fetchedAt).toISOString() : null,
  };
  if (includeFiles) {
    o.files = [...res.files].sort((a, b) => (b.size || 0) - (a.size || 0));
  }
  return o;
}

// Parse the shared query parameters into an options object; on bad input
// returns { error: '...' } so callers can answer 400.
function parseOptions(req) {
  const q = req.query;
  const opts = {
    limit: DEFAULT_LIMIT,
    sort: 'date',
    dir: -1,
    files: false,
    kind: null,
    zipHeavy: null,
    pwd: null,
    minVideo: null,
    minSize: null,
    maxSize: null,
  };

  const limitRaw = pick(q, ['n', 'limit']);
  if (limitRaw != null) {
    const n = parseInt(limitRaw, 10);
    if (isNaN(n) || n < 0) return { error: 'n must be a non-negative integer (0 = unlimited)' };
    opts.limit = n;
  }

  const sortRaw = pick(q, ['sort']);
  if (sortRaw != null) {
    const key = sortRaw.trim().toLowerCase();
    if (!SORT_COLUMNS[key]) return { error: 'sort must be one of: size, date, name' };
    opts.sort = key;
  }

  const orderRaw = pick(q, ['order']);
  if (orderRaw != null) {
    const o = orderRaw.trim().toLowerCase();
    if (o === 'asc') opts.dir = 1;
    else if (o === 'desc') opts.dir = -1;
    else return { error: 'order must be asc or desc' };
  }

  const filesRaw = pick(q, ['files']);
  if (filesRaw != null) {
    const f = filesRaw.trim().toLowerCase();
    if (f === '1' || f === 'true' || f === 'yes') opts.files = true;
    else if (f === '0' || f === 'false' || f === 'no') opts.files = false;
    else return { error: 'files must be 1 or 0' };
  }

  const kindRaw = pick(q, ['kind']);
  if (kindRaw != null) {
    const kind = normalizeKind(kindRaw);
    if (!kind) {
      return { error: 'kind must be one of: video, archive(zip), audio, image, doc, other (aliases OK, e.g. 视频 / 压缩包 / music)' };
    }
    opts.kind = kind;
  }

  const zipRaw = pick(q, ['zip']);
  if (zipRaw != null) {
    const z = zipRaw.trim().toLowerCase();
    if (z === 'heavy' || z === '1' || z === 'true' || z === 'yes') opts.zipHeavy = true;
    else if (z === 'none' || z === '0' || z === 'false' || z === 'no') opts.zipHeavy = false;
    else return { error: 'zip must be heavy or none' };
  }

  const pwdRaw = pick(q, ['pwd']);
  if (pwdRaw != null) {
    const p = pwdRaw.trim().toLowerCase();
    if (p === '1' || p === 'true' || p === 'yes') opts.pwd = true;
    else if (p === '0' || p === 'false' || p === 'no') opts.pwd = false;
    else return { error: 'pwd must be 1 or 0' };
  }

  const minVideoRaw = pick(q, ['minvideo', 'minVideo', 'min-video']);
  if (minVideoRaw != null) {
    const v = parseSize(minVideoRaw);
    if (v == null) return { error: 'bad minvideo size, e.g. 500M, 1.5G, 2T' };
    opts.minVideo = v;
  }

  const minSizeRaw = pick(q, ['minSize', 'minsize', 'min-size']);
  if (minSizeRaw != null) {
    const v = parseSize(minSizeRaw);
    if (v == null) return { error: 'bad minSize value, e.g. 500M, 1.5G, 2T' };
    opts.minSize = v;
  }

  const maxSizeRaw = pick(q, ['maxSize', 'maxsize', 'max-size']);
  if (maxSizeRaw != null) {
    const v = parseSize(maxSizeRaw);
    if (v == null) return { error: 'bad maxSize value, e.g. 500M, 1.5G, 2T' };
    opts.maxSize = v;
  }

  return opts;
}

// Build the Database-layer query: multi-word AND on name (LIKE on sqlite,
// case-insensitive RegExp on mongodb) plus optional totalSize range.
function buildDbQuery(words, opts) {
  const query = {};

  if (words.length) {
    if (db.type === 'mongodb') {
      const conds = words.map((w) => ({ name: new RegExp(escapeRegExp(w), 'i') }));
      if (conds.length === 1) Object.assign(query, conds[0]);
      else query.$and = conds;
    } else {
      query.name = words.map((w) => '%' + escapeLike(w) + '%');
    }
  }

  if (opts.minSize != null || opts.maxSize != null) {
    query.totalSize = {};
    if (opts.minSize != null) query.totalSize.$gte = opts.minSize;
    if (opts.maxSize != null) query.totalSize.$lte = opts.maxSize;
  }

  return query;
}

// Shared search/latest implementation.
async function runSearch(req, res) {
  const q = pick(req.query, ['q', 'query']);
  const words = q ? q.trim().split(/\s+/).filter(Boolean) : [];

  const opts = parseOptions(req);
  if (opts.error) return res.status(400).json({ error: opts.error });

  // kind/zip/pwd/minvideo need per-file classification, which SQL can't see
  // into — fetch the LIKE matches, filter in JS, then limit (same as dsearch).
  const hasContentFilters = !!(opts.kind || opts.zipHeavy != null || opts.pwd != null || opts.minVideo != null);

  try {
    const query = buildDbQuery(words, opts);
    const options = { sort: { [SORT_COLUMNS[opts.sort]]: opts.dir } };
    if (!hasContentFilters && opts.limit > 0) options.limit = opts.limit;

    let rows = await db.find(query, options);
    let total;

    if (hasContentFilters) {
      rows = rows.filter((row) =>
        matchesContentFilters(row.name, classifyFiles(row.files), opts)
      );
      total = rows.length;
      if (opts.limit > 0) rows = rows.slice(0, opts.limit);
    } else {
      total = await db.countDocuments(query);
    }

    res.json({
      total,
      returned: rows.length,
      results: rows.map((row) => toResult(row, opts.files)),
    });
  } catch (err) {
    console.error('apiController.runSearch:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'search failed' });
  }
}

// --- endpoints ---------------------------------------------------------------------

// GET /api — self-describing index.
exports.index = (req, res) => {
  res.json({
    name: 'p2pspider JSON API',
    description: '磁力库 JSON 接口；过滤语义与 dsearch CLI / 网页搜索完全一致（共用 utils/magnetKinds）',
    endpoints: {
      'GET /api/search':
        '按名称搜索。参数: q(空格分词, AND), n/limit(默认15, 0=不限), sort(size|date|name, 默认date), order(asc|desc, 默认desc), files(1=附文件列表), kind, zip(heavy|none), pwd(1|0), minvideo, minSize, maxSize',
      'GET /api/latest':
        '最新发现的磁力 = search 不带 q（按 fetchedAt 倒序），其余参数同 /api/search',
      'GET /api/info/:infohash':
        '单个磁头完整详情（含全部文件，按体积倒序）；未找到返回 404',
      'GET /api/stats':
        '库概览: 总数/总体积/zip-heavy/pwd 数/内容构成/最大5条/最新5条',
      'GET /api/count':
        '纯文本总数（旧接口，保持不变）',
    },
    responseShape: {
      search: '{ total, returned, results: [{ name, infohash, magnet, totalSize, size, fileCount, kind, zipHeavy, pwd, kinds, kindCounts, fetchedAt, files? }] }',
      info: '同上单个对象，files 恒有（全部文件）',
    },
    examples: [
      '/api/search?q=1080p&kind=video&minvideo=1G&n=20',
      '/api/search?q=pack&zip=heavy&files=1',
      '/api/latest?n=10',
      '/api/info/16b99a2ace77e6bf1afb92a79cab156bbf21dfce',
      '/api/stats',
    ],
  });
};

// GET /api/search
exports.search = runSearch;

// GET /api/latest — search without keywords (fetchedAt desc by default).
exports.latest = runSearch;

// GET /api/info/:infohash
exports.info = async (req, res) => {
  const hash = String(req.params.infohash || '').trim();
  if (!/^[0-9a-fA-F]{40}$/.test(hash)) {
    return res.status(400).json({ error: 'infohash must be 40 hexadecimal characters' });
  }
  try {
    // Stored infohashes are lowercase; fall back to the raw form just in case.
    let row = await db.findOne({ infohash: hash.toLowerCase() });
    if (!row && hash !== hash.toLowerCase()) {
      row = await db.findOne({ infohash: hash });
    }
    if (!row) return res.status(404).json({ error: 'not found: ' + hash });
    res.json(toResult(row, true));
  } catch (err) {
    console.error('apiController.info:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'info lookup failed' });
  }
};

// GET /api/stats
exports.stats = async (req, res) => {
  try {
    const rows = await db.find({});

    const kindCounts = {};
    const kindBytes = {};
    for (const k of KINDS) { kindCounts[k] = 0; kindBytes[k] = 0; }
    let zipHeavy = 0;
    let pwdCount = 0;
    let bytes = 0;
    let oldest = null;
    let newest = null;

    for (const row of rows) {
      const r = classifyFiles(row.files);
      if (r.zipHeavy) zipHeavy++;
      if (pwdHintOf(row.name, r)) pwdCount++;
      if (r.dominant) { kindCounts[r.dominant]++; kindBytes[r.dominant] += r.total; }
      bytes += row.totalSize || r.total;

      const ts = row.fetchedAt ? new Date(row.fetchedAt).getTime() : NaN;
      if (!isNaN(ts)) {
        if (oldest == null || ts < oldest) oldest = ts;
        if (newest == null || ts > newest) newest = ts;
      }
    }

    const brief = (row) => ({
      name: row.name,
      infohash: row.infohash,
      totalSize: row.totalSize || 0,
      size: formatSize(row.totalSize || 0),
    });
    const largest = rows
      .slice()
      .sort((a, b) => (b.totalSize || 0) - (a.totalSize || 0))
      .slice(0, 5)
      .map(brief);
    const newestRows = rows
      .slice()
      .sort((a, b) => (new Date(b.fetchedAt || 0)) - (new Date(a.fetchedAt || 0)))
      .slice(0, 5)
      .map((row) => Object.assign(brief(row), {
        fetchedAt: row.fetchedAt ? new Date(row.fetchedAt).toISOString() : null,
      }));

    const contentMix = {};
    for (const k of KINDS) {
      contentMix[k] = {
        torrents: kindCounts[k],
        bytes: kindBytes[k],
        human: formatSize(kindBytes[k]),
      };
    }

    res.json({
      magnets: rows.length,
      totalSize: bytes,
      totalSizeHuman: formatSize(bytes),
      zipHeavy,
      pwd: pwdCount,
      oldest: oldest != null ? new Date(oldest).toISOString() : null,
      newest: newest != null ? new Date(newest).toISOString() : null,
      contentMix,
      largest,
      newest: newestRows,
    });
  } catch (err) {
    console.error('apiController.stats:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'stats failed' });
  }
};