// macOS 업데이트를 "바뀐 파일만" 받아서 조립한다.
//
// 업데이트 zip은 120MB가 넘지만 버전 사이에 실제로 달라지는 건 app.asar(2~3MB)와
// 서명 정보뿐이다. 그래서 zip을 통째로 받지 않고:
//   1) zip 맨 끝의 목록(central directory)만 받아 파일별 크기·CRC를 알아내고
//   2) 지금 설치된 번들에 같은 파일이 있으면 그걸 복사해 쓰고
//   3) 다른 파일만 zip에서 그 부분만(HTTP Range) 받아 온다.
//
// 실행 파일(Mach-O)은 내용이 같아도 빌드마다 끝에 붙는 서명이 달라져서 3)으로 가면
// 190MB짜리 Electron Framework를 통째로 받게 된다. 릴리즈에 함께 올리는
// <zip 이름>.delta.json 에 각 실행 파일의 "서명 꼬리"(서명이 시작되는 위치부터 끝까지)를
// 담아 두고, 설치된 파일의 앞부분 + 새 꼬리로 새 파일을 만든 뒤 CRC로 똑같은지 확인한다.
// 다르면(Electron 버전이 올랐다든가) 그 파일은 그냥 받는다.
//
// 무결성은 여기서 보장하지 않는다 — 조립이 끝난 번들을 부르는 쪽(main.js)이
// codesign으로 검증한다 (우리 인증서로 서명됐고 파일 하나하나의 해시가 맞는지).
// 그 검증이 실패하면 예전처럼 zip 전체를 받는다.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const TAIL_FETCH = 256 * 1024;   // 목록을 찾으려고 처음 받는 zip 끝부분
const MERGE_GAP = 128 * 1024;    // 받을 파일 사이가 이만큼 이하면 한 번에 받는다 (요청 수를 줄인다)
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

async function fetchRange(url, start, end) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
  if (res.status !== 206) throw new Error(`range not supported: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== end - start) throw new Error(`short range: ${buf.length}/${end - start}`);
  return buf;
}

/* zip 끝에서 파일 목록을 읽는다. zip64(4GB 이상)는 다루지 않는다 — 그럴 일이 생기면 전체 받기로 물러선다 */
async function readZipIndex(url, zipSize) {
  const tailStart = Math.max(0, zipSize - TAIL_FETCH);
  const tail = await fetchRange(url, tailStart, zipSize);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: no end record');
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('zip64');
  const cd = cdOffset >= tailStart
    ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
    : await fetchRange(url, cdOffset, cdOffset + cdSize);

  const entries = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad directory');
    const method = cd.readUInt16LE(p + 10);
    const crc = cd.readUInt32LE(p + 16);
    const compSize = cd.readUInt32LE(p + 20);
    const size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const mode = cd.readUInt32LE(p + 38) >>> 16;
    const offset = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    if (compSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw new Error('zip64');
    if (method !== 0 && method !== 8) throw new Error(`zip: method ${method}`);
    entries.push({ name, method, crc, compSize, size, mode, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  // 한 파일의 자리는 "제 머리부터 다음 파일 머리 직전까지" — 머리 길이를 몰라도 한 번에 받을 수 있다
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  sorted.forEach((e, i) => { e.end = i + 1 < sorted.length ? sorted[i + 1].offset : cdOffset; });
  return entries;
}

/* 받은 조각에서 파일 내용을 꺼낸다 (조각은 그 파일의 머리부터 시작한다) */
function extractEntry(e, chunk) {
  if (chunk.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip: bad header for ${e.name}`);
  const start = 30 + chunk.readUInt16LE(26) + chunk.readUInt16LE(28);
  const raw = chunk.subarray(start, start + e.compSize);
  if (raw.length !== e.compSize) throw new Error(`zip: truncated ${e.name}`);
  const data = e.method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
  if (data.length !== e.size || zlib.crc32(data) !== e.crc) throw new Error(`zip: crc mismatch ${e.name}`);
  return data;
}

function fileCrc(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let crc = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) return crc;
      crc = zlib.crc32(n === buf.length ? buf : buf.subarray(0, n), crc);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/* zip 안 경로가 번들 밖을 가리키지 않는지 */
function safeRel(rel) {
  return rel !== '' && !path.isAbsolute(rel) && !rel.split('/').some((s) => s === '..' || s === '');
}

/**
 * 새 번들을 stageDir 안에 조립하고 그 경로를 돌려준다.
 *   zipUrl / zipSize : 업데이트 zip 주소와 크기 (피드의 files[].size)
 *   tails            : { '번들 안 경로': { offset, data(Buffer) } } — 없으면 {} (그만큼 더 받는다)
 *   oldBundle        : 지금 설치된 .app
 *   onProgress(받은 바이트, 받을 바이트)
 * 돌려주는 값: { appPath, downloaded, reused, patched, fetched }
 */
async function assembleFromDelta({ zipUrl, zipSize, tails = {}, oldBundle, stageDir, onProgress = () => {} }) {
  const entries = await readZipIndex(zipUrl, zipSize);
  const root = entries.length ? entries[0].name.split('/')[0] : '';
  if (!root.endsWith('.app') || entries.some((e) => e.name.split('/')[0] !== root)) {
    throw new Error('zip: expected a single .app at the top');
  }
  const appPath = path.join(stageDir, root);
  const need = [];   // zip에서 받아야 하는 파일
  const links = [];  // 심볼릭 링크는 맨 마지막에 만든다 (링크를 타고 번들 밖에 쓰는 일이 없게)
  const stat = { reused: 0, patched: 0, fetched: 0 };

  for (const e of entries) {
    const rel = e.name.slice(root.length + 1).replace(/\/$/, '');
    if (rel === '') { fs.mkdirSync(appPath, { recursive: true }); continue; }
    if (!safeRel(rel)) throw new Error(`zip: unsafe path ${e.name}`);
    const dst = path.join(appPath, rel);
    if (e.name.endsWith('/')) { fs.mkdirSync(dst, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if ((e.mode & S_IFMT) === S_IFLNK) { links.push({ e, dst }); need.push({ e, dst, link: true }); continue; }

    const old = path.join(oldBundle, rel);
    let st = null;
    try { st = fs.lstatSync(old); } catch (_) { /* 새로 생긴 파일 */ }
    if (st && st.isFile() && st.size === e.size) {
      if (fileCrc(old) === e.crc) {
        fs.copyFileSync(old, dst, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(dst, e.mode & 0o777);
        stat.reused++;
        continue;
      }
      // 내용은 같고 서명 꼬리만 다른 실행 파일 — 앞부분은 설치된 파일, 꼬리는 새 것으로
      const tail = tails[rel.normalize('NFC')];
      if (tail && tail.offset >= 0 && tail.offset + tail.data.length === e.size) {
        fs.copyFileSync(old, dst, fs.constants.COPYFILE_FICLONE);
        fs.chmodSync(dst, 0o644);
        const fd = fs.openSync(dst, 'r+');
        try { fs.writeSync(fd, tail.data, 0, tail.data.length, tail.offset); } finally { fs.closeSync(fd); }
        if (fileCrc(dst) === e.crc) {
          fs.chmodSync(dst, e.mode & 0o777);
          stat.patched++;
          continue;
        }
        fs.rmSync(dst, { force: true }); // 앞부분도 달라졌다 — 받아 온다
      }
    }
    need.push({ e, dst });
  }

  // 가까이 붙은 파일은 한 번의 요청으로 받는다
  need.sort((a, b) => a.e.offset - b.e.offset);
  const groups = [];
  for (const n of need) {
    const g = groups[groups.length - 1];
    if (g && n.e.offset - g.end <= MERGE_GAP) { g.end = n.e.end; g.items.push(n); } else {
      groups.push({ start: n.e.offset, end: n.e.end, items: [n] });
    }
  }
  const total = groups.reduce((s, g) => s + (g.end - g.start), 0);
  let got = 0;
  const linkTargets = new Map();
  for (const g of groups) {
    const buf = await fetchRange(zipUrl, g.start, g.end);
    for (const n of g.items) {
      const data = extractEntry(n.e, buf.subarray(n.e.offset - g.start, n.e.end - g.start));
      if (n.link) {
        linkTargets.set(n.dst, data.toString('utf8'));
      } else {
        fs.writeFileSync(n.dst, data, { mode: n.e.mode & 0o777 });
        fs.chmodSync(n.dst, n.e.mode & 0o777);
        stat.fetched++;
      }
    }
    got += buf.length;
    onProgress(got, total);
  }
  for (const { dst } of links) fs.symlinkSync(linkTargets.get(dst), dst);

  return { appPath, downloaded: total, ...stat };
}

/* 릴리즈에 올린 .delta.json을 받아 꼬리 표로 바꾼다. 없거나 깨졌으면 빈 표 */
async function fetchTails(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return {};
    const json = await res.json();
    const out = {};
    for (const [rel, t] of Object.entries(json.tails || {})) {
      if (typeof t.offset === 'number' && typeof t.data === 'string') {
        out[rel.normalize('NFC')] = { offset: t.offset, data: Buffer.from(t.data, 'base64') };
      }
    }
    return out;
  } catch (_) {
    return {};
  }
}

module.exports = { assembleFromDelta, fetchTails, readZipIndex };
