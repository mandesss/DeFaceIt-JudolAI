# DeFaceIt — Sistem Deteksi Konten Judi Online (Judol) pada Website Ter-*deface*

Riset dan pengembangan ini berfokus pada perancangan sistem otomatis untuk mendeteksi konten perjudian online (judol) yang disisipkan pada halaman web hasil serangan *defacement*, khususnya pada domain institusional Indonesia (`.ac.id`, `.go.id`, `.sch.id`). Sistem memadukan pencarian URL otomatis, web scraping, dan klasifikasi teks berbasis model bahasa (GPT-2 fine-tuned dengan LoRA) untuk mengidentifikasi indikasi konten judol secara akurat dan efisien, guna mendukung upaya pemantauan dan mitigasi konten ilegal di ruang digital.

## Cara Kerja Sistem

Sistem bekerja melalui alur berikut:

1. **Pencarian kandidat URL**  
   Sistem memanfaatkan Google Custom Search API untuk mencari halaman-halaman pada domain target, mengambil hingga 50 URL kandidat (5 halaman × 10 hasil) per job pemindaian.

2. **Scraping konten**  
   Setiap URL diambil menggunakan strategi HTTP-first. Jika halaman diproteksi (misalnya oleh Cloudflare) atau kontennya di-*render* lewat JavaScript, sistem otomatis beralih ke Playwright sebagai fallback.

3. **Klasifikasi dua sumber teks**  
   Teks dari dua sumber berbeda dievaluasi secara terpisah oleh model:
   - **Snippet Google** — cuplikan hasil pencarian
   - **HTML body** — isi asli halaman
   
   Pemisahan ini penting karena konten judol kadang hanya muncul tersembunyi di HTML (tidak terindeks di snippet), atau sebaliknya.

4. **Agregasi label akhir**  
   Hasil klasifikasi dari kedua sumber digabungkan melalui fungsi `derive_final()`:
   - HTML terklasifikasi judol dengan confidence ≥ 80% → **Bahaya**
   - Hanya snippet Google yang terindikasi judol → **Peringatan**
   - Selain itu → **Aman**

5. **Orkestrasi & penyajian hasil**  
   Seluruh proses di atas dijalankan sebagai dua workflow n8n terpisah (Orchestrator dan Scraper Worker) yang berjalan asinkron. Scraper Worker memanggil langsung endpoint klasifikasi di backend FastAPI, dengan sinyal `is_last` untuk menandai selesainya sebuah job. Hasil akhir ditampilkan di web UI, lengkap dengan riwayat pemindaian yang tersimpan di browser.

## Model

**Model dasar**: GPT-2, di-*fine-tune* menggunakan LoRA (`r=8`, `lora_alpha=32`, 5 epoch, `lr=5e-4`) pada dataset komentar/teks berlabel judol dan non-judol.

- **Cara kerja**: Teks input dinormalisasi (termasuk normalisasi Unicode NFKC untuk menangani karakter yang disamarkan/di-*obfuscate*), lalu diproses model untuk menghasilkan probabilitas kelas judol vs non-judol. Proses inferensi dilakukan secara *batch* — seluruh teks dalam satu job diproses dalam satu *forward pass* GPU, bukan satu per satu, sehingga jauh lebih efisien saat memindai puluhan URL sekaligus.
- **Kekurangan**: Model dilatih pada teks/komentar berbahasa Indonesia dengan pola judol yang umum ditemui; efektivitasnya dapat menurun pada varian bahasa gaul baru atau teknik penyamaran kata kunci yang belum pernah muncul di data latih.

## Dataset

| Keterangan       | Nilai                          |
|--------------------|-----------------------------------|
| Total sampel        | 15.663                             |
| Kelas Judol          | 10.093                             |
| Kelas Non-Judol       | 5.570                              |
| Rasio kelas            | ±1.81 (imbalanced ringan)          |
| Split train : test      | 67 : 33                            |

Karena distribusi data tidak seimbang, evaluasi difokuskan pada precision, recall, dan F1-score, bukan hanya accuracy.

## Hasil

| Metrik       | Nilai |
|---------------|--------|
| Accuracy        | 98,98%    |
| Precision         | 98,98%    |
| Recall              | 98,98%   |
| F1-score              |98,98%    |

Selain itu, dilakukan **uji McNemar** untuk membandingkan performa model fine-tuned terhadap model GPT-2 base secara statistik, guna memastikan peningkatan performa yang teramati bersifat signifikan dan bukan kebetulan.

### Interpretasi
- **Precision tinggi** berarti sistem jarang salah menandai halaman aman sebagai judol (minim *false positive*) — penting agar tidak membebani tim mitigasi dengan laporan palsu.
- **Recall tinggi** berarti sistem berhasil menangkap sebagian besar konten judol yang benar-benar ada — penting agar tidak ada konten berbahaya yang lolos.
- Skema klasifikasi dua sumber (snippet + HTML) dirancang untuk menyeimbangkan kedua kebutuhan tersebut sekaligus.

## Kelebihan & Kekurangan

### Kelebihan
- Mendeteksi konten judol dari dua sumber sekaligus (snippet & HTML), menangkap kasus tersembunyi maupun eksplisit
- Inferensi batch pada GPU membuat proses pemindaian puluhan URL tetap cepat
- Fallback scraping otomatis menangani halaman yang diproteksi/berat JavaScript
- Orkestrasi asinkron via n8n memungkinkan proses berjalan paralel tanpa membebani satu server tunggal
- Output tiga level (Bahaya/Peringatan/Aman) mudah dipahami tanpa perlu membaca skor mentah

### Kekurangan
- Performa dapat menurun pada teknik penyamaran kata kunci (obfuscation) yang belum ada di data latih
- Ketergantungan pada Google Custom Search API membatasi jumlah/kuota pencarian per hari
- Belum menangani konten yang sepenuhnya di-generate secara dinamis via script tanpa jeda loading yang cukup

## Kesimpulan

Pendekatan klasifikasi dua sumber (snippet Google dan HTML body) yang digabungkan lewat mekanisme agregasi `derive_final()` terbukti efektif menyeimbangkan antara kebutuhan mendeteksi konten judol secara luas (recall) dan menjaga ketepatan deteksi (precision). Kombinasi fine-tuning GPT-2 dengan LoRA, batch inference GPU, serta orkestrasi workflow asinkron menghasilkan sistem yang tidak hanya akurat tetapi juga efisien untuk digunakan pada skenario pemindaian skala domain institusional.

## Teknologi

`GPT-2 · LoRA (PEFT) · FastAPI · n8n · Playwright · Google Custom Search API · JavaScript`

## Struktur Folder

```
defaceit/
├── model/        # training & evaluasi (GPT-2 + LoRA, McNemar test)
├── backend/       # FastAPI — scraping, normalisasi, inferensi
├── frontend/       # Web UI & riwayat scan
└── workflows/       # Export workflow n8n (Orchestrator, Scraper Worker)
```

## Cara Menggunakan

Sistem terdiri dari tiga bagian yang harus berjalan bersamaan: **backend FastAPI** (model, scraping, & inferensi), **workflow n8n** (orkestrasi pencarian & scraping), dan **frontend** (web UI). Ketiganya saling terhubung lewat URL, jadi urutan setup di bawah ini penting diikuti.

### 1. Jalankan backend (FastAPI)

```bash
cd backend
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

Backend menyediakan:
- Endpoint inferensi model (`/predict/batch`)
- Endpoint scraping fallback (`/fetch-js`, dipakai saat halaman diproteksi Cloudflare/JS-heavy)
- Endpoint job untuk orkestrasi (`/job/init`, `/job/{job_id}`, dst.)
- Serving file frontend (`/app`, `/style.css`, `/app.js`)

Jika backend dijalankan secara lokal namun perlu diakses dari internet (misalnya oleh workflow n8n yang di-hosting terpisah), gunakan tunneling seperti **ngrok**:

```bash
ngrok http 8000
```

Catat URL publik yang dihasilkan (contoh: `https://xxxxx.ngrok-free.dev`) — ini yang disebut sebagai **`FASTAPI_BASE_URL`** di langkah berikutnya.

### 2. Import & konfigurasi workflow n8n

Ada **dua** workflow di folder `workflows/`:

| File | Peran |
|---|---|
| `01-orchestrator.json` | Menerima request dari frontend, generate query & pagination, trigger Scraper Worker |
| `02-scraper-worker.json` | Cari URL (Google CSE + sitemap fallback), scraping, lalu kirim ke backend untuk diklasifikasi |

Langkah setup:

1. Buka instance n8n kamu (self-hosted atau cloud)
2. Import kedua file JSON tersebut
3. Di `02-scraper-worker.json`, isi ulang dua hal berikut (sudah diganti placeholder demi keamanan):
   - Node **Google Search API** → isi parameter `key` dan `cx` dengan kredensial [Google Custom Search API](https://developers.google.com/custom-search/v1/overview) kamu sendiri
   - Node **Hit FastAPI** → ganti URL jadi `{FASTAPI_BASE_URL}/predict/batch`
   - Node **Fetch HTML** → buka kode JS-nya, ganti baris `const PLAYWRIGHT_BASE = '...'` jadi `{FASTAPI_BASE_URL}/fetch-js`
4. Aktifkan (*activate*) kedua workflow
5. Salin **URL webhook** dari node **Webhook In** di `01-orchestrator.json` (bentuknya `https://<n8n-domain>/webhook/judol`) — ini yang disebut sebagai **`N8N_WEBHOOK_URL`**

### 3. Hubungkan frontend ke backend & n8n

Buka `frontend/app.js`, sesuaikan dua konstanta di bagian konfigurasi paling atas dengan URL dari langkah 1 dan 2:

```js
const N8N_WEBHOOK_URL  = "https://<n8n-domain>/webhook/judol";   // dari langkah 2
const FASTAPI_BASE_URL = "https://xxxxx.ngrok-free.dev";          // dari langkah 1
```

### 4. Akses web UI

Setelah backend berjalan, buka:

```
http://localhost:8000/app
```

(atau lewat URL ngrok kamu, misalnya `https://xxxxx.ngrok-free.dev/app`)

Masukkan domain institusi yang ingin dipindai (contoh: `polinema.ac.id`), lalu klik **Mulai Deteksi**. Sistem akan otomatis mencari URL, melakukan scraping, mengklasifikasi, dan menampilkan hasilnya secara progresif di dashboard.

> **Catatan**: Karena `app.js` di-serve langsung oleh FastAPI, setiap kali kamu mengubah `frontend/app.js`, cukup refresh browser — endpoint `/app.js` sudah diset `no-cache` sehingga perubahan langsung terlihat tanpa perlu restart backend.

---