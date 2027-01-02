# Panduan pengguna

[English](user-guide.md) | **Bahasa Indonesia**

Untuk semua orang yang bekerja dengan aplikasi ini. Baca bagian yang sesuai dengan pekerjaan Anda:

- [Kasir](#menjual-dan-menerima-retur): masuk, menjual, retur, menutup laci kas
- [Manajer](#membeli-dan-mengelola-stok): pembelian, stok, dan pelanggan yang membayar belakangan
- [Pemilik](#menyiapkan-perusahaan): menyiapkan perusahaan dan mengundang orang
- [Akuntan](#uang-dan-akhir-bulan): bank, pajak, tutup bulan, dan laporan

Nama layar, kolom, dan tombol ditulis **tebal**, persis seperti di aplikasi. Jika layar Anda berbahasa Inggris, pilih **Bahasa Indonesia** di bagian atas, atau di bawah halaman masuk. Setiap orang memilih bahasa di perangkatnya sendiri. Anda tidak perlu membuat jurnal untuk penjualan, pembelian, atau stok: aplikasi membuatnya sendiri.

## Tiga aturan untuk semuanya

1. **Draf dulu, lalu posting.** Sebagian besar dokumen mulai sebagai draf. Draf masih bisa diubah dan belum memengaruhi stok atau pembukuan. **Posting** membuatnya final.
2. **Yang sudah diposting tidak berubah.** Dokumen yang sudah diposting tidak bisa diubah atau dihapus. Jika salah, pilih **Balik**, lalu masukkan lagi. Keduanya tetap terlihat.
3. **Jumlah uang.** Ketik `25000` atau `25.000`. Koma hanya untuk desimal, seperti `12,5`.

## Masuk

Buka alamat yang diberikan pemilik dan pilih **Masuk**. Simpan halaman itu sebagai bookmark supaya bisa langsung dibuka. Isi email dan kata sandi, lalu pilih **Masuk**.

- **Pertama kali:** buka tautan di email undangan. Tautan berlaku 7 hari. Buat kata sandi minimal 12 karakter, lalu pilih **Bergabung**.
- **Lupa kata sandi:** pilih **Lupa kata sandi?**. Tautan di email berlaku 1 jam.
- **Pemilik** juga memasukkan kode 6 angka dari aplikasi autentikator di ponsel. Saat penyiapan, aplikasi menampilkan kode pemulihan. Cetak kode itu atau simpan di pengelola kata sandi. Setiap kode berlaku satu kali, lewat **Kehilangan autentikator?**
- Anda tetap masuk selama 12 jam. Pilih **Keluar** di komputer yang dipakai bersama.
- Setelah masuk, Anda melihat **Ringkasan**. Yang perlu perhatian ada paling atas. Menunya berkelompok: pilih sebuah kelompok untuk membuka atau menutupnya. Di ponsel atau tablet, buka menu dengan tombol di kiri atas.

Setiap orang harus punya akun sendiri. Kalau tidak, tidak ada yang tahu laci siapa yang kurang.

### Apa yang boleh dilakukan setiap peran

| | Pemilik | Akuntan | Manajer | Kasir |
|---|---|---|---|---|
| Menjual dan menutup shift | Ya | | Ya | Shift sendiri |
| Menyiapkan retur | Ya | | Ya | Penjualan sendiri |
| Menyetujui retur, membatalkan penjualan | Ya | | Ya | |
| Barang, pelanggan, pemasok, pembelian, stok | Ya | Hanya melihat | Ya | Melihat barang |
| Mencatat pembayaran dari pelanggan | Ya | Ya | Ya | |
| Membayar pemasok | Ya | Ya | | |
| Bank, pajak, jurnal, tutup bulan, laporan | Ya | Ya | | |
| Pengguna dan pengaturan perusahaan | Ya | | | |

## Menjual dan menerima retur

### Mulai: buka shift

1. Hitung uang di laci.
2. Buka **Jual**. Pilih **Mesin kasir** dan isi **Uang di laci sekarang**.
3. Pilih **Buka shift**.

### Menjual

1. Pindai barcode, atau ketik SKU atau nama lalu pilih **Tambah**. Ubah jumlahnya di baris barang bila perlu.
2. Periksa **Total** dan pilih cara bayar di **Cara bayar**.
3. Untuk tunai, isi uang yang diberikan pelanggan di **Uang diterima**. Aplikasi menampilkan kembaliannya. Kosongkan jika uangnya pas.
4. Pilih **Selesaikan penjualan**, dan **Cetak struk** jika pelanggan ingin struk.

- **Dua cara bayar:** pilih **Bagi pembayaran** dan isi jumlah untuk masing-masing.
- **Bayar belakangan:** pilih **Jual kredit**, cari pelanggannya, lalu pilih. Aplikasi menolak penjualan yang melebihi batas kredit pelanggan. Hanya manajer dan pemilik yang bisa menambah pelanggan.
- **Muncul “Belum diketahui apakah penjualan ini tersimpan”:** koneksi terputus. **Jangan masukkan penjualan itu lagi.** Pilih **Kirim ulang**. Penjualan tidak akan tercatat dua kali.

### Salah input, atau barang dikembalikan

- **Penjualan salah dan shift Anda masih terbuka:** manajer atau pemilik membuka **Penjualan** dan memilih **Batalkan**. Kembalikan uang sesuai yang tertulis di layar. Lalu masukkan penjualan yang benar.
- **Pelanggan mengembalikan barang:** buka **Penjualan**, cari penjualannya, dan pilih **Retur**. Isi jumlah yang kembali, centang yang rusak, lalu pilih **Simpan draf**. Manajer atau pemilik kemudian memilih **Setujui** di **Retur penjualan**. Serahkan uangnya hanya setelah itu. **Struk** di retur itu mencetak struknya.

Barang rusak tidak kembali ke stok. Retur hanya bisa dibuat selama ada shift yang terbuka. Kasir hanya melihat penjualannya sendiri, jadi untuk penjualan kasir lain, mintalah bantuan manajer.

### Selesai: tutup shift

1. Di **Jual**, pilih **Tutup shift**.
2. Hitung uang di laci dan isi **Uang di laci setelah dihitung**.
3. Pilih **Tutup shift ini**. Jika belum selesai, pilih **Biarkan terbuka**.

Baru setelah itu aplikasi menampilkan jumlah yang seharusnya ada. Selisihnya otomatis diposting sebagai kas lebih atau kurang. Shift yang sudah ditutup tidak bisa dibuka lagi, jadi hitunglah dua kali.

## Membeli dan mengelola stok

### Beli sekarang, bayar belakangan

1. **Tagihan pemasok** dan pembayarannya memerlukan pemasok. Tambahkan di **Pemasok**, lengkap dengan **Tempo pembayaran (hari)**.
2. Jika Anda memesan dulu: buka **Pesanan pembelian**, tambahkan barangnya, **Simpan draf**, lalu **Setujui**. Aplikasi tidak mengirim pesanan itu; Anda yang mengirimnya.
3. Saat barang datang: pilih **Terima barang** di pesanan itu, atau buka **Penerimaan barang** jika tidak ada pesanan. Isi jumlah yang benar-benar datang, lalu **Posting**. Sekarang barangnya masuk stok.
4. Saat tagihan datang: buka **Tagihan pemasok**, pilih pemasoknya, lalu pilih penerimaan barangnya, yang diawali “Tambah GR-”. Isi **Nomor tagihan pemasok**, dan periksa harga serta pajaknya. Lalu **Simpan draf** dan **Posting**.
5. Pemilik atau akuntan membayarnya: buka **Pembayaran ke pemasok**, pilih pemasoknya, isi jumlah yang dibayar untuk setiap tagihan atau pilih **Lunas**, lalu **Simpan draf** dan **Posting**. Ini hanya mencatat pembayaran. Transfer uangnya tetap Anda lakukan sendiri di bank.

Jika sisa pesanan tidak akan datang, pilih **Tutup pesanan**.

### Beli dan langsung bayar

Misalnya di pasar: buka **Tagihan pemasok**, dan pilih “Dibayar sekarang” di **Pembayaran**. Penerimaan barang tidak diperlukan. Pemilik atau akuntan yang harus mempostingnya. Barang yang dibeli dengan cara ini tidak bisa dikembalikan lewat retur pembelian; pilih **Balik** di tagihannya.

### Mengembalikan barang ke pemasok

Pilih **Kembalikan barang** di tagihannya. Untuk barang yang belum ditagih, buka **Retur pembelian**. Jika tagihannya sudah dibayar, aplikasi menyimpan kreditnya untuk pembayaran berikutnya ke pemasok itu.

### Stok

- **Stok** menampilkan stok yang ada. **Kartu stok** menampilkan semua pergerakan suatu barang.
- **Stok opname:** isi jumlah yang benar-benar ada, untuk semua barang atau sebagian saja. Posting segera setelah menghitung. Selisihnya menjadi kerugian atau keuntungan di pembukuan.
- **Transfer gudang** memindahkan barang antargudang.
- **Peringatan** menampilkan barang yang hampir habis. Jika suatu barang punya **Pesan ulang saat sisa**, **Jumlah pesanan**, dan **Pemasok utama**, aplikasi membuat draf pesanan setiap malam. Anda tetap memeriksa dan menyetujuinya.

### Pelanggan yang membayar belakangan

Buka **Faktur** dan pilih **Terima pembayaran**. Pilih cara bayarnya di **Diterima lewat**, isi jumlah untuk setiap faktur atau pilih **Lunas**, lalu **Catat pembayaran**. Uang tunai masuk ke laci dari shift yang terbuka.

## Menyiapkan perusahaan

Lakukan sekali, sesuai urutan ini. Akuntan Anda bisa membantu di langkah 2, 3, dan 6.

1. **Buat perusahaan.** Di halaman awal, pilih **Mulai untuk usaha Anda** dan buka tautan di email. **Bahasa** menentukan nama akun awal serta bahasa email dan struk. Zona waktu, mata uang, dan jumlah desimal tidak bisa diubah lagi.
2. **Pajak.** Jika perusahaan adalah PKP, isi tanggalnya di **PKP sejak** pada layar **Kode pajak**, lalu pilih **Simpan status PKP**. Kemudian periksa kode pajaknya. Tarif tidak bisa diubah setelah ditambahkan. Jika tarifnya salah, tambahkan kode baru dan nonaktifkan yang lama. Centang **Harga sudah termasuk pajak ini** jika harga jual Anda sudah termasuk pajak.
3. **Pengaturan perusahaan.** Tentukan apakah total tunai dibulatkan, misalnya ke 100. Di **Struk**, isi alamat, nomor telepon, NPWP, dan kalimat penutup yang dilihat pelanggan. Mengubah **Bahasa** di sini mengubah bahasa email dan struk berikutnya, bukan nama akun.
4. **Toko.** Tambahkan satuan dan kategori di **Satuan dan kategori**, lalu gudang dan mesin kasir di **Gudang**. Periksa **Cara bayar**.
5. **Barang, pelanggan, pemasok.** Tambahkan satu per satu, atau banyak sekaligus lewat **Impor**. Pilih apa yang diimpor, unduh berkas kosongnya, isi, lalu simpan sebagai CSV UTF-8. Tulis angka seperti biasa di Excel Anda. Jika sebuah angka bisa berarti dua hal, misalnya 1.250, aplikasi meminta Anda menulisnya dengan lengkap. Jika satu baris salah, tidak ada yang diimpor. Impor hanya menambah; data yang sudah ada tidak berubah.
6. **Saldo awal.** Simpan dulu **Tanggal mulai pakai**, yaitu hari Anda mulai memakai aplikasi. Lalu masukkan keadaan pada hari itu:
   - setiap akun kas dan bank, sebagai entri di **Kas masuk dan keluar** dengan jenis **Saldo awal**
   - setiap faktur pelanggan dan tagihan pemasok yang belum lunas
   - pajak yang belum diselesaikan, jika Anda PKP
   - stok, dengan jumlah dan harga pokok per unit
7. **Undang orang** di **Pengguna**. Isi email, pilih perannya, lalu **Kirim undangan**. Sebaiknya ada minimal dua pemilik, agar perusahaan tetap bisa diakses jika salah satu kehilangan ponsel.
8. Minta akuntan membandingkan **Neraca saldo** dengan pembukuan lama **sebelum penjualan pertama**.

Jika seseorang berhenti bekerja, pilih **Nonaktifkan** di **Pengguna** pada hari itu juga.

**Data Anda:** di **Pengaturan perusahaan**, **Unduh semua data** memberi satu berkas berisi semuanya. Isinya termasuk data pelanggan dan karyawan, jadi simpan dengan aman.

## Uang dan akhir bulan

### Selama bulan berjalan

| Kejadian | Di mana |
|---|---|
| Sewa, listrik, gaji | **Kas masuk dan keluar**, **Beban** |
| Uang tunai disetor ke bank | **Kas masuk dan keluar**, **Pindah kas** |
| Pemilik menyetor atau mengambil uang | **Kas masuk dan keluar**, **Setoran modal pemilik** atau **Prive, diambil pemilik** |
| Pemasok mengembalikan uang | **Kas masuk dan keluar**, **Pemasok mengembalikan kredit** |
| Pelanggan tidak akan pernah membayar | **Kas masuk dan keluar**, **Piutang tak tertagih, tidak akan dibayar** |
| Penyedia kartu, e-wallet, atau QR mencairkan dana | **Pencairan** |
| Pinjaman, penyusutan, dan lainnya | **Jurnal** |

Untuk pencairan dana, centang pembayaran yang termasuk di dalamnya dan isi **Jumlah yang masuk**. Sisanya diposting aplikasi sebagai biaya.

Ambil uang dari laci hanya di antara dua shift. Selama shift berjalan, aplikasi tidak mengetahuinya, sehingga laci akan terlihat kurang.

### Setiap minggu

- **Peringatan.** “Pembukuan tidak cocok” seharusnya tidak pernah muncul. Jika muncul, segera beri tahu pengelola aplikasi.
- **Shift.** Lihat siapa yang lebih atau kurang.
- **Faktur** dan **Tagihan pemasok.** Lihat mana yang terlambat.

### Setiap bulan

1. Masukkan dan posting semua tagihan pemasok bulan itu.
2. Hitung stok, setidaknya barang yang mahal dan yang cepat laku.
3. Masukkan semua pencairan dana di **Pencairan**.
4. **Rekonsiliasi bank:** isi **Tanggal rekening koran** dan **Saldo di rekening koran**. Centang yang ada di rekening koran sampai tidak ada selisih, lalu **Simpan rekonsiliasi**. Jika bank memotong sesuatu yang tidak ada di daftar, masukkan dulu.
5. Jika PKP: buka **Penyelesaian PPN**, isi hari terakhir bulan itu, pilih **Hitung**, periksa, lalu **Selesaikan PPN**. Ini baru bisa setelah hari itu berakhir. Saat Anda membayarnya, buat entri **Setoran PPN yang sudah diselesaikan** di **Kas masuk dan keluar**. Aplikasi tidak mengirim apa pun ke kantor pajak.
6. Baca laporan di bawah, lalu tutup bulannya di **Periode**. Di bulan yang sudah ditutup, tidak ada lagi yang bisa dicatat.

Setelah Desember, lakukan hal yang sama, lalu pilih tombol **Tutup tahun** di layar **Tutup tahun**.

### Laporan

| Pertanyaan | Laporan |
|---|---|
| Apakah kita untung? | **Laba rugi** |
| Apa yang kita miliki dan berapa utang kita? | **Neraca** |
| Uangnya ke mana? | **Arus kas** |
| Siapa yang harus membayar kita? | **Piutang pelanggan** |
| Siapa yang harus kita bayar? | **Utang ke pemasok** |
| Berapa nilai stok? | **Nilai stok** |
| Apa yang laku? | **Penjualan per barang** |
| Berapa PPN-nya? | **Pajak** |
| Semuanya, untuk akuntan | **Neraca saldo**, **Buku besar**, **Jurnal** |

Pilih akun di laporan untuk melihat rinciannya. **Unduh sebagai CSV** untuk dibuka di aplikasi lembar kerja. Jika semuanya masuk ke satu kolom, pengaturan Excel Anda berbeda dengan bahasa aplikasi: ganti bahasa di bagian atas, lalu unduh lagi.

## Yang belum bisa dilakukan aplikasi

- Struk bukan faktur pajak.
- Tidak ada uang muka ke pemasok.
- Aplikasi tidak bisa dipakai tanpa internet.
- Aplikasi tidak memindahkan uang, mengirim pesanan, atau melaporkan pajak.

## Jika ada masalah

| Yang Anda lihat | Yang dilakukan |
|---|---|
| Pesan berwarna merah | Baca pesannya. Di situ tertulis apa yang harus diubah. Belum ada yang tersimpan. |
| Halaman tidak terbuka | Periksa internet di ponsel Anda. Jika orang lain juga mengalaminya, beri tahu pengelola aplikasi. Catat penjualan di kertas dan masukkan nanti. |
| “Kirim ulang” setelah penjualan | Pilih tombol itu. Jangan masukkan penjualannya lagi. |
| Stok tidak cukup, padahal barangnya ada di rak | Ada penerimaan barang yang belum dicatat, atau hitungan stoknya salah. Manajer memposting salah satunya. |
| Tanggal ditolak | Bulan itu sudah ditutup. Akuntan bisa membukanya di **Periode**. |
| Anda tidak bisa masuk lagi | Pakai **Lupa kata sandi?**. Setelah terlalu banyak percobaan, tunggu 15 menit. |
| Pemilik kehilangan ponsel dan kode pemulihan | Pemilik lain tidak bisa memperbaikinya. Hubungi pengelola aplikasi. |
