'use strict';

// ---------------------------------------------------------------------------
// magnetKinds — content classification for torrent file lists.
//
// Every file in a torrent is bucketed by extension into one of:
//   video | archive | audio | image | doc | other
// A torrent's "dominant" kind is whichever bucket holds the most bytes, and
// "zipHeavy" means archive bytes exceed video bytes (the 压缩包为主 flag).
//
// Shared by scripts/dsearch.js; the web layer can require it too.
//
// Naming quirks handled here (seen in the live DHT crawl):
//   - BitComet incomplete marker:  foo.mp4.bc!  -> classified as mp4 (video)
//   - Split volumes:  foo.7z.001 / foo.avi.002  -> classified by the inner
//     extension (7z -> archive, avi -> video); bare .001 -> archive
//   - Old-style rar volumes:  foo.r00 -> archive
//   - Padding files (_____padding_file_N_____) and empty paths -> other
// ---------------------------------------------------------------------------

const KINDS = ['video', 'archive', 'audio', 'image', 'doc', 'other'];

// Single-letter labels used in the compact "[V 27.7G|Z 937M]" mix display.
// Z = archive ("zip" family) to avoid clashing with A = audio.
const KIND_LETTER = { video: 'V', archive: 'Z', audio: 'A', image: 'I', doc: 'D', other: 'O' };

const VIDEO = new Set([
  'mp4', 'm4v', 'mov', 'mkv', 'avi', 'wmv', 'asf', 'flv', 'f4v', 'webm',
  'ts', 'm2ts', 'mts', 'mpg', 'mpeg', 'mpe', 'vob', 'str', 'ogv', 'ogm',
  'rm', 'rmvb', '3gp', '3g2', 'mxf', 'dv', 'divx', 'avchd', 'm2v',
]);

// 压缩文件常见格式 (the user's "zip 过多" bucket): classic archives, container
// images (iso/bin/cue) and zip-family packages (apk/jar/cbz/cbr).
const ARCHIVE = new Set([
  'zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'bz', 'xz', 'txz',
  'lz', 'lzma', 'z', 'lzh', 'lha', 'arc', 'cab', 'ace',
  'iso', 'bin', 'cue', 'apk', 'jar', 'cbz', 'cbr',
]);

const AUDIO = new Set([
  'mp3', 'mp2', 'mp1', 'flac', 'wav', 'aac', 'ogg', 'oga', 'opus', 'spx',
  'm4a', 'm4b', 'm4p', 'm4r', 'ape', 'wma', 'wv', 'wvp', 'mon', 'mka',
  'awb', 'aa', 'mid', 'midi',
]);

const IMAGE = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'heif',
  'avif', 'jfif', 'svg', 'raw', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'orf',
  'raf', 'rw2',
]);

const DOC = new Set([
  'pdf', 'epub', 'mobi', 'txt', 'doc', 'docx', 'odt', 'ods', 'odp', 'rtf',
  'md', 'markdown', 'djvu', 'fb2', 'azw', 'azw3', 'lit', 'chm', 'pdb',
  'html', 'htm', 'xhtml', 'xml', 'json',
  'srt', 'ass', 'ssa', 'sub', 'idx', 'nfo',
]);

// Extension of a basename, with BitComet ".bc!" markers stripped.
function extOfBase(base) {
  let b = String(base == null ? '' : base);
  while (/\.bc!$/i.test(b) && b.length > 4) b = b.slice(0, -4);
  const dot = b.lastIndexOf('.');
  if (dot === -1 || dot === b.length - 1) return '';
  return b.slice(dot + 1).toLowerCase();
}

// Classify one file path (any OS separator style) into a kind.
function kindOfPath(p) {
  let base = String(p == null ? '' : p);
  const sep = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'));
  if (sep !== -1) base = base.slice(sep + 1);

  let ext = extOfBase(base);

  // Split volume: foo.7z.001 / foo.avi.002 — classify by the inner extension.
  if (/^\d{3}$/.test(ext)) {
    const stripped = base.slice(0, base.length - ext.length - 1);
    const inner = extOfBase(stripped);
    if (!inner) return 'archive'; // bare .001 part with nothing behind it
    ext = inner;
  }

  // Old-style rar volumes: foo.r00 .. foo.r99
  if (/^r\d{2}$/.test(ext)) return 'archive';

  if (VIDEO.has(ext)) return 'video';
  if (ARCHIVE.has(ext)) return 'archive';
  if (AUDIO.has(ext)) return 'audio';
  if (IMAGE.has(ext)) return 'image';
  if (DOC.has(ext)) return 'doc';
  return 'other';
}

function toFile(f) {
  return f && typeof f === 'object'
    ? { path: String(f.path != null ? f.path : ''), size: Number(f.size) || 0 }
    : { path: String(f != null ? f : ''), size: 0 };
}

function splitCommaList(s) {
  return String(s).split(',').filter(Boolean).map((p) => ({ path: p.trim(), size: 0 }));
}

// The `files` column is normally a JSON string of [{path,size}], but older rows
// may hold a plain string or comma-separated paths — accept all shapes.
function normalizeFiles(raw) {
  if (raw == null || raw === '') return [];
  if (typeof raw !== 'string') return Array.isArray(raw) ? raw.map(toFile) : [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(toFile);
    if (typeof parsed === 'string') return splitCommaList(parsed);
    return [];
  } catch {
    return splitCommaList(raw);
  }
}

// Classify a whole torrent. Returns:
//   { files, bytes: {kind->bytes}, counts: {kind->n}, total,
//     dominant (kind|null), zipHeavy (archive>video), fileCount }
function classifyFiles(raw) {
  const files = normalizeFiles(raw);
  const bytes = { video: 0, archive: 0, audio: 0, image: 0, doc: 0, other: 0 };
  const counts = { video: 0, archive: 0, audio: 0, image: 0, doc: 0, other: 0 };
  let total = 0;

  for (const f of files) {
    const k = kindOfPath(f.path);
    const sz = f.size || 0;
    bytes[k] += sz;
    counts[k] += 1;
    total += sz;
  }

  let dominant = null;
  let max = 0;
  for (const k of KINDS) {
    if (bytes[k] > max) { max = bytes[k]; dominant = k; }
  }

  return {
    files,
    bytes,
    counts,
    total,
    dominant,
    zipHeavy: bytes.archive > bytes.video,
    fileCount: files.length,
  };
}

// "卖密码" detector: password-protected archive packs announce the password in
// the torrent name or in side files — "解压密码.txt", "密码点这个.txt",
// "【这是解压密码必看】….url", "7224密码.zip", "password", "pwd", …
// Live-crawl census: 76 / 12,227 resources; 36 of them are also zip-heavy.
// Known benign false positives: 达芬奇密码 (title), help_characterpassword*.htm
// (Lineage game files) — both negligible, kept for simplicity.
const PWD_RE = /密码|password|pwd/i;

// Kind aliases accepted by `-k/--kind` (CLI) and `?kind=` (web).
const KIND_ALIASES = {
  video: 'video', vid: 'video', movie: 'video', film: 'video', movies: 'video',
  视频: 'video', 电影: 'video', 影片: 'video',
  archive: 'archive', zip: 'archive', rars: 'archive', pack: 'archive', packs: 'archive',
  压缩: 'archive', 压缩包: 'archive', 打包: 'archive',
  audio: 'audio', music: 'audio', songs: 'audio', mp3: 'audio',
  音乐: 'audio', 音频: 'audio',
  image: 'image', img: 'image', photos: 'image', pics: 'image',
  图片: 'image', 照片: 'image',
  doc: 'doc', docs: 'doc', books: 'doc', ebook: 'doc', ebooks: 'doc', pdf: 'doc',
  文档: 'doc', 书: 'doc', 书籍: 'doc', 电子书: 'doc',
  other: 'other', misc: 'other', 其他: 'other',
};

function normalizeKind(v) {
  return KIND_ALIASES[String(v == null ? '' : v).toLowerCase()] || null;
}

// Parse a size string like "500M", "1.5G", "2T" or a plain byte count.
function parseSize(str) {
  if (str == null) return null;
  const m = String(str).trim().match(/^([\d.]+)\s*([KMGT]?)B?$/i);
  if (!m) return null;
  const mult = { '': 1, K: 1024, M: 1048576, G: 1073741824, T: 1099511627776 }[m[2].toUpperCase()];
  const n = parseFloat(m[1]);
  if (isNaN(n)) return null;
  return Math.round(n * mult);
}

// "卖密码" hint from a torrent name + an already-classified result
// (avoids re-parsing the files column).
function pwdHintOf(name, res) {
  return PWD_RE.test(String(name == null ? '' : name)) ||
    res.files.some((f) => PWD_RE.test(String(f.path || '')));
}

// Convenience: name + raw files column (string | array | null).
function hasPasswordHint(name, rawFiles) {
  return pwdHintOf(name, classifyFiles(rawFiles));
}

// Does a classified torrent pass the content filters?
// filters: { kind, zipHeavy (bool|null), pwd (bool|null), minVideo (bytes|null) }
// null/undefined = no opinion. Shared by the dsearch CLI and the web search.
function matchesContentFilters(name, res, filters) {
  if (!filters) return true;
  if (filters.kind && res.dominant !== filters.kind) return false;
  if (filters.zipHeavy != null && res.zipHeavy !== filters.zipHeavy) return false;
  if (filters.pwd != null && pwdHintOf(name, res) !== filters.pwd) return false;
  if (filters.minVideo != null && res.bytes.video < filters.minVideo) return false;
  return true;
}

// Human-readable size. formatSize(1234) -> "1.21 KB"; compact: "1.21K".
function formatSize(bytes, opts) {
  const o = opts || {};
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const num = i === 0 ? String(v) : v.toFixed(v >= 10 ? 1 : 2);
  return o.compact ? num + units[i] : num + ' ' + units[i];
}

// Compact content mix for one classified torrent, e.g. "[V 27.7G|Z 937M]".
// Only non-zero buckets, in KINDS order. Returns '' when there is nothing.
function formatMix(result) {
  const parts = [];
  for (const k of KINDS) {
    if (result.bytes[k] > 0) {
      parts.push(KIND_LETTER[k] + ' ' + formatSize(result.bytes[k], { compact: true }));
    }
  }
  return parts.length ? '[' + parts.join('|') + ']' : '';
}

module.exports = {
  KINDS,
  KIND_LETTER,
  KIND_ALIASES,
  PWD_RE,
  kindOfPath,
  normalizeKind,
  normalizeFiles,
  parseSize,
  classifyFiles,
  hasPasswordHint,
  pwdHintOf,
  matchesContentFilters,
  formatSize,
  formatMix,
};