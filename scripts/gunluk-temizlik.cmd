@echo off
rem Koc Market gunluk temizligi: _gecici 3+ gun (A), TEMP art?klar? 3+ gun (B), target gorev/harness klasorleri (C), target debug/release bayat hash art?klar? (D), dist eski kurulumlari (E) ve kok gecici loglar (F).
rem Aktif cargo/rustc/rustdoc sureci veya son 60 dakikada degismis klasorlerde kilit devreye girer. Sonuc: C:\KocMarket\_gecici\son-temizlik.txt
if not exist "C:\KocMarket\_gecici" mkdir "C:\KocMarket\_gecici" 2>nul
node "C:\KocMarket\scripts\koc-temizlik.js" A,B,C,D,E,F --uygula > "C:\KocMarket\_gecici\son-temizlik.txt" 2>&1
