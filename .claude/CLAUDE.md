# Koç Market — Claude / Ajan Kuralları

Tam metin: [GECICI-DOSYA-KURALI.txt](../scripts/GECICI-DOSYA-KURALI.txt) ve [AGENTS.md](../AGENTS.md).

- Geçici tüm dosya, inceleme kopyası, test profili, worktree ve ayrı Rust derleme hedefi yalnız `C:\KocMarket\_gecici\<YYYYAAGG>-<görev>\` altında tutulur.
- Kök dizine veya `tauri/src-tauri/target/` altına görev/harness klasörü açılmaz.
- `%TEMP%` kullanan testler iş bitiminde kendi geçici dizinini temizler (`finally` / `t.after`).
- `tauri/_GIZLI_ANAHTAR/`, `%APPDATA%\com.kocmarket.app\`, `%APPDATA%\koc-market\` ve canlı yedek dosyaları asla değiştirilmez veya silinmez.
- Önizleme için `npm run temizlik`, uygulama için `npm run temizlik:uygula` kullanılır.
