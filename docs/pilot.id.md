# Uji coba: satu toko, satu minggu

[English](pilot.md) | **Bahasa Indonesia**

Sebelum toko lain ikut, satu toko sungguhan memakai aplikasi ini selama seminggu dan seorang akuntan memeriksa pembukuannya. Aplikasi siap untuk toko lain setelah akuntan menandatangani [lembar di bagian akhir](#tanda-tangan).

Ada tiga orang yang terlibat: **pengelola aplikasi**, yang mengurus server, **pemilik toko**, dan **akuntan**.

## 1. Sebelum minggu uji coba

| | Siapa | Selesai |
|---|---|---|
| Server disiapkan dengan [panduan pengelola](runbook.md) (bahasa Inggris), dan rilisnya sudah disetujui | Pengelola | |
| Cadangan data dipulihkan di server itu, dan berhasil | Pengelola | |
| Email percobaan dan peringatan dari layanan pemantau luar sudah diterima | Pengelola | |
| Penjualan, struk cetak, dan pemindai barcode berfungsi di mesin kasir toko | Pemilik | |
| Minggu latihan di bawah sudah dikerjakan, dan semua angkanya cocok | Akuntan | |
| Akuntan setuju dengan daftar akun, kode pajak, dan pengaturan PPN | Akuntan | |
| Setiap orang punya akun sendiri dan sudah membaca bagiannya di [panduan pengguna](user-guide.id.md) | Pemilik | |

Pilih minggu yang berakhir pada hari terakhir suatu bulan. PPN suatu bulan baru bisa diselesaikan setelah bulan itu berakhir, dan kesalahan biasanya terlihat saat akhir bulan pertama.

## 2. Minggu latihan

Sekitar satu jam, di perusahaan baru bernama “Latihan”, jangan di perusahaan toko. Semuanya bisa dikerjakan dalam satu hari. Pilih Bahasa Indonesia sebagai bahasa perusahaan, agar nama akunnya sama dengan di bawah. Pakai jumlah yang persis sama, dengan urutan ini. Kalau tidak, angka di bagian akhir akan berbeda. Semua harga jual sudah termasuk pajak.

**Persiapan**

- Daftarkan perusahaan sebagai PKP mulai hari ini. Tambahkan kode pajak “PPN 12%”: tarif 12, 11/12 dari harga, harga sudah termasuk pajak ini.
- Barang, keduanya dengan kode pajak itu: KOPI “Kopi” 33.300 dan TEH “Teh” 11.100.
- Pemasok S-1 “PT Jaya”, tempo 30 hari. Pelanggan C-1 “Bu Sari”, tempo 14 hari, batas kredit 1.000.000.
- Tanggal mulai pakai hari ini. Saldo awal: kas 2.000.000, bank 10.000.000, piutang Bu Sari 300.000, utang ke PT Jaya 800.000. Stok: 50 Kopi dengan harga pokok 20.000 dan 100 Teh dengan harga pokok 5.000.

**Lalu**

| Hari | Masukkan | Yang seharusnya ditampilkan |
|---|---|---|
| 1 | Buka shift dengan 2.000.000 | |
| | Jual 10 Kopi dan 20 Teh tunai, uang diterima 600.000 | Total Rp555.000, kembalian Rp45.000 |
| | Jual 5 Kopi dengan QRIS | Total Rp166.500 |
| | Tutup shift, hasil hitungan 2.555.000 | Tidak ada selisih |
| 2 | Penerimaan barang dari PT Jaya: 35 Kopi dengan harga 22.000 | |
| | Tagihan pemasok untuk barang itu, nomor F-100, dengan PPN 12% yang dikreditkan | Total 854.700 |
| 3 | Buka shift dengan 2.555.000 | |
| | Jual 10 Kopi secara kredit ke Bu Sari | Utangnya 333.000 |
| | Terima retur 1 Teh dari penjualan pertama, tidak rusak, lalu setujui | Uang kembali 11.100 |
| | Tutup shift, hasil hitungan 2.543.900 | Tidak ada selisih |
| 4 | Bu Sari membayar utang lama 300.000 lewat transfer bank | |
| | Bayar utang lama 800.000 ke PT Jaya lewat transfer bank | |
| | Catat pencairan penjualan QRIS, yang masuk 165.000 | Biaya 1.500 |
| 5 | Beban: listrik 150.000, dari kas | |
| | Pindah kas: 500.000 dari kas ke bank | |
| 6 | Buka shift dengan 1.893.900 | |
| | Jual 30 Teh tunai, dengan uang pas | Total Rp333.000 |
| | Tutup shift, hasil hitungan 2.224.900 | Kurang 2.000 |
| 7 | Stok opname: 59 Kopi | |
| | Pemilik mengambil 200.000 dari bank | |
| | Rekonsiliasi bank dengan saldo rekening koran 9.965.000, semuanya dicentang | Tidak ada selisih |

**Neraca saldo di akhir**

| Akun | Debit | Kredit |
|---|---:|---:|
| 1100 Kas | 2.224.900 | |
| 1110 Bank | 9.965.000 | |
| 1200 Piutang Usaha | 333.000 | |
| 1300 Persediaan Barang Dagang | 1.494.000 | |
| 1400 PPN Masukan | 84.700 | |
| 2100 Utang Usaha | | 854.700 |
| 2200 PPN Keluaran | | 136.400 |
| 3150 Prive | 200.000 | |
| 3900 Ekuitas Saldo Awal | | 13.000.000 |
| 4100 Penjualan | | 1.250.000 |
| 4200 Retur Penjualan | 10.000 | |
| 5100 Harga Pokok Penjualan | 755.000 | |
| 5300 Selisih Persediaan | 21.000 | |
| 6100 Beban Operasional | 150.000 | |
| 6900 Beban Biaya Pembayaran | 1.500 | |
| 6980 Selisih Kas | 2.000 | |
| **Total** | **15.241.100** | **15.241.100** |

Periksa juga: laba kotor 464.000 dan laba bersih 310.500; total aset 14.101.600; 59 Kopi dengan harga pokok 21.000 dan 51 Teh dengan harga pokok 5.000; pajak keluaran dikurangi pajak masukan 51.700.

Harga pokok Kopi menjadi 21.000 setelah hari ke-2, karena masih ada 35 dengan harga pokok 20.000 dan datang 35 lagi dengan harga 22.000.

## 3. Minggu yang sebenarnya

**Tetap jalankan pembukuan cara lama selama minggu itu.** Itulah pembanding untuk aplikasi, dan cadangan bagi toko jika ada masalah.

**Malam sebelumnya:** masukkan saldo awal. Akuntan membandingkan neraca saldo dengan pembukuan lama sebelum penjualan pertama.

**Setiap hari**

| | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| Setiap mesin kasir dibuka dan ditutup dengan uang yang dihitung | | | | | | | |
| Kas lebih atau kurang, dengan alasannya | | | | | | | |
| Total penjualan sama dengan pembukuan lama | | | | | | | |
| Tidak ada apa pun tentang pembukuan di **Peringatan** | | | | | | | |
| Yang salah atau terlalu lama sudah dicatat | | | | | | | |

**Setidaknya sekali dalam minggu itu**, sungguhan jika memang terjadi: penjualan dengan QRIS atau kartu dan pencairannya, penjualan kredit dan pembayarannya, retur, pembatalan penjualan, penerimaan barang dengan tagihannya, pembayaran ke pemasok, beban, dan setoran uang tunai ke bank. Yang tidak terjadi ditandai sebagai belum dicoba di lembar akhir.

**Pada malam terakhir:** hitung semua stok.

**Berhenti, kembali ke cara lama, dan hubungi pengelola aplikasi jika** pembukuan tidak cocok, ada penjualan yang hilang atau tercatat dua kali, seseorang melihat data perusahaan lain, atau toko tidak bisa berjualan lebih dari satu jam.

## 4. Yang diperiksa akuntan

Setelah minggu itu, dan setelah PPN bulan itu diselesaikan jika toko adalah PKP:

| Bandingkan | Dengan |
|---|---|
| Neraca saldo | Pembukuan lama. Jelaskan setiap selisih |
| Kas | Uang yang dihitung di semua laci dan brankas |
| Bank | Rekening koran, lewat **Rekonsiliasi bank** |
| Dana Belum Cair | Pencairan yang masih dalam perjalanan |
| Piutang Usaha | **Piutang pelanggan**, dan jawaban dua pelanggan tentang utangnya |
| Utang Usaha | **Utang ke pemasok**, dan tagihan kertas |
| Persediaan Barang Dagang | **Nilai stok**, dan hasil stok opname |
| PPN Keluaran dan PPN Masukan | **Pajak**, dan faktur pajak |
| Sepuluh penjualan, tiga tagihan, dan setiap pembalikan | Entrinya di **Jurnal** |

## Tanda tangan

| | Ya, tidak, atau belum dicoba | Catatan |
|---|---|---|
| Saldo awal cocok dengan pembukuan lama | | |
| Neraca saldo cocok, atau setiap selisih sudah dijelaskan | | |
| Kas, bank, pelanggan, pemasok, dan stok cocok | | |
| Pajak penjualan dan pembelian benar | | |
| Retur, pembatalan, dan perbaikan bisa ditelusuri | | |
| Bulannya bisa ditutup | | |
| Laporannya cukup untuk pelaporan pajak dan untuk pemilik | | |

Selisih yang tersisa, dan apa yang akan dilakukan:

&nbsp;

**Saya sudah memeriksa pembukuan minggu ini, dan pembukuannya dapat diandalkan:** ya / tidak / ya, jika hal-hal di atas diselesaikan

| | Nama | Tanggal | Tanda tangan |
|---|---|---|---|
| Akuntan | | | |
| Pemilik toko | | | |
| Pengelola aplikasi | | | |
