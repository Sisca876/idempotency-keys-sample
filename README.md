# idempotency-keys-sample

Contoh ringkas penggunaan kunci idempotensi untuk mencegah duplikasi permintaan, misalnya saat klien mengulang permintaan pembayaran karena koneksi terputus.

## Ringkasan artikel

Kunci idempotensi adalah nilai unik yang dibuat klien untuk satu operasi dan dikirim, misalnya melalui header `Idempotency-Key`. Jika permintaan yang sama harus diulang, klien memakai kunci yang sama. Server menyimpan kunci tersebut bersama sidik jari isi permintaan dan hasil akhirnya. Dengan begitu, pengulangan tidak menjalankan operasi untuk kedua kalinya; server mengembalikan hasil yang sudah tersimpan.

Pola dasarnya:

1. Klien membuat satu kunci acak yang tidak dapat ditebak, misalnya UUID, untuk satu operasi.
2. Server memeriksa apakah kunci itu sudah pernah dipakai dalam cakupan akun dan endpoint yang sama.
3. Jika belum, server menjalankan operasi satu kali lalu menyimpan status dan responsnya.
4. Jika kunci dan isi permintaan sama, server mengembalikan respons tersimpan tanpa mengulang operasi.
5. Jika kunci sama tetapi isi permintaan berbeda, server menolak permintaan, misalnya dengan status `409 Conflict` atau `422 Unprocessable Content`.
6. Jika operasi pertama masih berjalan, server dapat meminta klien menunggu atau mencoba lagi nanti, bukan memulai operasi kedua.

Contoh header:

```http
POST /payments HTTP/1.1
Idempotency-Key: 7f3c2d10-8f6a-4d2f-9d4a-2b7c1e5a9f01
Content-Type: application/json
```

Isi permintaan contoh hanya memakai token pembayaran contoh, bukan data kartu asli:

```json
{
  "amount": 10000,
  "currency": "IDR",
  "payment_method_token": "tok_contoh_aman"
}
```

## Keamanan

- Jangan memasukkan nomor kartu, kode keamanan kartu, kata sandi, atau rahasia lain ke dalam kunci idempotensi, log, maupun repositori publik.
- Batasi kunci pada akun, endpoint, dan jangka waktu tertentu.
- Simpan sidik jari isi permintaan agar pemakaian ulang kunci untuk operasi berbeda dapat ditolak.
- Gunakan batasan unik di basis data dan transaksi agar dua permintaan bersamaan tidak sama-sama menjalankan operasi.
- Tetapkan masa berlaku kunci sesuai kebutuhan bisnis dan kebijakan retensi data.

## Bukti pengujian

Skenario berikut adalah kriteria penerimaan untuk contoh ini:

| Skenario | Permintaan | Hasil yang diharapkan |
| --- | --- | --- |
| Operasi pertama | Kunci baru dengan isi permintaan yang valid | Operasi dijalankan satu kali dan respons disimpan |
| Pengulangan identik | Kunci dan isi permintaan yang sama | Respons tersimpan dikembalikan; operasi tidak dijalankan lagi |
| Kunci dipakai ulang untuk isi berbeda | Kunci sama, nominal berbeda | Permintaan ditolak dan operasi baru tidak dijalankan |
| Permintaan bersamaan | Dua permintaan identik tiba pada saat yang sama | Hanya satu operasi yang dijalankan |
| Kunci kedaluwarsa | Kunci dipakai setelah masa berlakunya berakhir | Ditangani sesuai kebijakan retensi yang ditetapkan |

Verifikasi publikasi pada 27 Desember 2026: repositori `Sisca876/idempotency-keys-sample` dibuat sebagai repositori publik dengan README ini. Tidak ada data kartu asli atau rahasia yang diterbitkan.
