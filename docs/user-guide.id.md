# Panduan pengguna

[English](user-guide.md) | **Bahasa Indonesia**

Untuk semua orang yang bekerja dengan aplikasi ini. Baca bagian yang sesuai dengan pekerjaan Anda:

- [Kasir](#menjual-dan-menerima-retur): masuk, menjual, retur, menutup laci kas
- [Manajer](#membeli-dan-mengelola-stok): pembelian, stok, dan pelanggan yang membayar belakangan
- [Pemilik](#menyiapkan-perusahaan): menyiapkan perusahaan dan mengundang orang
- [Akuntan](#uang-dan-akhir-bulan): bank, pajak, tutup bulan, dan laporan

Aplikasi ini berbahasa Inggris. Nama layar, kolom, dan tombol ditulis **tebal**, persis seperti di aplikasi, dengan artinya bila perlu. Anda tidak perlu membuat jurnal untuk penjualan, pembelian, atau stok: aplikasi membuatnya sendiri.

## Tiga aturan untuk semuanya

1. **Draf dulu, lalu posting.** Sebagian besar dokumen mulai sebagai draf. Draf masih bisa diubah dan belum memengaruhi stok atau pembukuan. **Post** (posting) membuatnya final.
2. **Yang sudah diposting tidak berubah.** Dokumen yang sudah diposting tidak bisa diubah atau dihapus. Jika salah, pilih **Reverse** (balik), lalu masukkan lagi. Keduanya tetap terlihat.
3. **Jumlah uang.** Ketik `25000`, tanpa titik atau koma untuk ribuan. Di layar, angka itu tampil sebagai 25,000.

## Masuk

Buka alamat yang diberikan pemilik. Isi email dan kata sandi, lalu pilih **Sign in**.

- **Pertama kali:** buka tautan di email undangan. Tautan berlaku 7 hari. Buat kata sandi minimal 12 karakter, lalu pilih **Join**.
- **Lupa kata sandi:** pilih **Forgot your password?**. Tautan di email berlaku 1 jam.
- **Pemilik** juga memasukkan kode 6 angka dari aplikasi autentikator di ponsel. Saat penyiapan, aplikasi menampilkan kode pemulihan. Cetak kode itu atau simpan di pengelola kata sandi. Setiap kode berlaku satu kali, lewat **Lost your authenticator?**
- Anda tetap masuk selama 12 jam. Pilih **Sign out** di komputer yang dipakai bersama.

Setiap orang harus punya akun sendiri. Kalau tidak, tidak ada yang tahu laci siapa yang kurang.

### Apa yang boleh dilakukan setiap peran

| | Pemilik (Owner) | Akuntan (Accountant) | Manajer (Manager) | Kasir (Cashier) |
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
2. Buka **Sell**. Pilih **Register** (mesin kasir) dan isi **Cash in the drawer now** (uang di laci sekarang).
3. Pilih **Open shift**.

### Menjual

1. Pindai barcode, atau ketik SKU atau nama lalu pilih **Add**. Ubah jumlahnya di baris barang bila perlu.
2. Periksa **Total** dan pilih cara bayar di **Payment method**.
3. Untuk tunai, isi uang yang diberikan pelanggan di **Cash received**. Aplikasi menampilkan kembaliannya (Change). Kosongkan jika uangnya pas.
4. Pilih **Complete sale**, dan **Print receipt** jika pelanggan ingin struk.

- **Dua cara bayar:** pilih **Split the payment** dan isi jumlah untuk masing-masing.
- **Bayar belakangan:** pilih **Sell on credit**, cari pelanggannya, lalu pilih. Aplikasi menolak penjualan yang melebihi batas kredit pelanggan. Hanya manajer dan pemilik yang bisa menambah pelanggan.
- **Muncul “It is not known yet whether this sale was saved”** (belum diketahui apakah penjualan ini tersimpan): koneksi terputus. **Jangan masukkan penjualan itu lagi.** Pilih **Send again**. Penjualan tidak akan tercatat dua kali.

### Salah input, atau barang dikembalikan

- **Penjualan salah dan shift Anda masih terbuka:** manajer atau pemilik membuka **Sales** dan memilih **Void** (batalkan). Kembalikan uang sesuai yang tertulis di layar. Lalu masukkan penjualan yang benar.
- **Pelanggan mengembalikan barang:** buka **Sales**, cari penjualannya, dan pilih **Return**. Isi jumlah yang kembali, centang yang rusak, lalu pilih **Save draft**. Manajer atau pemilik kemudian memilih **Approve** di **Sales returns**. Serahkan uangnya hanya setelah itu. **Receipt** di retur itu mencetak struknya.

Barang rusak tidak kembali ke stok. Retur hanya bisa dibuat selama ada shift yang terbuka. Kasir hanya melihat penjualannya sendiri, jadi untuk penjualan kasir lain, mintalah bantuan manajer.

### Selesai: tutup shift

1. Di **Sell**, pilih **Close shift**.
2. Hitung uang di laci dan isi **Cash counted in the drawer**.
3. Pilih **Close this shift**. Jika belum selesai, pilih **Keep it open**.

Baru setelah itu aplikasi menampilkan jumlah yang seharusnya ada. Selisihnya otomatis diposting sebagai kas lebih atau kurang. Shift yang sudah ditutup tidak bisa dibuka lagi, jadi hitunglah dua kali.

## Membeli dan mengelola stok

### Beli sekarang, bayar belakangan

1. **Supplier bills** (tagihan pemasok) dan pembayarannya memerlukan pemasok. Tambahkan di **Suppliers**, lengkap dengan **Days to pay** (tempo pembayaran dalam hari).
2. Jika Anda memesan dulu: buka **Purchase orders**, tambahkan barangnya, **Save draft**, lalu **Approve**. Aplikasi tidak mengirim pesanan itu; Anda yang mengirimnya.
3. Saat barang datang: pilih **Receive goods** di pesanan itu, atau buka **Goods receipts** jika tidak ada pesanan. Isi jumlah yang benar-benar datang, lalu **Post**. Sekarang barangnya masuk stok.
4. Saat tagihan datang: buka **Supplier bills**, pilih pemasoknya, lalu pilih penerimaan barangnya, yang diawali “Add GR-”. Isi **Number on their bill** (nomor tagihan pemasok), dan periksa harga serta pajaknya. Lalu **Save draft** dan **Post**.
5. Pemilik atau akuntan membayarnya: buka **Supplier payments**, pilih pemasoknya, isi jumlah yang dibayar untuk setiap tagihan atau pilih **In full** (lunas), lalu **Save draft** dan **Post**. Ini hanya mencatat pembayaran. Transfer uangnya tetap Anda lakukan sendiri di bank.

Jika sisa pesanan tidak akan datang, pilih **Close order**.

### Beli dan langsung bayar

Misalnya di pasar: buka **Supplier bills**, dan pilih “Paid now” di **Payment**. Penerimaan barang tidak diperlukan. Pemilik atau akuntan yang harus mempostingnya. Barang yang dibeli dengan cara ini tidak bisa dikembalikan lewat retur pembelian; balik tagihannya dengan **Reverse**.

### Mengembalikan barang ke pemasok

Pilih **Return goods** di tagihannya. Untuk barang yang belum ditagih, buka **Purchase returns**. Jika tagihannya sudah dibayar, aplikasi menyimpan kreditnya untuk pembayaran berikutnya ke pemasok itu.

### Stok

- **Stock** menampilkan stok yang ada. **Stock card** (kartu stok) menampilkan semua pergerakan suatu barang.
- **Stock counts** (stok opname): isi jumlah yang benar-benar ada, untuk semua barang atau sebagian saja. Posting segera setelah menghitung. Selisihnya menjadi kerugian atau keuntungan di pembukuan.
- **Transfers** memindahkan barang antargudang.
- **Alerts** menampilkan barang yang hampir habis. Jika suatu barang punya **Reorder at** (batas pesan ulang), **Quantity to order** (jumlah pesanan), dan **Preferred supplier** (pemasok utama), aplikasi membuat draf pesanan setiap malam. Anda tetap memeriksa dan menyetujuinya.

### Pelanggan yang membayar belakangan

Buka **Invoices** dan pilih **Receive payment**. Pilih cara bayarnya di **Received by**, isi jumlah untuk setiap faktur atau pilih **In full**, lalu **Record payment**. Uang tunai masuk ke laci dari shift yang terbuka.

## Menyiapkan perusahaan

Lakukan sekali, sesuai urutan ini. Akuntan Anda bisa membantu di langkah 2, 3, dan 6.

1. **Buat perusahaan.** Di halaman masuk, pilih **Create a company** dan buka tautan di email. **Language** (bahasa) menentukan nama akun awal serta bahasa email dan struk. Zona waktu, mata uang, dan jumlah desimal tidak bisa diubah lagi.
2. **Pajak.** Jika perusahaan adalah PKP, isi tanggalnya di **Registered from** pada layar **Tax codes**, lalu pilih **Save registration**. Kemudian periksa kode pajaknya. Tarif tidak bisa diubah setelah ditambahkan. Jika tarifnya salah, tambahkan kode baru dan nonaktifkan yang lama. Centang **Prices include this tax** jika harga jual Anda sudah termasuk pajak.
3. **Company settings** (pengaturan perusahaan). Tentukan apakah total tunai dibulatkan, misalnya ke 100. Di **Receipts**, isi alamat, nomor telepon, NPWP, dan kalimat penutup yang dilihat pelanggan. Mengubah **Language** di sini mengubah bahasa email dan struk berikutnya, bukan nama akun.
4. **Toko.** Tambahkan satuan dan kategori di **Units and categories**, lalu gudang dan mesin kasir di **Warehouses**. Periksa **Payment methods** (cara bayar).
5. **Barang, pelanggan, pemasok.** Tambahkan satu per satu, atau banyak sekaligus lewat **Import**. Pilih apa yang diimpor, unduh berkas kosongnya, isi, lalu simpan sebagai CSV UTF-8. Tulis angka seperti biasa di Excel Anda. Jika sebuah angka bisa berarti dua hal, misalnya 1.250, aplikasi meminta Anda menulisnya dengan lengkap. Jika satu baris salah, tidak ada yang diimpor. Impor hanya menambah; data yang sudah ada tidak berubah.
6. **Opening balances** (saldo awal). Simpan dulu **Go-live date**, yaitu hari Anda mulai memakai aplikasi. Lalu masukkan keadaan pada hari itu:
   - setiap akun kas dan bank, sebagai entri di **Money entries** dengan jenis **Opening balance**
   - setiap faktur pelanggan dan tagihan pemasok yang belum lunas
   - pajak yang belum diselesaikan, jika Anda PKP
   - stok, dengan jumlah dan harga pokok per unit
7. **Undang orang** di **Users**. Isi email, pilih perannya, lalu **Send invitation**. Sebaiknya ada minimal dua pemilik, agar perusahaan tetap bisa diakses jika salah satu kehilangan ponsel.
8. Minta akuntan membandingkan **Trial balance** (neraca saldo) dengan pembukuan lama **sebelum penjualan pertama**.

Jika seseorang berhenti bekerja, pilih **Deactivate** di **Users** pada hari itu juga.

**Data Anda:** di **Company settings**, **Download all data** memberi satu berkas berisi semuanya. Isinya termasuk data pelanggan dan karyawan, jadi simpan dengan aman.

## Uang dan akhir bulan

### Selama bulan berjalan

| Kejadian | Di mana |
|---|---|
| Sewa, listrik, gaji | **Money entries**, **Expense** |
| Uang tunai disetor ke bank | **Money entries**, **Cash transfer** |
| Pemilik menyetor atau mengambil uang | **Money entries**, **Owner puts money in** atau **Owner takes money out** |
| Pemasok mengembalikan uang | **Money entries**, **Supplier pays back a credit** |
| Pelanggan tidak akan pernah membayar | **Money entries**, **Bad debt, an invoice that will not be paid** |
| Penyedia kartu, e-wallet, atau QR mencairkan dana | **Settlements** |
| Pinjaman, penyusutan, dan lainnya | **Journals** |

Untuk pencairan dana, centang pembayaran yang termasuk di dalamnya dan isi **Amount that arrived** (jumlah yang masuk). Sisanya diposting aplikasi sebagai biaya.

Ambil uang dari laci hanya di antara dua shift. Selama shift berjalan, aplikasi tidak mengetahuinya, sehingga laci akan terlihat kurang.

### Setiap minggu

- **Alerts.** “The books do not agree” (pembukuan tidak cocok) seharusnya tidak pernah muncul. Jika muncul, segera beri tahu pengelola aplikasi.
- **Shifts.** Lihat siapa yang lebih atau kurang.
- **Invoices** dan **Supplier bills.** Lihat mana yang terlambat.

### Setiap bulan

1. Masukkan dan posting semua tagihan pemasok bulan itu.
2. Hitung stok, setidaknya barang yang mahal dan yang cepat laku.
3. Masukkan semua pencairan dana di **Settlements**.
4. **Bank reconciliation** (rekonsiliasi bank): isi **Statement date** (tanggal rekening koran) dan **Balance on the statement** (saldonya). Centang yang ada di rekening koran sampai tidak ada selisih, lalu **Save reconciliation**. Jika bank memotong sesuatu yang tidak ada di daftar, masukkan dulu.
5. Jika PKP: buka **Tax settlements**, isi hari terakhir bulan itu, pilih **Work out** (hitung), periksa, lalu **Settle tax**. Ini baru bisa setelah hari itu berakhir. Saat Anda membayarnya, buat entri **Payment of settled tax** di **Money entries**. Aplikasi tidak mengirim apa pun ke kantor pajak.
6. Baca laporan di bawah, lalu tutup bulannya di **Periods**. Di bulan yang sudah ditutup, tidak ada lagi yang bisa dicatat.

Setelah Desember, lakukan hal yang sama, lalu pilih **Close year** di **Year-end**.

### Laporan

| Pertanyaan | Laporan |
|---|---|
| Apakah kita untung? | **Profit and loss** (laba rugi) |
| Apa yang kita miliki dan berapa utang kita? | **Balance sheet** (neraca) |
| Uangnya ke mana? | **Cash flow** (arus kas) |
| Siapa yang harus membayar kita? | **Customers owe** (piutang) |
| Siapa yang harus kita bayar? | **Owed to suppliers** (utang) |
| Berapa nilai stok? | **Stock value** |
| Apa yang laku? | **Sales by item** |
| Berapa PPN-nya? | **Tax** |
| Semuanya, untuk akuntan | **Trial balance** (neraca saldo), **General ledger** (buku besar), **Journal** (jurnal) |

Pilih akun di laporan untuk melihat rinciannya. **Download as CSV** untuk dibuka di aplikasi lembar kerja. Jika semuanya masuk ke satu kolom, pengaturan Excel Anda berbeda dengan bahasa aplikasi: ganti bahasa di bagian atas, lalu unduh lagi.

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
| “Send again” setelah penjualan | Pilih tombol itu. Jangan masukkan penjualannya lagi. |
| “Not enough stock” (stok tidak cukup), padahal barangnya ada di rak | Ada penerimaan barang yang belum dicatat, atau hitungan stoknya salah. Manajer memposting salah satunya. |
| Tanggal ditolak | Bulan itu sudah ditutup. Akuntan bisa membukanya di **Periods**. |
| Anda tidak bisa masuk lagi | Pakai **Forgot your password?**. Setelah terlalu banyak percobaan, tunggu 15 menit. |
| Pemilik kehilangan ponsel dan kode pemulihan | Pemilik lain tidak bisa memperbaikinya. Hubungi pengelola aplikasi. |
