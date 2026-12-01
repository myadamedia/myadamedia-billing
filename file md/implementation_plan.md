# Implementation Plan: Perbaikan Koneksi WhatsApp Baileys (Fix Error 405 Connection Failure)

## 1. Analisis Masalah & Problem Statement
Saat dilakukan pengujian koneksi WhatsApp Baileys (`@whiskeysockets/baileys` `7.0.0-rc13`) ke server WhatsApp Web pada `2026-12-01`, ditemukan bahwa:
1. `services/whatsappBot.mjs` memanggil `fetchLatestBaileysVersion()` yang mengembalikan versi bawaan Baileys `[2, 3000, 1043857760]`.
2. Server WhatsApp menolak handshake dengan error **`405 Connection Failure` (`{"reason":"405","location":"vll"}`)**, sehingga QR code tidak pernah muncul.
3. Ketika diuji menggunakan `fetchLatestWaWebVersion({})`, server WhatsApp mengembalikan versi aktif `[2, 3000, 1056643362]` dan handshake berhasil menghasilkan QR code (`QR_RECEIVED_OK`).

---

## 2. Struktur Folder & Modul Terkait
```text
myadamedia-billing/
├── services/
│   └── whatsappBot.mjs                  # [MODIFY] Tambah resolveBaileysWaVersion() & gunakan fetchLatestWaWebVersion
├── tests/
│   ├── whatsappBaileysVersion.test.js   # [NEW] Unit test resolusi versi WA Web & fallback
│   └── whatsappBotAdmin.test.js         # [EXISTING] Regresi WhatsApp Bot
├── file md/
│   └── implementation_plan.md           # [MODIFY] Rencana implementasi ini
├── version.txt                          # [MODIFY] Bump versi ke 15.9.12
└── proses.md                            # [MODIFY] Dokumentasi perubahan
```

---

## 3. Desain Arsitektur & Logika Sistem
- Menambahkan helper `resolveBaileysWaVersion({ fetchWaWeb, fetchFallback, log })` di `services/whatsappBot.mjs`.
- Prioritas utama: memanggil `fetchLatestWaWebVersion({})` dan memvalidasi bahwa `version` adalah array 3 elemen tanpa `error`.
- Fallback otomatis: jika `fetchLatestWaWebVersion` gagal (network timeout / error HTTP / format tidak valid), sistem otomatis melakukan fallback ke `fetchLatestBaileysVersion()` agar aplikasi tidak crash saat offline/terbatas.
