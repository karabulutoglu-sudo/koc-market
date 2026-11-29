'use strict';
// Koç Market temizliği. Varsayılan: YALNIZ GÖSTERİR, hiçbir şey silmez.
// Önizleme : node scripts/koc-temizlik.js A,B,C,D,E,F
// Uygulama : node scripts/koc-temizlik.js A,B,C,D,E,F --uygula
// Yaş geçersiz kılma (yalnız 60 dk kilidi dışında): --yas-saat=2
// Gruplar:
//   A: _gecici altında 3 günden eski görev/test klasörleri (+ 30 günden eski günlükler)
//   B: %TEMP% altında 3 günden eski doğrulanmış Koç Market geçici test/prova artıkları
//   C: tauri\src-tauri\target altında 3 günden eski tek seferlik görev/harness klasörleri
//   D: tauri\src-tauri\target\debug|release içinde son 2 hash (+ aktif .d) dışındaki bayat derleme artıkları
//   E: dist içinde en güncel 2 Electron kurulum paketi dışındaki eski setup + blockmap dosyaları
//   F: Kök dizindeki geçici loglar (debug.log, npm-debug.log*)
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const KOK = path.resolve(process.env.KOC_KOK || path.join(__dirname, '..'));
const TEMP_KOK = path.resolve(process.env.KOC_TEMP_KOK || os.tmpdir());
const SON_60_DK_MS = 60 * 60 * 1000;
const VARSAYILAN_YAS_SAAT = 72;
const GUNLUK_YAS_GUN = 30;
const HEDEF_INCREMENTAL_YAS_SAAT = 24;
const HEDEF_GENEL_YAS_GUN = 7;
const KORUNACAK_HEDEF_HASH_SAYISI = 2;
const KORUNACAK_DIST_SURUM_SAYISI = 2;

const SABIT_KORUNAN = new Set([
  '.git',
  'node_modules',
  'tauri\\node_modules',
  'tauri\\_gizli_anahtar',
  'tauri\\src-tauri\\src',
  'tests',
  'tauri\\tests',
  'build',
  '.github',
  'scripts',
  'premium-prototype'
]);

const TEMP_DESENLERI = [
  /^koc-(webview-proof|webview-abrupt-proof|webview-benchmark|webview-bench|actions|onsurum|release-signature|signature-control|electron-pdf|electron-pin|electron-persist|native-diag|sentetik|bootstrap-test|bootstrap-roundtrip)-/i,
  /^Koç Market-\d+\.\d+\.\d+-updater-/i
];

const TARGET_ANA_KLASORLER = new Set(['debug', 'release', 'doc', 'package', 'tmp']);
const SAKLA_ISARETLERI = new Set([
  '.sakla',
  '.hedef-sakla',
  '.gecici-sakla',
  '.dist-sakla',
  '.temp-sakla',
  '.test-sakla',
  '.profil-sakla'
]);

const GRUPLAR = {
  A: { ad: '_gecici altında 3 günden eski görev/test klasörleri ve 30 günden eski temizlik günlükleri' },
  B: { ad: '%TEMP% içinde 3 günden eski doğrulanmış Koç Market geçici artıkları' },
  C: { ad: 'tauri\\src-tauri\\target içinde 3 günden eski tek seferlik görev/harness klasörleri' },
  D: { ad: 'tauri\\src-tauri\\target\\debug|release içinde son 2 hash (+ aktif .d) dışındaki bayat derleme artıkları' },
  E: { ad: 'dist içinde en güncel 2 Electron Setup (+ .blockmap) dışındaki eski kurulumlar' },
  F: { ad: 'Kök dizindeki geçici hata ayıklama logları (debug.log, npm-debug.log*)' }
};

function norm(p) {
  return String(p || '').replace(/[\\/]+/g, path.sep).toLowerCase();
}

function baglantiMi(st) {
  return !!st && (
    (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) ||
    (typeof st.attributes === 'number' && (st.attributes & 0x400) !== 0)
  );
}

function duzenliDosyaDurumu(f) {
  if (!fs.existsSync(f)) return { durum: 'yok' };
  let s;
  try { s = fs.lstatSync(f); } catch { return { durum: 'hata' }; }
  if (baglantiMi(s) || !s.isFile()) return { durum: 'gecersiz' };
  return { durum: 'tamam' };
}

function ustKokGuvenliMi(hedef) {
  for (let p = path.resolve(hedef); ; p = path.dirname(p)) {
    if (fs.existsSync(p)) {
      let st;
      try { st = fs.lstatSync(p); } catch { return false; }
      if (baglantiMi(st) || fs.existsSync(path.join(p, 'GERCEK-VERI-SILME.txt'))) return false;
    }
    const ust = path.dirname(p);
    if (ust === p) break;
  }
  return true;
}

function korunanKokYoluMu(rel) {
  const n = norm(rel).replace(/^[\\/]+|[\\/]+$/g, '');
  if (!n) return true;
  const parcalar = n.split(path.sep);
  if (SABIT_KORUNAN.has(n)) return true;
  for (const k of SABIT_KORUNAN) {
    if (n.startsWith(k + path.sep)) return true;
  }
  const ilk = parcalar[0];
  if (ilk.startsWith('inceleme-') || ilk.startsWith('yayin-')) return true;
  if (parcalar.length === 1 && (/^koc-tam-yedek-.*\.json$/i.test(ilk) || /^koc-urunler-.*\.csv$/i.test(ilk))) {
    return true;
  }
  return false;
}

function olc(p) {
  let b = 0;
  let n = 0;
  let yeni = 0;
  let baglanti = false;
  let gercek = false;
  let sakla = false;
  let okumaHatasi = false;

  let kokSt;
  try { kokSt = fs.lstatSync(p); } catch { return { b: 0, n: 0, yeni: 0, baglanti: false, gercek: false, sakla: false, okumaHatasi: true }; }
  if (baglantiMi(kokSt)) {
    return { b: 0, n: 0, yeni: 0, baglanti: true, gercek: false, sakla: false, okumaHatasi: false };
  }
  if (!kokSt.isDirectory()) {
    const ad = path.basename(p).toLowerCase();
    return {
      b: kokSt.size || 0,
      n: 1,
      yeni: kokSt.mtimeMs || 0,
      baglanti: false,
      gercek: ad === 'gercek-veri-silme.txt',
      sakla: SAKLA_ISARETLERI.has(ad),
      okumaHatasi: false
    };
  }

  const yigin = [p];
  while (yigin.length) {
    const k = yigin.pop();
    let kSt;
    try { kSt = fs.lstatSync(k); } catch { okumaHatasi = true; continue; }
    if (baglantiMi(kSt)) { baglanti = true; continue; }
    let g;
    try { g = fs.readdirSync(k, { withFileTypes: true }); } catch { okumaHatasi = true; continue; }
    for (const e of g) {
      const ad = typeof e === 'string' ? e : e.name;
      const q = path.join(k, ad);
      const kucuk = ad.toLowerCase();
      if (kucuk === 'gercek-veri-silme.txt') gercek = true;
      if (SAKLA_ISARETLERI.has(kucuk)) sakla = true;
      let s = null;
      try { s = fs.lstatSync(q); } catch { okumaHatasi = true; continue; }
      if ((typeof e === 'object' && e && typeof e.isSymbolicLink === 'function' && e.isSymbolicLink()) || baglantiMi(s)) {
        baglanti = true;
        continue;
      }
      const klasorMu = (typeof e === 'object' && e && typeof e.isDirectory === 'function')
        ? e.isDirectory()
        : s.isDirectory();
      if (klasorMu) {
        yigin.push(q);
      } else {
        b += s.size || 0;
        n++;
        yeni = Math.max(yeni, s.mtimeMs || 0);
      }
    }
  }
  if (!yeni) yeni = kokSt.mtimeMs || 0;
  return { b, n, yeni, baglanti, gercek, sakla, okumaHatasi };
}

function aktifDerlemeSureci() {
  if (process.env.KOC_TEST_AKTIF_DERLEME === '1') return 'cargo.exe (test)';
  if (process.env.KOC_TEST_AKTIF_DERLEME === '0') return null;
  if (process.platform !== 'win32') return null;
  try {
    const r = cp.spawnSync('tasklist', ['/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (r.error || r.status !== 0) return 'SUREC_KONTROLU_HATASI';
    for (const satir of String(r.stdout || '').split(/\r?\n/)) {
      const m = /^"(cargo|rustc|rustdoc)\.exe",/i.exec(satir.trim());
      if (m) return m[1].toLowerCase() + '.exe';
    }
    return null;
  } catch {
    return 'SUREC_KONTROLU_HATASI';
  }
}

function geciciHedefleri(atlaBildir, yasMs) {
  if (process.env.KOC_GECICI_SAKLA === '1') { atlaBildir('GECICI_SAKLA_ENV', '_gecici'); return []; }
  const ust = path.join(KOK, '_gecici');
  if (!fs.existsSync(ust)) return [];
  if (!ustKokGuvenliMi(ust)) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', '_gecici'); return []; }
  let ustSt;
  try { ustSt = fs.lstatSync(ust); } catch { atlaBildir('OKUNAMADI', '_gecici'); return []; }
  if (!ustSt.isDirectory() || baglantiMi(ustSt)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', '_gecici'); return []; }
  if (duzenliDosyaDurumu(path.join(ust, '.gecici-sakla')).durum !== 'yok' ||
      duzenliDosyaDurumu(path.join(ust, '.sakla')).durum !== 'yok') {
    atlaBildir('GECICI_SAKLA', '_gecici');
    return [];
  }
  let girdiler;
  try { girdiler = fs.readdirSync(ust, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', '_gecici'); return []; }
  const out = [];
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    if (ad.startsWith('.')) continue;
    const tam = path.join(ust, ad);
    const rel = path.join('_gecici', ad);
    let st;
    try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', rel); continue; }
    if (baglantiMi(st)) { atlaBildir('BAGLANTI', rel); continue; }
    if (!st.isDirectory()) continue;

    if (ad.toLowerCase() === 'gunlukler') {
      let gDosyalar;
      try { gDosyalar = fs.readdirSync(tam, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', rel); continue; }
      for (const ge of gDosyalar) {
        const gad = typeof ge === 'string' ? ge : ge.name;
        if (!/^koc-temizlik-gunluk-.*\.txt$/i.test(gad)) continue;
        const gTam = path.join(tam, gad);
        const gRel = path.join(rel, gad);
        let gst;
        try { gst = fs.lstatSync(gTam); } catch { atlaBildir('OKUNAMADI', gRel); continue; }
        if (baglantiMi(gst) || !gst.isFile()) { atlaBildir('BAGLANTI_VEYA_DOSYA_DEGIL', gRel); continue; }
        out.push({ kok: KOK, rel: gRel, tam: gTam, dosya: true, esikMs: GUNLUK_YAS_GUN * 86400000 });
      }
      continue;
    }

    if (ad.toLowerCase() === 'testler') {
      if (!ustKokGuvenliMi(tam)) { atlaBildir('GERCEK_VERI_KORUMA', rel); continue; }
      if (duzenliDosyaDurumu(path.join(tam, '.test-sakla')).durum !== 'yok' ||
          duzenliDosyaDurumu(path.join(tam, '.sakla')).durum !== 'yok') {
        atlaBildir('TEST_SAKLA', rel);
        continue;
      }
      let altGirdiler;
      try { altGirdiler = fs.readdirSync(tam, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', rel); continue; }
      for (const altE of altGirdiler) {
        const altAd = typeof altE === 'string' ? altE : altE.name;
        if (altAd.startsWith('.')) continue;
        const altTam = path.join(tam, altAd);
        const altRel = path.join(rel, altAd);
        let altSt;
        try { altSt = fs.lstatSync(altTam); } catch { atlaBildir('OKUNAMADI', altRel); continue; }
        if (baglantiMi(altSt)) { atlaBildir('BAGLANTI', altRel); continue; }
        if (!altSt.isDirectory()) continue;
        out.push({ kok: KOK, rel: altRel, tam: altTam, dosya: false, esikMs: yasMs });
      }
      continue;
    }

    out.push({ kok: KOK, rel, tam, dosya: false, esikMs: yasMs });
  }
  return out;
}

function tempHedefleri(atlaBildir, yasMs) {
  if (process.env.KOC_TEMP_SAKLA === '1') { atlaBildir('TEMP_SAKLA_ENV', '%TEMP%'); return []; }
  if (!fs.existsSync(TEMP_KOK)) return [];
  if (!ustKokGuvenliMi(TEMP_KOK)) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', '%TEMP%'); return []; }
  let ustSt;
  try { ustSt = fs.lstatSync(TEMP_KOK); } catch { atlaBildir('OKUNAMADI', '%TEMP%'); return []; }
  if (!ustSt.isDirectory() || baglantiMi(ustSt)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', '%TEMP%'); return []; }
  let girdiler;
  try { girdiler = fs.readdirSync(TEMP_KOK, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', '%TEMP%'); return []; }
  const out = [];
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    if (!TEMP_DESENLERI.some(re => re.test(ad))) continue;
    const tam = path.join(TEMP_KOK, ad);
    const rel = path.join('%TEMP%', ad);
    let st;
    try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', rel); continue; }
    if (baglantiMi(st)) { atlaBildir('BAGLANTI', rel); continue; }
    if (!st.isDirectory() && !st.isFile()) continue;
    out.push({ kok: TEMP_KOK, rel, tam, dosya: st.isFile(), esikMs: yasMs, tempHedefi: true });
  }
  return out;
}

function dogrulanmisHarnessKlasoruMu(p) {
  if (fs.existsSync(path.join(p, 'CACHEDIR.TAG'))) return true;
  if (fs.existsSync(path.join(p, 'Cargo.toml'))) return true;
  if (fs.existsSync(path.join(p, 'verify-updater.mjs'))) return true;
  for (const aday of [
    path.join(p, 'debug', '.fingerprint'),
    path.join(p, 'release', '.fingerprint'),
    path.join(p, 'target', 'debug', '.fingerprint'),
    path.join(p, 'target', 'release', '.fingerprint')
  ]) {
    try { if (fs.statSync(aday).isDirectory()) return true; } catch {}
  }
  let girdiler;
  try { girdiler = fs.readdirSync(p, { withFileTypes: true }); } catch { return false; }
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    if (/-setup\.exe$/i.test(ad)) return true;
    if (e.isDirectory && e.isDirectory()) {
      try {
        const alt = fs.readdirSync(path.join(p, ad));
        if (alt.some(x => /-setup\.exe$/i.test(x))) return true;
      } catch {}
    }
  }
  return false;
}

function targetGorevHedefleri(atlaBildir, yasMs) {
  if (process.env.KOC_HEDEF_SAKLA === '1') { atlaBildir('HEDEF_SAKLA_ENV', 'tauri\\src-tauri\\target'); return []; }
  const derlemeSureci = aktifDerlemeSureci();
  if (derlemeSureci) { atlaBildir('AKTIF_DERLEME_SURECI', 'tauri\\src-tauri\\target', derlemeSureci); return []; }
  const hedefKok = path.join(KOK, 'tauri', 'src-tauri', 'target');
  if (!fs.existsSync(hedefKok)) return [];
  if (!ustKokGuvenliMi(hedefKok)) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', 'tauri\\src-tauri\\target'); return []; }
  let st;
  try { st = fs.lstatSync(hedefKok); } catch { atlaBildir('OKUNAMADI', 'tauri\\src-tauri\\target'); return []; }
  if (!st.isDirectory() || baglantiMi(st)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', 'tauri\\src-tauri\\target'); return []; }
  if (duzenliDosyaDurumu(path.join(hedefKok, '.hedef-sakla')).durum !== 'yok' ||
      duzenliDosyaDurumu(path.join(hedefKok, '.sakla')).durum !== 'yok') {
    atlaBildir('HEDEF_SAKLA', 'tauri\\src-tauri\\target');
    return [];
  }
  let girdiler;
  try { girdiler = fs.readdirSync(hedefKok, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', 'tauri\\src-tauri\\target'); return []; }
  const out = [];
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    if (ad.startsWith('.') || ad === 'CACHEDIR.TAG' || TARGET_ANA_KLASORLER.has(ad.toLowerCase())) continue;
    const tam = path.join(hedefKok, ad);
    const rel = path.join('tauri', 'src-tauri', 'target', ad);
    let est;
    try { est = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', rel); continue; }
    if (baglantiMi(est)) { atlaBildir('BAGLANTI', rel); continue; }
    if (!est.isDirectory()) continue;
    if (!dogrulanmisHarnessKlasoruMu(tam)) { atlaBildir('DOGRULANAMAYAN_TARGET_KLASORU', rel); continue; }
    out.push({ kok: KOK, rel, tam, dosya: false, esikMs: yasMs });
  }
  return out;
}

function korunanHedefYollari(hedefKok) {
  const korunan = new Set();
  const dDosyalari = [];
  for (const sub of ['debug', 'release']) {
    const dir = path.join(hedefKok, sub);
    if (!fs.existsSync(dir)) continue;
    let girdiler;
    try { girdiler = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of girdiler) {
      const ad = typeof e === 'string' ? e : e.name;
      if (/\.d$/i.test(ad)) dDosyalari.push(path.join(dir, ad));
    }
    const depsDir = path.join(dir, 'deps');
    if (fs.existsSync(depsDir)) {
      let depsGirdiler;
      try { depsGirdiler = fs.readdirSync(depsDir, { withFileTypes: true }); } catch { return null; }
      for (const e of depsGirdiler) {
        const ad = typeof e === 'string' ? e : e.name;
        if (/^koc[_-]market[_a-z0-9-]*\.d$/i.test(ad)) dDosyalari.push(path.join(depsDir, ad));
      }
    }
  }
  const hedefSlash = path.resolve(hedefKok).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const hedefSonEk = hedefSlash.replace(/^[a-z]:/i, '');
  for (const dYol of dDosyalari) {
    const d = duzenliDosyaDurumu(dYol);
    if (d.durum === 'hata' || d.durum === 'gecersiz') return null;
    if (d.durum !== 'tamam') continue;
    let metin;
    try { metin = fs.readFileSync(dYol, 'utf8'); } catch { return null; }
    const sep = metin.indexOf(': ');
    const sag = sep >= 0 ? metin.slice(sep + 2) : metin;
    const normSag = sag.replace(/\\\\/g, '/').replace(/\\/g, '/');
    for (const hamTok of normSag.split(/\s+/)) {
      const tok = hamTok.replace(/:+$/, '');
      if (!tok) continue;
      const alt = tok.toLowerCase();
      let goreli = null;
      if (alt.startsWith(hedefSlash + '/')) goreli = tok.slice(hedefSlash.length + 1);
      else if (hedefSonEk && alt.startsWith(hedefSonEk + '/')) goreli = tok.slice(hedefSonEk.length + 1);
      if (!goreli) continue;
      const parcalar = goreli.split('/').filter(Boolean);
      if (parcalar.length >= 3 && /^(debug|release)$/i.test(parcalar[0]) && /^build$/i.test(parcalar[1])) {
        korunan.add(norm(path.join(hedefKok, parcalar[0], 'build', parcalar[2])));
      } else if (parcalar.length >= 3 && /^(debug|release)$/i.test(parcalar[0]) && /^deps$/i.test(parcalar[1])) {
        korunan.add(norm(path.join(hedefKok, parcalar[0], 'deps', parcalar[2])));
      }
      korunan.add(norm(path.join(hedefKok, ...parcalar)));
    }
  }
  return korunan;
}

function targetOnbellekHedefleri(simdiZaman, atlaBildir, ozelYasMs) {
  if (process.env.KOC_HEDEF_SAKLA === '1') { atlaBildir('HEDEF_SAKLA_ENV', 'tauri\\src-tauri\\target'); return []; }
  const derlemeSureci = aktifDerlemeSureci();
  if (derlemeSureci) { atlaBildir('AKTIF_DERLEME_SURECI', 'tauri\\src-tauri\\target', derlemeSureci); return []; }
  const hedefKok = path.join(KOK, 'tauri', 'src-tauri', 'target');
  const relKok = 'tauri\\src-tauri\\target';
  if (!fs.existsSync(hedefKok)) return [];
  if (!ustKokGuvenliMi(hedefKok)) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', relKok); return []; }
  let hedefSt;
  try { hedefSt = fs.lstatSync(hedefKok); } catch { atlaBildir('OKUNAMADI', relKok); return []; }
  if (!hedefSt.isDirectory() || baglantiMi(hedefSt)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', relKok); return []; }
  if (!fs.existsSync(path.join(hedefKok, 'debug')) && !fs.existsSync(path.join(hedefKok, 'release'))) {
    return [];
  }
  if (duzenliDosyaDurumu(path.join(hedefKok, 'CACHEDIR.TAG')).durum !== 'tamam') {
    atlaBildir('CACHEDIR_TAG_YOK', relKok);
    return [];
  }
  if (duzenliDosyaDurumu(path.join(hedefKok, 'GERCEK-VERI-SILME.txt')).durum !== 'yok') {
    atlaBildir('GERCEK_VERI_KORUMA', relKok);
    return [];
  }
  if (duzenliDosyaDurumu(path.join(hedefKok, '.hedef-sakla')).durum !== 'yok' ||
      duzenliDosyaDurumu(path.join(hedefKok, '.sakla')).durum !== 'yok') {
    atlaBildir('HEDEF_SAKLA', relKok);
    return [];
  }

  const kilitDizinler = [
    hedefKok,
    path.join(hedefKok, 'debug'),
    path.join(hedefKok, 'release'),
    path.join(hedefKok, 'debug', 'deps'),
    path.join(hedefKok, 'debug', 'build'),
    path.join(hedefKok, 'debug', 'incremental'),
    path.join(hedefKok, 'release', 'deps'),
    path.join(hedefKok, 'release', 'build'),
    path.join(hedefKok, 'release', 'incremental')
  ];
  for (const d of kilitDizinler) {
    if (!fs.existsSync(d)) continue;
    let dSt;
    try { dSt = fs.lstatSync(d); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, d)); return []; }
    if (!dSt.isDirectory() || baglantiMi(dSt)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', path.relative(KOK, d)); return []; }
    let girdiler;
    try { girdiler = fs.readdirSync(d, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, d)); return []; }
    for (const e of girdiler) {
      const ad = typeof e === 'string' ? e : e.name;
      const kucuk = ad.toLowerCase();
      if (kucuk === 'gercek-veri-silme.txt') { atlaBildir('GERCEK_VERI_KORUMA', path.relative(KOK, d)); return []; }
      if (SAKLA_ISARETLERI.has(kucuk)) { atlaBildir('HEDEF_SAKLA', path.relative(KOK, d)); return []; }
      const tam = path.join(d, ad);
      let st;
      try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, tam)); return []; }
      if (baglantiMi(st)) { atlaBildir('BAGLANTI', path.relative(KOK, tam)); return []; }
      if (st.mtimeMs && (simdiZaman - st.mtimeMs < SON_60_DK_MS)) {
        atlaBildir('SON_60_DK_DERLEME_KILIDI', path.relative(KOK, tam));
        return [];
      }
    }
  }

  const korunanYollar = korunanHedefYollari(hedefKok);
  if (!korunanYollar) { atlaBildir('DEP_DOSYASI_OKUNAMADI', relKok); return []; }

  const adaylar = [];
  for (const havuzRel of [['debug', 'build'], ['release', 'build'], ['debug', 'incremental'], ['release', 'incremental']]) {
    const havuzYol = path.join(hedefKok, ...havuzRel);
    if (!fs.existsSync(havuzYol)) continue;
    let girdiler;
    try { girdiler = fs.readdirSync(havuzYol, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, havuzYol)); return []; }
    const varsayilanMs = (havuzRel[0] === 'debug' && havuzRel[1] === 'incremental')
      ? HEDEF_INCREMENTAL_YAS_SAAT * 3600 * 1000
      : HEDEF_GENEL_YAS_GUN * 86400000;
    const esikMs = typeof ozelYasMs === 'number' ? Math.min(varsayilanMs, ozelYasMs) : varsayilanMs;
    const gruplar = new Map();
    for (const e of girdiler) {
      const ad = typeof e === 'string' ? e : e.name;
      const m = /^([a-z0-9_-]+)-([0-9a-z]{10,})$/i.exec(ad);
      if (!m) continue;
      const tam = path.join(havuzYol, ad);
      let st;
      try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, tam)); return []; }
      if (!st.isDirectory() || baglantiMi(st)) continue;
      const o = olc(tam);
      if (o.okumaHatasi || o.baglanti) { atlaBildir('BAGLANTI_VEYA_OKUNAMADI', path.relative(KOK, tam)); return []; }
      if (o.yeni && (simdiZaman - o.yeni < SON_60_DK_MS)) { atlaBildir('SON_60_DK_DERLEME_KILIDI', path.relative(KOK, tam)); return []; }
      if (o.gercek || o.sakla) { atlaBildir(o.gercek ? 'GERCEK_VERI_KORUMA' : 'HEDEF_SAKLA', path.relative(KOK, tam)); continue; }
      const prefix = m[1].toLowerCase();
      if (!gruplar.has(prefix)) gruplar.set(prefix, []);
      gruplar.get(prefix).push({ tam, ad, yeni: o.yeni || st.mtimeMs || 0 });
    }
    for (const liste of gruplar.values()) {
      liste.sort((a, b) => (b.yeni - a.yeni) || b.ad.localeCompare(a.ad));
      liste.forEach((birim, idx) => {
        if (idx < KORUNACAK_HEDEF_HASH_SAYISI) return;
        if (korunanYollar.has(norm(birim.tam))) return;
        adaylar.push({ kok: KOK, rel: path.relative(KOK, birim.tam), tam: birim.tam, dosya: false, esikMs });
      });
    }
  }

  const depsVarsayilanMs = HEDEF_GENEL_YAS_GUN * 86400000;
  const depsEsikMs = typeof ozelYasMs === 'number' ? Math.min(depsVarsayilanMs, ozelYasMs) : depsVarsayilanMs;
  for (const havuzRel of [['debug', 'deps'], ['release', 'deps']]) {
    const havuzYol = path.join(hedefKok, ...havuzRel);
    if (!fs.existsSync(havuzYol)) continue;
    let girdiler;
    try { girdiler = fs.readdirSync(havuzYol, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, havuzYol)); return []; }
    const prefixGruplari = new Map();
    for (const e of girdiler) {
      const ad = typeof e === 'string' ? e : e.name;
      const m = /^([a-z0-9_-]+)-([0-9a-f]{12,})(?:\..+)?$/i.exec(ad);
      if (!m) continue;
      const tam = path.join(havuzYol, ad);
      let st;
      try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', path.relative(KOK, tam)); return []; }
      if (!st.isFile() || baglantiMi(st)) continue;
      if (st.mtimeMs && (simdiZaman - st.mtimeMs < SON_60_DK_MS)) {
        atlaBildir('SON_60_DK_DERLEME_KILIDI', path.relative(KOK, tam));
        return [];
      }
      const prefix = m[1].toLowerCase();
      const hash = m[2].toLowerCase();
      if (!prefixGruplari.has(prefix)) prefixGruplari.set(prefix, new Map());
      const hashHarita = prefixGruplari.get(prefix);
      if (!hashHarita.has(hash)) hashHarita.set(hash, { prefix, hash, dosyalar: [], yeni: 0, korunan: false });
      const birim = hashHarita.get(hash);
      birim.dosyalar.push(tam);
      birim.yeni = Math.max(birim.yeni, st.mtimeMs || 0);
      if (korunanYollar.has(norm(tam))) birim.korunan = true;
    }
    for (const hashHarita of prefixGruplari.values()) {
      const birimler = [...hashHarita.values()];
      birimler.sort((a, b) => (b.yeni - a.yeni) || b.hash.localeCompare(a.hash));
      birimler.forEach((birim, idx) => {
        if (idx < KORUNACAK_HEDEF_HASH_SAYISI) return;
        if (birim.korunan) return;
        for (const dYol of birim.dosyalar.sort()) {
          adaylar.push({ kok: KOK, rel: path.relative(KOK, dYol), tam: dYol, dosya: true, esikMs: depsEsikMs });
        }
      });
    }
  }
  return adaylar;
}

function distHedefleri(atlaBildir) {
  if (process.env.KOC_DIST_SAKLA === '1') { atlaBildir('DIST_SAKLA_ENV', 'dist'); return []; }
  const ust = path.join(KOK, 'dist');
  if (!fs.existsSync(ust)) return [];
  if (!ustKokGuvenliMi(ust)) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', 'dist'); return []; }
  let ustSt;
  try { ustSt = fs.lstatSync(ust); } catch { atlaBildir('OKUNAMADI', 'dist'); return []; }
  if (!ustSt.isDirectory() || baglantiMi(ustSt)) { atlaBildir('BAGLANTI_VEYA_KLASOR_DEGIL', 'dist'); return []; }
  if (duzenliDosyaDurumu(path.join(ust, '.dist-sakla')).durum !== 'yok' ||
      duzenliDosyaDurumu(path.join(ust, '.sakla')).durum !== 'yok') {
    atlaBildir('DIST_SAKLA', 'dist');
    return [];
  }
  let girdiler;
  try { girdiler = fs.readdirSync(ust, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', 'dist'); return []; }
  const kurulumlar = [];
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    const m = /^Koç Market Setup (\d+)\.(\d+)\.(\d+)\.exe$/i.exec(ad);
    if (!m) continue;
    const tam = path.join(ust, ad);
    let st;
    try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', path.join('dist', ad)); continue; }
    if (baglantiMi(st) || !st.isFile()) continue;
    kurulumlar.push({
      ad,
      tam,
      parca: [Number(m[1]), Number(m[2]), Number(m[3])]
    });
  }
  kurulumlar.sort((a, b) =>
    (b.parca[0] - a.parca[0]) || (b.parca[1] - a.parca[1]) || (b.parca[2] - a.parca[2]) || b.ad.localeCompare(a.ad)
  );
  const silinecek = kurulumlar.slice(KORUNACAK_DIST_SURUM_SAYISI).reverse();
  const out = [];
  for (const k of silinecek) {
    out.push({ kok: KOK, rel: path.join('dist', k.ad), tam: k.tam, dosya: true, esikMs: 0 });
    const blockmapAd = k.ad + '.blockmap';
    const blockmapTam = path.join(ust, blockmapAd);
    if (fs.existsSync(blockmapTam)) {
      out.push({ kok: KOK, rel: path.join('dist', blockmapAd), tam: blockmapTam, dosya: true, esikMs: 0 });
    }
  }
  return out;
}

function logHedefleri(atlaBildir) {
  let girdiler;
  try { girdiler = fs.readdirSync(KOK, { withFileTypes: true }); } catch { atlaBildir('OKUNAMADI', '.'); return []; }
  const out = [];
  for (const e of girdiler) {
    const ad = typeof e === 'string' ? e : e.name;
    if (!/^(debug\.log|npm-debug\.log.*)$/i.test(ad)) continue;
    const tam = path.join(KOK, ad);
    let st;
    try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', ad); continue; }
    if (baglantiMi(st)) { atlaBildir('BAGLANTI', ad); continue; }
    if (!st.isFile()) continue;
    out.push({ kok: KOK, rel: ad, tam, dosya: true, esikMs: 0 });
  }
  return out;
}

const arg = process.argv.slice(2);
const uygula = arg.includes('--uygula');
const yasSaatArg = arg.find(a => a.startsWith('--yas-saat='));
let ozelYasMs = null;
if (yasSaatArg) {
  const saat = Number(yasSaatArg.slice('--yas-saat='.length));
  if (!Number.isFinite(saat) || saat < 1) {
    console.error('--yas-saat=<N> en az 1 saat olmalidir.');
    process.exit(2);
  }
  ozelYasMs = saat * 3600 * 1000;
}

const secilen = (arg.find(a => !a.startsWith('--')) || '').toUpperCase().split(',').filter(Boolean);
if (!secilen.length || secilen.some(g => !GRUPLAR[g])) {
  console.log('Grup secin: ' + Object.keys(GRUPLAR).join(', '));
  process.exit(2);
}

const varsayilanYasMs = ozelYasMs !== null ? ozelYasMs : VARSAYILAN_YAS_SAAT * 3600 * 1000;
const simdi = Date.now();
const gunluk = [];
const gb = b => (b / 1073741824).toFixed(2) + ' GB';
let toplam = 0;
let silinen = 0;
let silinenBayt = 0;
let atlanan = 0;
let hata = 0;

function atlaBildir(neden, rel, detay) {
  atlanan++;
  const ek = detay ? ' (' + detay + ')' : '';
  console.log('  ATLANDI ' + neden + ': ' + rel + ek);
  gunluk.push('ATLANDI ' + neden + ' ' + rel + ek);
}

for (const g of secilen) {
  let liste = [];
  if (g === 'A') liste = geciciHedefleri(atlaBildir, varsayilanYasMs);
  else if (g === 'B') liste = tempHedefleri(atlaBildir, varsayilanYasMs);
  else if (g === 'C') liste = targetGorevHedefleri(atlaBildir, varsayilanYasMs);
  else if (g === 'D') liste = targetOnbellekHedefleri(simdi, atlaBildir, ozelYasMs);
  else if (g === 'E') liste = distHedefleri(atlaBildir);
  else if (g === 'F') liste = logHedefleri(atlaBildir);

  console.log('\n== Grup ' + g + ': ' + GRUPLAR[g].ad + ' · ' + liste.length + ' oge');
  for (const hedef of liste) {
    const { rel, tam, esikMs, tempHedefi } = hedef;
    if (!tempHedefi && korunanKokYoluMu(rel)) { atlaBildir('KORUNAN', rel); continue; }
    if (!ustKokGuvenliMi(path.dirname(tam))) { atlaBildir('UST_KOK_KORUNAN_VEYA_BAGLANTI', rel); continue; }
    if (!fs.existsSync(tam)) { console.log('  YOK: ' + rel); continue; }
    let st;
    try { st = fs.lstatSync(tam); } catch { atlaBildir('OKUNAMADI', rel); continue; }
    if (baglantiMi(st) || (!st.isDirectory() && !st.isFile())) { atlaBildir('BAGLANTI_VEYA_TUR_GECERSIZ', rel); continue; }

    const o = olc(tam);
    if (o.gercek) { atlaBildir('GERCEK_VERI_KORUMA', rel); continue; }
    if (o.sakla) { atlaBildir('SAKLA_ISARETI', rel); continue; }
    if (o.baglanti || o.okumaHatasi) { atlaBildir('BAGLANTI_VEYA_OKUNAMADI', rel); continue; }

    if (!o.yeni || (simdi - o.yeni < SON_60_DK_MS)) {
      atlaBildir('SON_60_DK_DEGISMIS', rel);
      continue;
    }
    if (esikMs && (simdi - o.yeni < esikMs)) {
      const etiket = esikMs % 86400000 === 0
        ? (esikMs / 86400000) + ' GUNDEN YENI'
        : Math.round(esikMs / 3600000) + ' SAATTEN YENI';
      console.log('  ' + etiket + ', kaliyor: ' + rel);
      continue;
    }

    toplam += o.b;
    if (!uygula || liste.length <= 200) {
      console.log('  ' + gb(o.b).padStart(9) + ' (' + o.b + ' B)  ' + String(o.n).padStart(6) + ' dosya  ' + rel);
    }
    if (!uygula) continue;

    try {
      fs.rmSync(
        tam,
        st.isFile()
          ? { force: true, maxRetries: 3, retryDelay: 200 }
          : { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }
      );
      silinen++;
      silinenBayt += o.b;
      gunluk.push('SILINDI ' + o.b + ' ' + rel);
    } catch (e) {
      hata++;
      gunluk.push('HATA ' + (e.code || 'ERR') + ' ' + rel);
      console.log('  HATA (' + (e.code || 'ERR') + '): ' + rel);
    }
  }
}

console.log(
  '\nToplam: ' + gb(toplam) + ' (' + toplam + ' bayt)' +
  (uygula
    ? ' · silinen oge: ' + silinen + ' · silinen bayt: ' + silinenBayt + ' (' + gb(silinenBayt) + ') · hata: ' + hata
    : ' · GOSTERIM — hicbir sey silinmedi') +
  ' · atlanan: ' + atlanan
);

if (uygula) {
  gunluk.push('OZET gruplar=' + secilen.join(',') + ' silinen_oge=' + silinen + ' silinen_bayt=' + silinenBayt + ' atlanan=' + atlanan + ' hata=' + hata);
  const gunlukDir = path.join(KOK, '_gecici', 'gunlukler');
  fs.mkdirSync(gunlukDir, { recursive: true });
  const damga = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let f = path.join(gunlukDir, 'koc-temizlik-gunluk-' + damga + '.txt');
  for (let ek = 1; ; ek++) {
    try {
      fs.writeFileSync(f, gunluk.join('\r\n'), { flag: 'wx' });
      break;
    } catch (err) {
      if (err && err.code === 'EEXIST' && ek < 100) {
        f = path.join(gunlukDir, 'koc-temizlik-gunluk-' + damga + '-' + ek + '.txt');
        continue;
      }
      throw err;
    }
  }
  console.log('Gunluk: ' + f);
}
