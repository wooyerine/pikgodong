// 빌드가 끝난 뒤 (electron-builder afterAllArtifactBuild) macOS 업데이트용
// <zip 이름>.delta.json 을 만든다 — 릴리즈에 zip과 함께 올린다.
//
// 담는 것: 번들 안 실행 파일(Mach-O)마다 "서명이 시작되는 위치"와 "거기서부터 끝까지".
// 실행 파일은 내용이 같아도 빌드마다 서명이 달라지는데, 달라지는 곳은 파일 끝의 이
// 꼬리뿐이다. 앱은 설치된 파일의 앞부분에 이 꼬리를 붙여 새 파일을 만들고, 그래서
// 190MB짜리 Electron Framework를 다시 받지 않는다 (updater-delta.js 참고).
//
// 이 파일이 없거나 틀려도 업데이트는 된다 — 앱이 CRC로 확인하고 안 맞으면 그 파일을 받는다.
const fs = require('fs');
const path = require('path');

const LC_CODE_SIGNATURE = 0x1d;

/* 64비트 단일 아키텍처 Mach-O의 서명 시작 위치. 아니면 null */
function signatureOffset(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(32);
    if (fs.readSync(fd, head, 0, 32, 0) < 32) return null;
    if (head.readUInt32LE(0) !== 0xfeedfacf) return null; // MH_MAGIC_64 (리틀 엔디언)
    const ncmds = head.readUInt32LE(16);
    const sizeofcmds = head.readUInt32LE(20);
    if (sizeofcmds > 1 << 20) return null;
    const cmds = Buffer.alloc(sizeofcmds);
    if (fs.readSync(fd, cmds, 0, sizeofcmds, 32) < sizeofcmds) return null;
    let p = 0;
    for (let i = 0; i < ncmds && p + 8 <= cmds.length; i++) {
      const cmd = cmds.readUInt32LE(p);
      const cmdsize = cmds.readUInt32LE(p + 4);
      if (cmd === LC_CODE_SIGNATURE) return cmds.readUInt32LE(p + 8); // dataoff
      if (cmdsize < 8) return null;
      p += cmdsize;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function* walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) yield* walk(p);
    else if (ent.isFile()) yield p;
  }
}

function makeDelta(appPath) {
  const tails = {};
  for (const file of walk(appPath)) {
    const off = signatureOffset(file);
    if (off == null) continue;
    const size = fs.statSync(file).size;
    if (off <= 0 || off >= size) continue;
    const fd = fs.openSync(file, 'r');
    const data = Buffer.alloc(size - off);
    try { fs.readSync(fd, data, 0, data.length, off); } finally { fs.closeSync(fd); }
    // 경로는 NFC로 — 한글 앱 이름이 파일시스템에선 자모로 풀려(NFD) 있다
    const rel = path.relative(appPath, file).split(path.sep).join('/').normalize('NFC');
    tails[rel] = { offset: off, data: data.toString('base64') };
  }
  return { format: 1, tails };
}

exports.default = async function afterAllArtifactBuild(result) {
  const zip = result.artifactPaths.find((p) => /-arm64\.zip$/.test(p));
  if (!zip) return []; // macOS 빌드가 아니다
  const dir = path.join(result.outDir, 'mac-arm64');
  const app = fs.existsSync(dir) && fs.readdirSync(dir).find((n) => n.endsWith('.app'));
  if (!app) throw new Error(`delta: ${dir} 에 .app이 없다`);
  const delta = makeDelta(path.join(dir, app));
  const out = zip.replace(/\.zip$/, '.delta.json');
  fs.writeFileSync(out, JSON.stringify(delta));
  const kb = Math.round(fs.statSync(out).size / 1024);
  console.log(`  • 업데이트 델타: ${path.basename(out)} (실행 파일 ${Object.keys(delta.tails).length}개, ${kb}KB)`);
  return [out];
};

exports.makeDelta = makeDelta;
