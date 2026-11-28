# Implementation Plan: Penambahan Tahun 2027 pada Seluruh Pilihan Dropdown Tahun Sistem

## 1. Analisis Masalah & Problem Statement
Pengguna meminta penambahan opsi **Tahun 2027** pada setiap pilihan / dropdown pemilihan tahun di seluruh aplikasi web MyAdamedia Billing. Sebagai contoh spesifik yang disertakan dalam tangkapan layar pengguna:
- Pada halaman **Manajemen Tagihan** (`http://localhost:3001/admin/billing`), modal **Generate Tagihan Bulanan** saat ini hanya menampilkan opsi hingga tahun berjalan (`2026`, `2025`, `2024`, `2023`).
- Administrator tidak dapat memilih tahun **2027** untuk meng-generate tagihan lebih awal atau menyaring data periode 2027.

### Akar Permasalahan Teknis (Root Causes):
1. **Looping Tahun Statis Berdasarkan Tahun Berjalan Tanpa Antisipasi Tahun Berikutnya**:
   - Di `views/admin/billing.ejs` (baik filter bar baris 91 maupun modal generate baris 328), looping tahun ditulis:
     `<% for(let y=new Date().getFullYear(); y>=2023; y--){ %>`
   - Karena saat ini sistem berada pada tahun 2026 (`new Date().getFullYear() === 2026`), loop tersebut hanya menghasilkan opsi `2026, 2025, 2024, 2023`.
2. **Inkonsistensi Antara Template Modul**:
   - Modul `customers.ejs` dan `psb.ejs` telah menggunakan `new Date().getFullYear() + 1`, namun `billing.ejs`, `billing_due_distribution.ejs`, dan `reports.ejs` masih menggunakan `new Date().getFullYear()`.
3. **Display Tanggal Jatuh Tempo pada Tabel Tagihan**:
   - Kolom jatuh tempo di `billing.ejs` baris 225 menggunakan `const dueYear = now.getFullYear();` alih-alih `inv.period_year`, yang berpotensi menampilkan tahun yang keliru jika tagihan periode 2027 dibuat.

---

## 2. Struktur Folder & Modul Terkait
```text
myadamedia-billing/
├── views/
│   ├── admin/
│   │   ├── billing.ejs                   # [MODIFY] Tambah 2027 pada filter bar & modal generate; perbaiki dueYear
│   │   ├── billing_due_distribution.ejs  # [MODIFY] Tambah 2027 pada filter bar distribusi jatuh tempo
│   │   ├── reports.ejs                   # [MODIFY] Tambah 2027 pada filter bar laporan keuangan
│   │   ├── customers.ejs                 # [MODIFY] Standarisasi loop tahun Math.max(getFullYear()+1, 2027)
│   │   └── psb.ejs                       # [MODIFY] Standarisasi loop tahun Math.max(getFullYear()+1, 2027)
│   └── collector/
│       └── dashboard.ejs                 # [MODIFY] Tambah opsi 2027 pada filter tahun kolektor
├── tests/
│   └── yearDropdown2027.test.js          # [NEW] Test suite verifikasi ketersediaan tahun 2027 di seluruh view
├── file md/
│   └── implementation_plan.md            # [MODIFY] Dokumen rencana implementasi ini
├── version.txt                           # [MODIFY] Bump versi ke 15.9.11
└── proses.md                             # [MODIFY] Dokumentasi riwayat perbaikan dan hasil pengujian
```

---

## 3. Desain Arsitektur & Logika Sistem

Formula dinamis yang diterapkan di seluruh view:
```ejs
<% const maxYear = Math.max(new Date().getFullYear() + 1, 2027); for(let y=maxYear; y>=2023; y--){ %>
  <option value="<%= y %>" <%= (typeof filterYear !== 'undefined' ? filterYear==y : y===new Date().getFullYear()) ? 'selected' : '' %>><%= y %></option>
<% } %>
```

**Kelebihan Formula Ini:**
1. **Pasti Memuat Tahun 2027**: Menggunakan `Math.max(..., 2027)` menjamin 2027 selalu tersedia apapun kondisi waktu server.
2. **Dinamis & Future-Proof**: Saat tahun berganti ke 2027, sistem secara otomatis akan menyediakan tahun 2028 (+1 tahun di depan) tanpa perlu modifikasi kode manual kembali.
3. **Selected State yang Tepat**:
   - Pada filter: tahun yang dipilih (`filterYear`) tetap aktif terpilih.
   - Pada modal generate: tahun berjalan (`2026`) tetap menjadi default saat modal pertama dibuka, sementara tahun `2027` berada tepat di atasnya untuk dipilih dengan 1 klik.

---

## 4. Langkah-Langkah Implementasi Lengkap
1. **Step 1: Perbarui `views/admin/billing.ejs`**:
   - Filter bar (baris 91) dan Modal Generate (baris 328) menggunakan formula `Math.max(new Date().getFullYear() + 1, 2027)`.
   - Kolom jatuh tempo (baris 225) membaca `inv.period_year || now.getFullYear()`.
2. **Step 2: Perbarui `views/admin/billing_due_distribution.ejs`**:
   - Filter bar (baris 377) menggunakan formula yang sama.
3. **Step 3: Perbarui `views/admin/reports.ejs`**:
   - Filter bar (baris 28) menggunakan formula yang sama.
4. **Step 4: Standarisasi `views/admin/customers.ejs` & `views/admin/psb.ejs`**:
   - Memastikan modal generate tagihan dan modal bayar tagihan menggunakan `Math.max(new Date().getFullYear() + 1, 2027)`.
5. **Step 5: Perbarui `views/collector/dashboard.ejs`**:
   - Filter bar tahun kolektor mencakup 2027 (`maxY = Math.max(baseY + 1, 2027)`).
6. **Step 6: Unit & Integration Testing**:
   - Menulis pengujian pada `tests/yearDropdown2027.test.js` untuk memvalidasi bahwa seluruh file view menghasilkan tag `<option value="2027">`.
   - Menjalankan seluruh test suite yang ada untuk memastikan zero-regression.
7. **Step 7: Dokumentasi & Versi**:
   - Mencatat seluruh rincian perbaikan di `proses.md`.
   - Bump versi sistem ke `15.9.11` di `version.txt`.
