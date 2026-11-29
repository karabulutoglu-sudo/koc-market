const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'koc-temizlik.js');

function setAgeHours(targetPath, hours) {
  const time = new Date(Date.now() - hours * 3600 * 1000);
  const st = fs.lstatSync(targetPath);
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      setAgeHours(path.join(targetPath, entry), hours);
    }
  }
  fs.utimesSync(targetPath, time, time);
}

function writeAgedFile(filePath, content, hours) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  setAgeHours(filePath, hours);
}

function makeEnvWorkspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'koc-temizlik-suite-'));
  const kok = path.join(base, 'kok');
  const tempKok = path.join(base, 'temp');
  const dis = path.join(base, 'dis-gercek');
  fs.mkdirSync(kok, { recursive: true });
  fs.mkdirSync(tempKok, { recursive: true });
  fs.mkdirSync(dis, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, kok, tempKok, dis };
}

function runCleaner(args, envOverrides = {}) {
  const result = cp.spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      KOC_TEST_AKTIF_DERLEME: '0',
      ...envOverrides
    }
  });
  return result;
}

test('varsayilan dry-run modu hicbir dosya silmez', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const oldTask = path.join(kok, '_gecici', '20261101-eski-gorev');
  writeAgedFile(path.join(oldTask, 'not.txt'), 'veri', 120);
  setAgeHours(oldTask, 120);

  const res = runCleaner(['A'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /GOSTERIM — hicbir sey silinmedi/);
  assert.equal(fs.existsSync(oldTask), true);
  assert.equal(fs.existsSync(path.join(kok, '_gecici', 'gunlukler')), false);
});

test('Grup A: 3 gunden eski _gecici gorevini siler; yeni, .sakla ve GERCEK-VERI-SILME.txt isaretlileri korur', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const silinecek = path.join(kok, '_gecici', '20261101-silinecek');
  const yeni = path.join(kok, '_gecici', '20261128-yeni');
  const saklanan = path.join(kok, '_gecici', '20261101-sakla');
  const gercek = path.join(kok, '_gecici', '20261101-gercek');
  const testAltSil = path.join(kok, '_gecici', 'testler', 'eski-kosu');

  writeAgedFile(path.join(silinecek, 'a.txt'), 'x', 96);
  setAgeHours(silinecek, 96);

  writeAgedFile(path.join(yeni, 'b.txt'), 'x', 24);
  setAgeHours(yeni, 24);

  writeAgedFile(path.join(saklanan, 'c.txt'), 'x', 120);
  writeAgedFile(path.join(saklanan, '.sakla'), '', 120);
  setAgeHours(saklanan, 120);

  writeAgedFile(path.join(gercek, 'd.txt'), 'x', 120);
  writeAgedFile(path.join(gercek, 'GERCEK-VERI-SILME.txt'), 'dokunma', 120);
  setAgeHours(gercek, 120);

  writeAgedFile(path.join(testAltSil, 'e.txt'), 'x', 96);
  setAgeHours(testAltSil, 96);

  const res = runCleaner(['A', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(silinecek), false);
  assert.equal(fs.existsSync(testAltSil), false);
  assert.equal(fs.existsSync(path.join(kok, '_gecici', 'testler')), true);
  assert.equal(fs.existsSync(yeni), true);
  assert.equal(fs.existsSync(saklanan), true);
  assert.equal(fs.existsSync(gercek), true);
});

test('Grup B: %TEMP% icinde yalniz izinli koc-* ve updater desenlerini siler, yabanci klasorlere dokunmaz', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const eskiProof = path.join(tempKok, 'koc-webview-proof-abc123');
  const eskiDosya = path.join(tempKok, 'koc-sentetik-8241-test.json');
  const eskiUpdater = path.join(tempKok, 'Koç Market-2.3.1-updater-xyz');
  const yeniProof = path.join(tempKok, 'koc-webview-proof-yeni');
  const yabanci = path.join(tempKok, 'baska-uygulama-123');

  writeAgedFile(path.join(eskiProof, 'log.txt'), 'veri', 96);
  setAgeHours(eskiProof, 96);
  writeAgedFile(eskiDosya, '{}', 96);
  writeAgedFile(path.join(eskiUpdater, 'up.bin'), '123', 96);
  setAgeHours(eskiUpdater, 96);
  writeAgedFile(path.join(yeniProof, 'log.txt'), 'veri', 12);
  setAgeHours(yeniProof, 12);
  writeAgedFile(path.join(yabanci, 'onemli.txt'), 'koru', 200);
  setAgeHours(yabanci, 200);

  const res = runCleaner(['B', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(eskiProof), false);
  assert.equal(fs.existsSync(eskiDosya), false);
  assert.equal(fs.existsSync(eskiUpdater), false);
  assert.equal(fs.existsSync(yeniProof), true);
  assert.equal(fs.existsSync(yabanci), true);
});

test('Grup C: target altindaki eski harness klasorunu siler; debug/release, .hedef-sakla ve aktif derlemede korur', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const targetDir = path.join(kok, 'tauri', 'src-tauri', 'target');
  const eskiHarness = path.join(targetDir, 'eski-harness');
  const sakliHarness = path.join(targetDir, 'sakli-harness');
  const anaDebug = path.join(targetDir, 'debug');

  writeAgedFile(path.join(eskiHarness, 'Cargo.toml'), '[package]\nname="x"\n', 96);
  writeAgedFile(path.join(eskiHarness, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55', 96);
  setAgeHours(eskiHarness, 96);

  writeAgedFile(path.join(sakliHarness, 'Cargo.toml'), '[package]\nname="y"\n', 96);
  writeAgedFile(path.join(sakliHarness, '.hedef-sakla'), '', 96);
  setAgeHours(sakliHarness, 96);

  writeAgedFile(path.join(anaDebug, 'koc-market.exe'), 'exe', 200);
  setAgeHours(anaDebug, 200);

  const blocked = runCleaner(['C', '--uygula'], {
    KOC_KOK: kok,
    KOC_TEMP_KOK: tempKok,
    KOC_TEST_AKTIF_DERLEME: '1'
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.match(blocked.stdout, /AKTIF_DERLEME_SURECI/);
  assert.equal(fs.existsSync(eskiHarness), true);

  const res = runCleaner(['C', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(eskiHarness), false);
  assert.equal(fs.existsSync(sakliHarness), true);
  assert.equal(fs.existsSync(anaDebug), true);
});

test('Grup D: target debug/release icinde son 2 hash ve aktif .d bagimliligini korur, bayatlari supurur; 60 dk ve aktif derleme kilidine uyar', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const targetDir = path.join(kok, 'tauri', 'src-tauri', 'target');
  writeAgedFile(path.join(targetDir, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55', 300);

  const buildDir = path.join(targetDir, 'debug', 'build');
  const incDir = path.join(targetDir, 'debug', 'incremental');
  const depsDir = path.join(targetDir, 'debug', 'deps');

  const b1 = path.join(buildDir, 'koc_dep-aaaaaaaaaaaa1111');
  const b2 = path.join(buildDir, 'koc_dep-bbbbbbbbbbbb2222');
  const b3Eski = path.join(buildDir, 'koc_dep-cccccccccccc3333');
  const b4Dep = path.join(buildDir, 'koc_dep-dddddddddddd4444');
  writeAgedFile(path.join(b1, 'out'), '1', 200);
  setAgeHours(b1, 200);
  writeAgedFile(path.join(b2, 'out'), '2', 220);
  setAgeHours(b2, 220);
  writeAgedFile(path.join(b3Eski, 'out'), '3', 240);
  setAgeHours(b3Eski, 240);
  writeAgedFile(path.join(b4Dep, 'out'), '4', 260);
  setAgeHours(b4Dep, 260);

  const dFile = path.join(targetDir, 'debug', 'koc-market.d');
  writeAgedFile(dFile, `${path.join(targetDir, 'debug', 'koc-market.exe')}: ${path.join(b4Dep, 'out')}\n`, 200);

  const inc1 = path.join(incDir, 'koc_market-111111111111');
  const inc2 = path.join(incDir, 'koc_market-222222222222');
  const inc3Eski = path.join(incDir, 'koc_market-333333333333');
  writeAgedFile(path.join(inc1, 's.bin'), '1', 30);
  setAgeHours(inc1, 30);
  writeAgedFile(path.join(inc2, 's.bin'), '2', 35);
  setAgeHours(inc2, 35);
  writeAgedFile(path.join(inc3Eski, 's.bin'), '3', 48);
  setAgeHours(inc3Eski, 48);

  const dep1 = path.join(depsDir, 'libfoo-1111111111111111.rlib');
  const dep2 = path.join(depsDir, 'libfoo-2222222222222222.rlib');
  const dep3Eski = path.join(depsDir, 'libfoo-3333333333333333.rlib');
  writeAgedFile(dep1, '1', 200);
  writeAgedFile(dep2, '2', 220);
  writeAgedFile(dep3Eski, '3', 240);

  const activeBlocked = runCleaner(['D', '--uygula'], {
    KOC_KOK: kok,
    KOC_TEMP_KOK: tempKok,
    KOC_TEST_AKTIF_DERLEME: '1'
  });
  assert.equal(activeBlocked.status, 0, activeBlocked.stderr);
  assert.equal(fs.existsSync(b3Eski), true);

  // 60 dk kilidi testi
  const freshLock = path.join(targetDir, 'debug', 'fresh.stamp');
  fs.writeFileSync(freshLock, 'yeni');
  const lockBlocked = runCleaner(['D', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(lockBlocked.status, 0, lockBlocked.stderr);
  assert.match(lockBlocked.stdout, /SON_60_DK_DERLEME_KILIDI/);
  assert.equal(fs.existsSync(b3Eski), true);
  const time200 = new Date(Date.now() - 200 * 3600 * 1000);
  for (const d of [freshLock, path.join(targetDir, 'debug'), buildDir, incDir, depsDir, targetDir]) {
    fs.utimesSync(d, time200, time200);
  }

  const res = runCleaner(['D', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(b1), true);
  assert.equal(fs.existsSync(b2), true);
  assert.equal(fs.existsSync(b4Dep), true);
  assert.equal(fs.existsSync(b3Eski), false);
  assert.equal(fs.existsSync(inc1), true);
  assert.equal(fs.existsSync(inc2), true);
  assert.equal(fs.existsSync(inc3Eski), false);
  assert.equal(fs.existsSync(dep1), true);
  assert.equal(fs.existsSync(dep2), true);
  assert.equal(fs.existsSync(dep3Eski), false);
});

test('Grup E: dist icinde en guncel 2 semver kurulumu ve blockmap dosyasini korur, eskileri siler', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const distDir = path.join(kok, 'dist');
  const v100 = path.join(distDir, 'Koç Market Setup 1.0.0.exe');
  const v100b = path.join(distDir, 'Koç Market Setup 1.0.0.exe.blockmap');
  const v109 = path.join(distDir, 'Koç Market Setup 1.0.9.exe');
  const v1010 = path.join(distDir, 'Koç Market Setup 1.0.10.exe');
  const v110 = path.join(distDir, 'Koç Market Setup 1.1.0.exe');

  writeAgedFile(v100, 'old', 5);
  writeAgedFile(v100b, 'old-bm', 5);
  writeAgedFile(v109, 'old9', 5);
  writeAgedFile(v1010, 'keep1', 5);
  writeAgedFile(v110, 'keep2', 5);

  const res = runCleaner(['E', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(v100), false);
  assert.equal(fs.existsSync(v100b), false);
  assert.equal(fs.existsSync(v109), false);
  assert.equal(fs.existsSync(v1010), true);
  assert.equal(fs.existsSync(v110), true);
});

test('Grup F: 60 dk dan eski debug.log dosyasini siler, yeni logu korur', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const eskiLog = path.join(kok, 'debug.log');
  const yeniLog = path.join(kok, 'npm-debug.log.1');
  writeAgedFile(eskiLog, 'err', 2);
  writeAgedFile(yeniLog, 'fresh', 0.1);

  const res = runCleaner(['F', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(eskiLog), false);
  assert.equal(fs.existsSync(yeniLog), true);
});

test('Symlink/junction guvenligi: _gecici icindeki baglanti atlanir ve dis hedefe dokunulmaz', t => {
  const { kok, tempKok, dis } = makeEnvWorkspace(t);
  const disDosya = path.join(dis, 'canli-veri.db');
  writeAgedFile(disDosya, 'onemli', 200);

  const gecici = path.join(kok, '_gecici');
  fs.mkdirSync(gecici, { recursive: true });
  const linkYol = path.join(gecici, '20261101-baglanti');
  fs.symlinkSync(dis, linkYol, process.platform === 'win32' ? 'junction' : 'dir');

  const res = runCleaner(['A', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ATLANDI BAGLANTI/);
  assert.equal(fs.existsSync(linkYol), true);
  assert.equal(fs.existsSync(disDosya), true);
});

test('Korunan gizli anahtar ve kok yedek dosyalar hicbir kosulda silinmez', t => {
  const { kok, tempKok } = makeEnvWorkspace(t);
  const keyFile = path.join(kok, 'tauri', '_GIZLI_ANAHTAR', 'kocmarket-guncelleme.key');
  const yedekFile = path.join(kok, 'koc-tam-yedek-TEMIZ.json');
  const csvFile = path.join(kok, 'koc-urunler-2026-06-02_2246.csv');
  writeAgedFile(keyFile, 'SECRET', 500);
  writeAgedFile(yedekFile, '{}', 500);
  writeAgedFile(csvFile, 'a,b', 500);

  const res = runCleaner(['A,B,C,D,E,F', '--yas-saat=1', '--uygula'], { KOC_KOK: kok, KOC_TEMP_KOK: tempKok });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(keyFile), true);
  assert.equal(fs.existsSync(yedekFile), true);
  assert.equal(fs.existsSync(csvFile), true);
});
