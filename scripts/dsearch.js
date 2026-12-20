#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3');
const { classifyFiles, formatSize, formatMix, KINDS, pwdHintOf, matchesContentFilters, normalizeKind, parseSize } = require('../utils/magnetKinds');

// ---------------------------------------------------------------------------
// dsearch — CLI query tool for the DHT Spider (P2PSpider) magnet database.
//
// Reads data/magnet.db directly instead of scraping the HTML pages served by
// the web app, so it is faster and more flexible: arbitrary keyword search,
// size filtering/sorting, full file listings, JSON output, etc.
//
// Commands:
//   dsearch search <keyword...>   search torrents by name
//   dsearch latest                most recently discovered torrents
//   dsearch info <infohash>       full details + file list for one torrent
//   dsearch stats                 database overview
// ---------------------------------------------------------------------------

const DEFAULT_DB = path.join(__dirname, '..', 'data', 'magnet.db');
const DEFAULT_BASE = process.env.DHT_BASE || 'http://192.168.1.254:8080';
const DEFAULT_LIMIT = 15;
const SORT_COLUMNS = { size: 'totalSize', date: 'fetchedAt', name: 'name' };

// Tolerate early pipe closure (e.g. `dsearch info x | head -8`).
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

function fail(msg) {
  process.stderr.write('dsearch: ' + msg + '\n');
  process.exit(1);
}

// --- size helpers -------------------------------------------------------

function fmtDate(ts) {
  if (!ts) return '-';
  try {
    return new Date(ts).toLocaleString('sv-SE'); // "YYYY-MM-DD HH:MM:SS" local
  } catch {
    return String(ts);
  }
}

function truncate(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

// --- data helpers -------------------------------------------------------

// Promise wrappers around the callback-based sqlite3 driver.
function openDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    fail(`database not found: ${dbPath}\n(use --db PATH or set DHT_DB)`);
  }
  const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY);
  db.run('PRAGMA busy_timeout = 5000;');
  return {
    all: (sql, params = []) =>
      new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])))),
    get: (sql, params = []) =>
      new Promise((resolve, reject) => db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)))),
    close: () => new Promise((resolve) => db.close(() => resolve())),
  };
}

// --- arg parsing --------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    limit: DEFAULT_LIMIT,
    sort: 'date',
    asc: false,
    files: false,
    topFiles: 5,
    magnets: false,
    json: false,
    minSize: null,
    maxSize: null,
    kind: null,
    zipHeavy: null,
    minVideo: null,
    pwd: null,
    db: process.env.DHT_DB || DEFAULT_DB,
    base: DEFAULT_BASE,
  };
  const pos = [];

  const args = argv.slice(2); // drop node binary + script path

  const need = (flag) => {
    const v = args.shift();
    if (v == null || v.startsWith('-')) fail(`missing value for ${flag}`);
    return v;
  };

  while (args.length) {
    const a = args.shift();
    switch (a) {
      case '-h': case '--help': case 'help':
        opts.help = true;
        break;
      case '-n': case '--limit': {
        const v = parseInt(need('-n/--limit'), 10);
        if (isNaN(v) || v < 0) fail('limit must be a non-negative integer');
        opts.limit = v;
        break;
      }
      case '-s': case '--sort': {
        const v = need('-s/--sort').toLowerCase();
        if (!SORT_COLUMNS[v]) fail('sort must be one of: size, date, name');
        opts.sort = v;
        break;
      }
      case '-a': case '--asc':
        opts.asc = true;
        break;
      case '-f': case '--files':
        opts.files = true;
        break;
      case '-F': case '--top-files': {
        const v = parseInt(need('-F/--top-files'), 10);
        if (isNaN(v) || v < 0) fail('top-files must be a non-negative integer');
        opts.topFiles = v;
        break;
      }
      case '-m': case '--magnets':
        opts.magnets = true;
        break;
      case '-j': case '--json':
        opts.json = true;
        break;
      case '--min-size': {
        const v = parseSize(need('--min-size'));
        if (v == null) fail('bad size, e.g. 500M, 1.5G, 2T');
        opts.minSize = v;
        break;
      }
      case '--max-size': {
        const v = parseSize(need('--max-size'));
        if (v == null) fail('bad size, e.g. 500M, 1.5G, 2T');
        opts.maxSize = v;
        break;
      }
      case '-k': case '--kind': {
        const kind = normalizeKind(need('-k/--kind'));
        if (!kind) fail('kind must be one of: video, archive(zip), audio, image, doc, other');
        opts.kind = kind;
        break;
      }
      case '--zip-heavy':
        opts.zipHeavy = true;
        break;
      case '--no-zip':
        opts.zipHeavy = false;
        break;
      case '--pwd':
        opts.pwd = true;
        break;
      case '--no-pwd':
        opts.pwd = false;
        break;
      case '--min-video': {
        const v = parseSize(need('--min-video'));
        if (v == null) fail('bad size, e.g. 500M, 1.5G, 2T');
        opts.minVideo = v;
        break;
      }
      case '--db':
        opts.db = need('--db');
        break;
      case '--base':
        opts.base = need('--base');
        break;
      default:
        if (a.startsWith('-')) fail(`unknown flag: ${a} (see --help)`);
        pos.push(a);
    }
  }

  opts.pos = pos;
  return opts;
}

const HELP = `dsearch — DHT Spider 磁力库命令行查询工具
直接查询 data/magnet.db（与 8080 网页同一数据源），比解析网页更快更灵活。

用法:
  dsearch search <关键词...>   按名称搜索（空格分隔，须全部匹配）
  dsearch latest               最新发现的磁力
  dsearch info <infohash>      单个磁头的完整文件列表
  dsearch stats                数据库概览

选项:
  -n, --limit N        最多返回 N 条（默认 ${DEFAULT_LIMIT}，0 = 不限）
  -s, --sort KEY       排序: size | date | name（默认 date）
  -a, --asc             升序排列
  -f, --files           显示文件列表（-F N 控制每条最多显示 N 个文件，默认 5）
  -m, --magnets         显示磁力链接
  -j, --json             JSON 输出（便于管道处理）
      --min-size SIZE   最小体积过滤，如 500M、1.5G、2T
      --max-size SIZE   最大体积过滤

内容分类过滤（按文件扩展名归类: video/archive/audio/image/doc/other）:
  -k, --kind KIND       只保留主内容为此类的资源:
                        video | archive(zip,rar,7z,tar,gz,iso…) | audio
                        | image | doc | other
      --zip-heavy        只保留「压缩文件字节 > 视频字节」的资源
      --no-zip           排除「压缩文件字节 > 视频字节」的资源
      --min-video SIZE   视频字节至少 SIZE，如 500M、1G
      --pwd              只保留「密码类」资源（名称或文件列表含 密码/password/pwd，
                         如 解压密码.txt、密码点这个.txt、7224密码.zip）
      --no-pwd           排除「密码类」资源

      --db PATH         数据库路径（默认 <repo>/data/magnet.db）
      --base URL        网页地址（默认 ${DEFAULT_BASE}）

示例:
  dsearch search inception -s size -m
  dsearch search 1080p 国语 -n 30 -f
  dsearch search . --no-zip -s size --min-size 1G
  dsearch search . --no-pwd --no-zip -s size
  dsearch search 电影 -k video --min-video 1G
  dsearch search pack --zip-heavy
  dsearch latest -n 10 -f -m
  dsearch info 16b99a2ace77e6bf1afb92a79cab156bbf21dfce
`;

// --- output rendering -----------------------------------------------------

// "卖密码" hint: the torrent name or any file path mentions 密码/password/pwd
// (e.g. 解压密码.txt, 密码点这个.txt, 【这是解压密码必看】….url, 7224密码.zip).
// Implemented by utils/magnetKinds.pwdHintOf.

function printList(rows, opts) {
  if (opts.json) {
    const out = rows.map((row) => {
      const res = classifyFiles(row.files);
      const o = {
        name: row.name,
        infohash: row.infohash,
        totalSize: row.totalSize || res.total,
        fileCount: res.fileCount,
        kind: res.dominant,
        zipHeavy: res.zipHeavy,
        pwd: pwdHintOf(row.name, res),
        kinds: res.bytes,
        kindCounts: res.counts,
        fetchedAt: row.fetchedAt ? new Date(row.fetchedAt).toISOString() : null,
      };
      if (opts.magnets) o.magnet = row.magnet;
      if (opts.files) {
        o.files = [...res.files].sort((a, b) => (b.size || 0) - (a.size || 0));
      }
      return o;
    });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }

  if (!rows.length) {
    process.stdout.write('(no results)\n');
    return;
  }

  rows.forEach((row, i) => {
    const res = classifyFiles(row.files);
    const size = formatSize(row.totalSize || res.total);
    const num = String(i + 1).padStart(3, ' ');
    const fileNote = res.fileCount
      ? `(${res.fileCount} file${res.fileCount > 1 ? 's' : ''})`
      : '(no file info)';
    const mix = formatMix(res);
    const pwdMark = pwdHintOf(row.name, res) ? ' [pwd]' : '';
    process.stdout.write(
      `${num}. [${size.padStart(9)}] ${fileNote.padEnd(12)}${mix ? ' ' + mix : ''}${pwdMark} ${truncate(row.name || '(unnamed)', 120)}\n`
    );
    process.stdout.write(`     ${row.infohash}\n`);
    if (opts.magnets && row.magnet) {
      process.stdout.write(`     ${row.magnet}\n`);
    }
    if (opts.files && res.fileCount) {
      const shown = [...res.files].sort((a, b) => (b.size || 0) - (a.size || 0)).slice(0, opts.topFiles);
      shown.forEach((f) => {
        process.stdout.write(`       · ${formatSize(f.size).padStart(9)}  ${truncate(f.path, 100)}\n`);
      });
      if (res.fileCount > shown.length) {
        process.stdout.write(`       … +${res.fileCount - shown.length} more files\n`);
      }
    }
  });
}

// --- commands ----------------------------------------------------------------

async function cmdList(db, opts, words) {
  const where = [];
  const params = [];

  if (words.length) {
    where.push(words.map(() => `name LIKE ? ESCAPE '\\'`).join(' AND '));
    words.forEach((w) => params.push('%' + escapeLike(w) + '%'));
  }
  if (opts.minSize != null) { where.push('totalSize >= ?'); params.push(opts.minSize); }
  if (opts.maxSize != null) { where.push('totalSize <= ?'); params.push(opts.maxSize); }

  // kind / zip / min-video / pwd filters need per-file classification, which
  // SQL can't see into — fetch the LIKE matches, filter in JS, then LIMIT.
  const jsFilter = opts.kind || opts.zipHeavy != null || opts.minVideo != null || opts.pwd != null;

  const dir = opts.asc ? 'ASC' : 'DESC';
  const col = SORT_COLUMNS[opts.sort];

  let sql = 'SELECT name, infohash, magnet, files, totalSize, fetchedAt FROM magnets';
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ` ORDER BY ${col} ${dir}`;
  if (!jsFilter && opts.limit > 0) sql += ` LIMIT ${opts.limit}`;

  let rows = await db.all(sql, params);

  if (jsFilter) {
    rows = rows.filter((row) => matchesContentFilters(row.name, classifyFiles(row.files), opts));
    if (opts.limit > 0) rows = rows.slice(0, opts.limit);
  }

  printList(rows, opts);
  return rows.length;
}

async function cmdInfo(db, opts, infohash) {
  const row = await db.get(
    'SELECT name, infohash, magnet, files, totalSize, fetchedAt FROM magnets WHERE infohash = ? COLLATE NOCASE',
    [infohash]
  );

  if (!row) fail(`not found: ${infohash}`);

  const res = classifyFiles(row.files);
  const size = row.totalSize || res.total;

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          name: row.name,
          infohash: row.infohash,
          totalSize: size,
          fileCount: res.fileCount,
          kind: res.dominant,
          zipHeavy: res.zipHeavy,
          pwd: pwdHintOf(row.name, res),
          kinds: res.bytes,
          kindCounts: res.counts,
          fetchedAt: row.fetchedAt ? new Date(row.fetchedAt).toISOString() : null,
          magnet: row.magnet,
          files: [...res.files].sort((a, b) => (b.size || 0) - (a.size || 0)),
        },
        null,
        2
      ) + '\n'
    );
    return;
  }

  process.stdout.write(`name:     ${row.name || '(unnamed)'}\n`);
  process.stdout.write(`infohash: ${row.infohash}\n`);
  process.stdout.write(`size:     ${formatSize(size)} (${res.fileCount} file${res.fileCount === 1 ? '' : 's'})\n`);
  const mixParts = KINDS.filter((k) => res.counts[k] > 0)
    .map((k) => `${k} ${res.counts[k]} (${formatSize(res.bytes[k], { compact: true })})`);
  process.stdout.write(`content:  ${mixParts.length ? mixParts.join(', ') : '(none)'}\n`);
  process.stdout.write(`found:    ${fmtDate(row.fetchedAt)}\n`);
  process.stdout.write(`web:      ${opts.base}/infohash?q=${row.infohash}\n`);
  if (row.magnet) process.stdout.write(`magnet:   ${row.magnet}\n`);

  if (res.fileCount) {
    process.stdout.write('\nfiles:\n');
    const shown = [...res.files].sort((a, b) => (b.size || 0) - (a.size || 0));
    shown.forEach((f) => {
      process.stdout.write(`  ${formatSize(f.size).padStart(9)}  ${f.path}\n`);
    });
  }
}

async function cmdStats(db, opts) {
  const overview = await db.get(
    'SELECT COUNT(*) AS total, SUM(totalSize) AS bytes, MIN(fetchedAt) AS oldest, MAX(fetchedAt) AS newest FROM magnets'
  );
  const topSize = await db.all('SELECT name, totalSize, infohash FROM magnets ORDER BY totalSize DESC LIMIT 5');
  const newest = await db.all('SELECT name, totalSize, fetchedAt FROM magnets ORDER BY fetchedAt DESC LIMIT 5');

  // Content mix: classify every torrent, aggregate by dominant kind.
  const allFiles = await db.all('SELECT name, files FROM magnets');
  const kindCounts = {};
  const kindBytes = {};
  for (const k of KINDS) { kindCounts[k] = 0; kindBytes[k] = 0; }
  let zipHeavy = 0;
  let pwdCount = 0;
  for (const row of allFiles) {
    const res = classifyFiles(row.files);
    if (res.zipHeavy) zipHeavy++;
    if (pwdHintOf(row.name, res)) pwdCount++;
    if (res.dominant) {
      kindCounts[res.dominant]++;
      kindBytes[res.dominant] += res.total;
    }
  }

  let dbFile = '-';
  try { dbFile = formatSize(fs.statSync(opts.db).size); } catch { /* ignore */ }

  process.stdout.write(`database:   ${opts.db} (${dbFile})\n`);
  process.stdout.write(`magnets:    ${overview.total}\n`);
  process.stdout.write(`total size: ${formatSize(overview.bytes || 0)}\n`);
  process.stdout.write(`zip-heavy:  ${zipHeavy} (archive bytes > video bytes)\n`);
  process.stdout.write(`pwd packs:  ${pwdCount} (name/file mentions 密码/password/pwd)\n`);
  process.stdout.write(`oldest:     ${fmtDate(overview.oldest)}\n`);
  process.stdout.write(`newest:     ${fmtDate(overview.newest)}\n`);

  process.stdout.write('\ncontent mix (by dominant kind):\n');
  for (const k of KINDS.slice().sort((a, b) => kindCounts[b] - kindCounts[a])) {
    process.stdout.write(
      `  ${k.padEnd(8)} ${String(kindCounts[k]).padStart(6)} torrents  ${formatSize(kindBytes[k]).padStart(10)}\n`
    );
  }

  process.stdout.write('\nlargest 5:\n');
  topSize.forEach((r) => {
    process.stdout.write(`  ${formatSize(r.totalSize).padStart(9)}  ${truncate(r.name, 100)}\n`);
  });

  process.stdout.write('\nnewest 5:\n');
  newest.forEach((r) => {
    process.stdout.write(`  ${fmtDate(r.fetchedAt)}  ${formatSize(r.totalSize).padStart(9)}  ${truncate(r.name, 90)}\n`);
  });
}

// --- main ---------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv);

  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  if (!opts.pos.length) {
    process.stdout.write(HELP);
    process.exitCode = 1;
    return;
  }

  const cmd = opts.pos[0].toLowerCase();
  const rest = opts.pos.slice(1);

  // `dsearch <40-hex>` and `dsearch search <40-hex>` both mean "info"
  if (/^[0-9a-f]{40}$/i.test(cmd) && rest.length === 0) {
    const db = openDb(opts.db);
    try { await cmdInfo(db, opts, cmd); } finally { await db.close(); }
    return;
  }
  if ((cmd === 'search' || cmd === 's') && rest.length === 1 && /^[0-9a-f]{40}$/i.test(rest[0])) {
    const db = openDb(opts.db);
    try { await cmdInfo(db, opts, rest[0]); } finally { await db.close(); }
    return;
  }

  if (cmd === 'search' || cmd === 's') {
    if (!rest.length) fail('search needs at least one keyword');
    const db = openDb(opts.db);
    try { await cmdList(db, opts, rest); } finally { await db.close(); }
  } else if (cmd === 'latest' || cmd === 'l') {
    const db = openDb(opts.db);
    try { await cmdList(db, opts, []); } finally { await db.close(); }
  } else if (cmd === 'info' || cmd === 'i') {
    const target = rest[0];
    if (!target) fail('info needs an infohash');
    const db = openDb(opts.db);
    try { await cmdInfo(db, opts, target); } finally { await db.close(); }
  } else if (cmd === 'stats') {
    const db = openDb(opts.db);
    try { await cmdStats(db, opts); } finally { await db.close(); }
  } else {
    fail(`unknown command: ${cmd} (see --help)`);
  }
}

main().catch((err) => {
  process.stderr.write('dsearch: ' + (err && err.message ? err.message : String(err)) + '\n');
  process.exit(1);
});