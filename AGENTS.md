# Koç Market — Proje Kuralları

## DİSK DÜZENİ VE GEÇİCİ DOSYA KURALI (ZORUNLU)

Tam metin: [GECICI-DOSYA-KURALI.txt](scripts/GECICI-DOSYA-KURALI.txt).

- Tüm geçici deneme, test verisi, inceleme çıktısı, worktree ve ayrı Rust derlemeleri yalnız `C:\KocMarket\_gecici\<YYYYAAGG>-<görev>\` altına yazılır (`_gecici/` `.gitignore` içindedir).
- Proje köküne veya `tauri/src-tauri/target/` altına tek seferlik görev/harness klasörleri (`a204`, `*-harness`, `release-check` vb.) açılmaz.
- `%TEMP%` kullanan test ve prova betikleri koşu sonunda (`finally` / `t.after`) kendi geçici klasörünü mutlaka siler.
- `tauri/_GIZLI_ANAHTAR/`, `%APPDATA%\com.kocmarket.app\`, `%APPDATA%\koc-market\`, `koc-tam-yedek-*.json` ve `koc-urunler-*.csv` dosyalarına dokunulmaz.
- Temizlik kontrolü:
  - Önizleme (silmez): `npm run temizlik`
  - Uygulama: `npm run temizlik:uygula`
  - Günlük otomatik süpürme: `scripts/gunluk-temizlik.cmd` (her gün 08:50 + oturum açılışı).
