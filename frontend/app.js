/* ── DeFaceIt — frontend/app.js ──────────────────────────
 *
 *  Logic utama web UI: input domain, polling hasil scan dari
 *  backend (FastAPI), render tabel hasil, dan riwayat (localStorage).
 *
 *  Alur:
 *  1. User masukkan domain       → detectSingle()
 *  2. Generate job_id di frontend, lalu POST /job/init ke backend
 *  3. Trigger workflow n8n (fire and forget) dengan { url, job_id }
 *  4. Polling GET /job/{job_id} tiap POLL_INTERVAL ms
 *  5. Setiap ada hasil baru      → append baris ke tabel
 *  6. Polling berhenti saat status === "done" → tampilkan done-banner
 * ────────────────────────────────────────────────────────── */

/* ── Konfigurasi ─────────────────────────────────────────── */
const N8N_WEBHOOK_URL  = "https://<n8n-domain>/webhook/<path>";  // ganti dengan URL webhook n8n Anda
const FASTAPI_BASE_URL = "https://xxxxx.ngrok-free.dev";  // ganti dengan URL backend FastAPI Anda
const POLL_INTERVAL    = 2000;           // polling tiap 2 detik
const POLL_TIMEOUT     = 15 * 60 * 1000; // batas maksimal polling: 15 menit
const MAX_PAGES        = 5;              // batas maksimal halaman n8n
let   totalPages       = MAX_PAGES;      // diperbarui dinamis dari response server

/* Label mapping */
const LABEL_MAP = {
  danger:  { text: "BAHAYA",      cls: "badge-danger"  },
  warning: { text: "PERINGATAN",  cls: "badge-warning" },
  safe:    { text: "AMAN",        cls: "badge-safe"    },
  blocked: { text: "GAGAL AKSES", cls: "badge-blocked" },
  error:   { text: "ERROR",       cls: "badge-blocked" },
};

/* ── State polling ───────────────────────────────────────── */
let pollTimer      = null;
let pollStartTime  = null;
let renderedCount  = 0;
let currentDomain  = "";
let currentJobId   = "";
let activeFilter   = "all";
let currentPage    = 1;
const PAGE_SIZE    = 10;
let viewingHistory = false;
let isScanning     = false;
let activeJobRows  = [];   /* data URL scan aktif dari server */
let activePagesDone = 0;   /* pages_done terakhir dari server */

/* ── Helpers ─────────────────────────────────────────────── */
function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function truncate(str, n) {
  return str.length > n ? str.slice(0, n) + "\u2026" : str;
}

function generateJobId() {
  return "job_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
}

function normalizeDomain(raw) {
  var s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//i, "");
  s = s.replace(/^www\./i, "");
  s = s.split("/")[0];
  return s;
}

/* Domain yang didukung CSE */
var ALLOWED_TLDS = [".go.id", ".ac.id", ".sch.id", ".or.id", ".desa.id"];

function isAllowedDomain(domain) {
  return ALLOWED_TLDS.some(function(tld) {
    return domain === tld.slice(1) || domain.endsWith(tld);
  });
}

/* ── Screen switcher ─────────────────────────────────────── */
function showScreen(id) {
  document.querySelectorAll(".screen").forEach(function(el) {
    el.classList.remove("active");
  });
  document.getElementById(id).classList.add("active");
}

/* ── Toast ───────────────────────────────────────────────── */
var toastTimer;
function showToast(msg, isError) {
  var el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function() { el.classList.remove("show"); }, 3500);
}

/* ── Go home ─────────────────────────────────────────────── */
function goHome() {
  if (isScanning) {
    viewingHistory = false;
    showScreen("screen-landing");
    setNavActive("scan");
    return;
  }
  stopPolling();
  viewingHistory = false;
  showScreen("screen-landing");
  setNavActive("scan");

  var btn = document.getElementById("btn-detect");
  if (btn) btn.disabled = false;

  document.getElementById("results-body").innerHTML = "";
  resetCounters();

  // Tandai semua entry riwayat berstatus "processing" jadi "done"
  try {
    var hist = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    var changed = false;
    hist = hist.map(function(e) {
      if (e.status === "processing") {
        changed = true;
        return Object.assign({}, e, { status: "done" });
      }
      return e;
    });
    if (changed) localStorage.setItem(HISTORY_KEY, JSON.stringify(hist));
  } catch(e) { /* ignore */ }
}

/* ── Nav helpers ─────────────────────────────────────────── */
function setNavActive(key) {
  var scan    = document.getElementById("nav-scan");
  var history = document.getElementById("nav-history");
  if (scan)    scan.classList.toggle("active", key === "scan");
  if (history) history.classList.toggle("active", key === "history");
}

function setNavDisabled(disabled) {
  var scan = document.getElementById("nav-scan");
  if (scan) {
    scan.disabled = disabled;
    scan.classList.toggle("nav-btn-disabled", disabled);
  }
}

function navScan() {
  if (isScanning) {
    goToActiveResults();
    return;
  }
  viewingHistory = false;
  goHome();
}

function navHistory() {
  openHistory();
  setNavActive("history");
}

/* ── Reset state ─────────────────────────────────────────── */
function resetCounters() {
  renderedCount = 0;
  activeFilter  = "all";
  currentPage   = 1;
  document.getElementById("res-total").textContent   = "0";
  document.getElementById("res-danger").textContent  = "0";
  document.getElementById("res-warning").textContent = "0";
  document.getElementById("res-safe").textContent    = "0";
  document.getElementById("res-blocked").textContent = "0";
  updateFilterCounts();
}

/* ── Filter bar ──────────────────────────────────────────── */
function setFilter(label, btnEl) {
  activeFilter = label;
  currentPage  = 1;
  document.querySelectorAll(".filter-btn").forEach(function(b) {
    b.classList.remove("active");
  });
  if (btnEl) btnEl.classList.add("active");
  renderPage();
}

function updateFilterCounts() {
  var counts = { all: 0, danger: 0, warning: 0, safe: 0, blocked: 0 };
  document.querySelectorAll("#results-body tr[data-label]").forEach(function(tr) {
    var lbl = tr.dataset.label;
    counts.all++;
    if (counts[lbl] !== undefined) counts[lbl]++;
    else counts.blocked++;
  });
  ["all","danger","warning","safe","blocked"].forEach(function(k) {
    var el = document.getElementById("fc-" + k);
    if (el) el.textContent = counts[k];
  });
}

/* ── Pagination ──────────────────────────────────────────── */
function getVisibleRows() {
  return Array.from(document.querySelectorAll("#results-body tr[data-label]")).filter(function(tr) {
    return activeFilter === "all" || tr.dataset.label === activeFilter;
  });
}

function renderPage() {
  var rows       = getVisibleRows();
  var totalRows  = rows.length;
  var totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;

  var start = (currentPage - 1) * PAGE_SIZE;
  var end   = start + PAGE_SIZE;

  var oldEmpty = document.getElementById("tbl-empty-state");
  if (oldEmpty) oldEmpty.remove();

  document.querySelectorAll("#results-body tr[data-label]").forEach(function(tr) {
    tr.style.display = "none";
  });
  rows.forEach(function(tr, i) {
    tr.style.display = (i >= start && i < end) ? "" : "none";
  });

  if (totalRows === 0 && (!isScanning || viewingHistory)) {
    var allDataRows = document.querySelectorAll("#results-body tr[data-label]").length;
    var tbody = document.getElementById("results-body");

    var tr = document.createElement("tr");
    tr.id  = "tbl-empty-state";
    var td = document.createElement("td");
    td.colSpan = 4;
    td.style.cssText = "padding:56px 24px;text-align:center;";

    var msg, sub, btnHtml;
    if (activeFilter !== "all") {
      msg     = "Tidak ada hasil untuk filter ini";
      sub     = "Coba pilih kategori lain atau tampilkan semua hasil.";
      btnHtml = '<button onclick="setFilter(\'all\')" style="margin-top:16px;padding:8px 20px;border-radius:8px;border:1.5px solid var(--accent,#3b82f6);background:transparent;color:var(--accent,#3b82f6);cursor:pointer;font-size:.85rem;font-weight:600;">Tampilkan Semua</button>';
    } else if (allDataRows === 0) {
      msg     = "Tidak ada URL yang berhasil dianalisis";
      sub     = "Kemungkinan domain tidak dapat diakses, tidak ditemukan di Google, atau semua halaman gagal diambil.";
      btnHtml = '<button onclick="goHome()" style="margin-top:16px;padding:8px 20px;border-radius:8px;border:none;background:var(--accent,#3b82f6);color:#fff;cursor:pointer;font-size:.85rem;font-weight:600;">Coba Domain Lain</button>';
    } else {
      msg     = "Semua URL tersembunyi";
      sub     = "";
      btnHtml = "";
    }

    td.innerHTML =
      '<div style="display:flex;flex-direction:column;align-items:center;gap:8px;">' +
        '<div style="font-weight:700;font-size:.95rem;color:var(--fg,#111);">' + msg + '</div>' +
        (sub ? '<div style="font-size:.82rem;color:var(--muted,#6b7280);max-width:400px;line-height:1.5;">' + sub + '</div>' : '') +
        btnHtml +
      '</div>';

    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  renderPagination(totalRows, totalPages);
}

function renderPagination(totalRows, totalPages) {
  var container = document.getElementById("pagination-bar");
  if (!container) return;

  if (totalPages <= 1) {
    container.innerHTML = "";
    return;
  }

  var html = '<div class="pg-info">Halaman ' + currentPage + ' dari ' + totalPages +
             ' &nbsp;·&nbsp; ' + totalRows + ' baris</div><div class="pg-btns">';

  html += '<button class="pg-btn" onclick="goPage(' + (currentPage - 1) + ')"' +
          (currentPage === 1 ? ' disabled' : '') + '>&#8592;</button>';

  var pages = buildPageRange(currentPage, totalPages);
  pages.forEach(function(p) {
    if (p === "…") {
      html += '<span class="pg-ellipsis">…</span>';
    } else {
      html += '<button class="pg-btn' + (p === currentPage ? ' active' : '') +
              '" onclick="goPage(' + p + ')">' + p + '</button>';
    }
  });

  html += '<button class="pg-btn" onclick="goPage(' + (currentPage + 1) + ')"' +
          (currentPage === totalPages ? ' disabled' : '') + '>&#8594;</button>';

  html += '</div>';
  container.innerHTML = html;
}

function buildPageRange(cur, total) {
  if (total <= 7) {
    var arr = [];
    for (var i = 1; i <= total; i++) arr.push(i);
    return arr;
  }
  var pages = [1];
  if (cur > 3) pages.push("…");
  var lo = Math.max(2, cur - 1);
  var hi = Math.min(total - 1, cur + 1);
  for (var p = lo; p <= hi; p++) pages.push(p);
  if (cur < total - 2) pages.push("…");
  pages.push(total);
  return pages;
}

function goPage(n) {
  var rows       = getVisibleRows();
  var totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (n < 1 || n > totalPages) return;
  currentPage = n;
  renderPage();
  document.querySelector(".table-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ── Update loading progress (screen-loading) ────────────── */
function updateLoadingProgress(pagesDone) {
  var el = document.getElementById("loading-text");
  if (!el) return;
  el.textContent = "Menganalisis halaman\u2026";
}

/* ── Stop polling ────────────────────────────────────────── */
function stopPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

/* ── Scanning banner (id="scanning-banner", di atas filter bar) ──
 * - Saat proses berjalan : spinner + progress bar + "Halaman X/5 · Y URL"
 * - Saat selesai         : ikon centang + ringkasan + waktu
 * ────────────────────────────────────────────────────────────── */

function _ensureBannerStyle() {
  if (document.getElementById("sb-style")) return;
  var style = document.createElement("style");
  style.id  = "sb-style";
  style.textContent = [
    "@keyframes spin{to{transform:rotate(360deg)}}",
    "@keyframes fadeInRow{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}",
    /* scanning: kotak dengan progress bar */
    "#scanning-banner{display:none;flex-direction:column;gap:10px;",
      "background:var(--surface,#fff);",
      "border:1.5px solid var(--border,#e5e7eb);",
      "border-radius:12px;padding:14px 18px;margin-bottom:14px;",
      "box-shadow:0 2px 8px rgba(0,0,0,.06);",
      "animation:fadeInRow .3s ease;}",
    /* done: hapus kotak, jadi teks ringan satu baris */
    "#scanning-banner.sb-done{background:transparent;border:none;box-shadow:none;padding:0 2px;margin-bottom:10px;gap:0;}",
    "#sb-top-row{display:flex;align-items:center;gap:8px;}",
    "#sb-spinner{width:18px;height:18px;flex-shrink:0;",
      "border:2.5px solid var(--border,#e5e7eb);",
      "border-top-color:var(--accent,#3b82f6);",
      "border-radius:50%;animation:spin 0.8s linear infinite;}",
    "#sb-check{display:none;width:15px;height:15px;flex-shrink:0;",
      "background:#22c55e;border-radius:50%;",
      "align-items:center;justify-content:center;color:#fff;font-size:10px;font-weight:700;}",
    "#sb-text-wrap{flex:1;min-width:0;}",
    "#sb-label{font-size:.85rem;font-weight:600;color:var(--fg,#111);margin-bottom:2px;}",
    "#sb-meta{font-size:.78rem;color:var(--muted,#6b7280);}",
    "#sb-track{height:5px;border-radius:99px;background:var(--border,#e5e7eb);overflow:hidden;margin-top:6px;}",
    "#sb-fill{height:100%;border-radius:99px;background:var(--accent,#3b82f6);width:0%;transition:width .5s ease;}",
    "#scanning-banner.sb-done #sb-track{display:none;}",
    "#scanning-banner.sb-done #sb-label{font-size:.8rem;font-weight:500;color:var(--muted,#6b7280);margin:0;}",
    "#scanning-banner.sb-done #sb-meta{display:none;}",
  ].join("");
  document.head.appendChild(style);
}

// Elemen #scanning-banner sudah ada di HTML — cukup inject style-nya
function _ensureBanner() {
  _ensureBannerStyle();
}

// Dipanggil tiap poll untuk update tampilan banner saat proses berjalan
function showScanningBanner(pagesDone, urlCount) {
  _ensureBanner();
  var banner = document.getElementById("scanning-banner");
  banner.classList.remove("sb-done");
  banner.style.display = "flex";

  var label = document.getElementById("sb-label");
  var meta  = document.getElementById("sb-meta");
  var fill  = document.getElementById("sb-fill");

  var pct = pagesDone === 0 ? 5 : Math.round((pagesDone / totalPages) * 100);
  if (fill) fill.style.width = pct + "%";

  if (pagesDone === 0) {
    if (label) label.textContent = "Mencari halaman terkait\u2026";
    if (meta)  meta.textContent  = "";
  } else {
    if (label) label.textContent = "Menganalisis halaman\u2026";
    if (meta)  meta.textContent  =
      "Halaman " + pagesDone + " / " + totalPages +
      " \u00B7 " + (urlCount || 0) + " URL ditemukan";
  }
}

// Tampilkan state selesai: teks ringan satu baris, tanpa kotak
function showDoneBanner(totalCount, elapsed) {
  _ensureBanner();
  var banner = document.getElementById("scanning-banner");
  banner.style.display = "flex";
  banner.classList.add("sb-done");

  // Ganti ikon spinner jadi check
  var spinner = document.getElementById("sb-spinner");
  var check   = document.getElementById("sb-check");
  if (spinner) spinner.style.display = "none";
  if (check)   check.style.display   = "flex";

  // Contoh output: "Selesai · 50 URL · 175.1s"
  var label = document.getElementById("sb-label");
  if (label) label.textContent = "Selesai \u00B7 " + totalCount + " URL \u00B7 " + elapsed;
}

function hideScanningBanner() {
  var banner = document.getElementById("scanning-banner");
  if (banner) banner.style.display = "none";
}

// Reset banner ke state awal (spinner aktif, progress kosong)
function resetScanningBanner() {
  var banner = document.getElementById("scanning-banner");
  if (!banner) return;
  banner.classList.remove("sb-done");

  var spinner = document.getElementById("sb-spinner");
  var check   = document.getElementById("sb-check");
  if (spinner) spinner.style.display = "";
  if (check)   check.style.display   = "none";

  var fill = document.getElementById("sb-fill");
  if (fill) fill.style.width = "0%";
}

/* ── Fungsi utama: mulai deteksi domain ──────────────────── */
async function detectSingle() {
  var raw = document.getElementById("url-single").value.trim();
  if (!raw) {
    showToast("Masukkan domain terlebih dahulu.", true);
    return;
  }

  var domain = normalizeDomain(raw);
  if (!domain || domain.length < 3) {
    showToast("Domain tidak valid.", true);
    return;
  }

  if (!isAllowedDomain(domain)) {
    showToast("Domain tidak didukung. Gunakan domain go.id, ac.id, sch.id, or.id, atau desa.id.", true);
    return;
  }

  stopPolling();
  renderedCount   = 0;
  activeJobRows   = [];
  activePagesDone = 0;
  currentDomain   = domain;
  currentJobId    = generateJobId();
  totalPages      = MAX_PAGES; /* reset, akan diperbarui dari server */

  var btn = document.getElementById("btn-detect");
  btn.disabled = true;

  isScanning = true;
  setNavDisabled(true);
  document.getElementById("loading-domain").textContent = domain;
  updateLoadingProgress(0);
  showScreen("screen-loading");

  try {
    // 1. Inisialisasi job kosong di backend
    var initRes = await fetch(FASTAPI_BASE_URL + "/job/init", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ job_id: currentJobId, total_pages: MAX_PAGES }),
    });
    if (!initRes.ok) throw new Error("Gagal inisialisasi job di server.");

    // 2. Snapshot id/domain sebelum reset state
    var jobIdSnapshot  = currentJobId;
    var domainSnapshot = currentDomain;

    // 3. Reset UI ke kondisi awal scan baru
    document.getElementById("results-body").innerHTML = "";
    resetCounters();
    resetScanningBanner();
    hideScanningBanner();
    currentDomain = domainSnapshot;
    document.getElementById("res-domain-label").textContent = "Domain: " + domain;
    pollStartTime = Date.now();

    // Simpan job aktif ke sessionStorage untuk recovery saat refresh
    try {
      sessionStorage.setItem("dfi_active_job", JSON.stringify({
        job_id:    jobIdSnapshot,
        domain:    domainSnapshot,
        startTime: pollStartTime
      }));
    } catch(e) { /* ignore */ }

    saveInProgressToHistory(); // simpan placeholder ke riwayat

    // 4. Mulai polling hasil
    startPolling(jobIdSnapshot);

    // 5. Trigger workflow n8n — fire and forget
    fetch(N8N_WEBHOOK_URL, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify({ url: domain, job_id: jobIdSnapshot }),
    }).catch(function(err) {
      console.error("[DeFaceIt] n8n trigger error:", err);
      showToast("Gagal menghubungi server analisis.", true);
    });

  } catch (err) {
    stopPolling();
    isScanning = false;
    setNavDisabled(false);
    showScreen("screen-landing");
    showToast("Gagal terhubung ke server: " + err.message, true);
    console.error("[DeFaceIt]", err);
    btn.disabled = false;
  }
}

/* ── Polling loop hasil scan ─────────────────────────────── */
function startPolling(jobId) {
  console.log("[DeFaceIt] Polling started for job:", jobId);

  var stableCount         = 0;
  var STABLE_THRESHOLD    = 4;
  var idleCount           = 0;
  var IDLE_THRESHOLD      = 30;  // 30 x POLL_INTERVAL = 60 detik tanpa data baru
  var consecutiveErrors   = 0;
  var MAX_ERRORS          = 5;   // 5x gagal berturut-turut → kembali ke landing
  var prevTotalFromServer = 0;
  var lastServerRows      = [];
  var snapshotDomain      = currentDomain;
  var snapshotJobId       = jobId;

  async function poll() {
    // Guard: hentikan polling kalau sudah melewati POLL_TIMEOUT
    if (Date.now() - pollStartTime > POLL_TIMEOUT) {
      isScanning = false;
      setNavDisabled(false);
      showToast("Waktu analisis habis. Hasil mungkin tidak lengkap.", true);
      document.getElementById("btn-detect").disabled = false;
      finishScan(renderedCount, lastServerRows, snapshotJobId, snapshotDomain);
      return;
    }

    try {
      var res = await fetch(FASTAPI_BASE_URL + "/job/" + jobId);

      if (!res.ok) {
        consecutiveErrors++;
        console.warn("[DeFaceIt] Poll HTTP error", res.status, "— attempt", consecutiveErrors);
        if (consecutiveErrors >= MAX_ERRORS) {
          _abortToLanding("Server tidak merespons setelah beberapa percobaan. Silakan coba lagi.");
          return;
        }
        pollTimer = setTimeout(poll, POLL_INTERVAL);
        return;
      }

      consecutiveErrors = 0; // reset counter — request berhasil

      var state     = await res.json();
      var pagesDone = state.pages_done || 0;
      var allRows   = state.results    || [];

      // Perbarui totalPages dari server (maks MAX_PAGES). Kalau
      // server tidak kirim total_pages tapi status sudah done,
      // pakai pagesDone sebagai total aktual.
      if (state.total_pages && state.total_pages > 0) {
        totalPages = Math.min(state.total_pages, MAX_PAGES);
      } else if (state.status === "done" && pagesDone > 0) {
        totalPages = Math.min(pagesDone, MAX_PAGES);
      }

      updateLoadingProgress(pagesDone);

      var currentTotal = allRows.length;
      activeJobRows    = allRows;
      activePagesDone  = pagesDone;
      lastServerRows   = allRows;

      // Append baris baru ke DOM hanya jika tidak sedang lihat riwayat
      if (!viewingHistory) {
        if (currentTotal > renderedCount) {
          var newRows = allRows.slice(renderedCount);
          renderedCount = currentTotal;
          appendRows(newRows);
        }

        showScanningBanner(pagesDone, currentTotal);

        // Pindah ke screen-results begitu data pertama masuk
        if (renderedCount > 0) {
          var activeScreen = document.querySelector(".screen.active");
          if (activeScreen && activeScreen.id === "screen-loading") {
            showScreen("screen-results");
            setNavDisabled(false);
          }
        }
      } else {
        renderedCount = currentTotal;
      }

      var isDone = state.status === "done";

      if (!isDone) {
        var dataGrew = currentTotal > prevTotalFromServer;

        // Fallback safety net: kalau server tidak pernah set status
        // "done", anggap selesai setelah idle lama tanpa data baru
        // (pagesDone >= totalPages saja tidak cukup, karena itu cuma
        // berarti n8n sudah kirim semua batch, bukan proses selesai)
        if (dataGrew) { idleCount = 0; }
        else          { idleCount++; }
        if (idleCount >= IDLE_THRESHOLD && totalPages > 0 && pagesDone >= totalPages) {
          isDone = true;
          console.log("[DeFaceIt] Fallback-B done: idle", IDLE_THRESHOLD, "poll →", renderedCount, "URL");
        }
      }

      prevTotalFromServer = currentTotal;

      if (isDone) {
        await finalizeAfterGrace();
        return;
      }

    } catch (err) {
      consecutiveErrors++;
      console.warn("[DeFaceIt] Polling error:", err, "— attempt", consecutiveErrors);
      if (consecutiveErrors >= MAX_ERRORS) {
        _abortToLanding("Koneksi ke server terputus. Silakan coba lagi.");
        return;
      }
    }

    pollTimer = setTimeout(poll, POLL_INTERVAL);
  }

  // Kembali ke landing screen setelah error berulang
  function _abortToLanding(msg) {
    try { sessionStorage.removeItem("dfi_active_job"); } catch(e) {}
    stopPolling();
    isScanning = false;
    setNavDisabled(false);
    hideScanningBanner();
    document.getElementById("btn-detect").disabled = false;
    showScreen("screen-landing");
    showToast(msg, true);
    console.error("[DeFaceIt] Polling aborted:", msg);
  }

  // Grace period setelah status "done" — beri waktu agar sub-batch
  // terakhir yang masih berjalan paralel sempat masuk (lebih lama
  // dari grace period backend 15s)
  var FINAL_GRACE_WAIT = 16000;

  async function finalizeAfterGrace() {
    try {
      // Tampilkan status sedang menunggu batch terakhir
      var lbl = document.getElementById("sb-label");
      var met = document.getElementById("sb-meta");
      if (lbl) lbl.textContent = "Memastikan semua hasil masuk\u2026";
      if (met) met.textContent = "";

      await new Promise(function(resolve) { setTimeout(resolve, FINAL_GRACE_WAIT); });

      var res = await fetch(FASTAPI_BASE_URL + "/job/" + snapshotJobId);
      if (res.ok) {
        var state     = await res.json();
        var allRows   = state.results    || [];
        var pagesDone = state.pages_done || 0;

        // Perbarui totalPages dari response grace agar banner akurat
        if (state.total_pages && state.total_pages > 0) {
          totalPages = Math.min(state.total_pages, MAX_PAGES);
        } else if (pagesDone > 0) {
          totalPages = Math.min(pagesDone, MAX_PAGES);
        }

        if (allRows.length > renderedCount) {
          var newRows = allRows.slice(renderedCount);
          renderedCount = allRows.length;
          activeJobRows  = allRows;
          activePagesDone = pagesDone;
          if (!viewingHistory) appendRows(newRows);
        }

        finishScan(renderedCount, allRows, snapshotJobId, snapshotDomain);
        return;
      }
    } catch (err) {
      console.warn("[DeFaceIt] Final grace-poll error:", err);
    }

    // Fallback kalau fetch ulang gagal — pakai data terakhir yang ada
    finishScan(renderedCount, lastServerRows, snapshotJobId, snapshotDomain);
  }

  // Finalisasi scan: simpan ke riwayat & tampilkan hasil
  function finishScan(totalCount, serverRows, jobId, domain) {
    try { sessionStorage.removeItem("dfi_active_job"); } catch(e) {}
    stopPolling();
    isScanning = false;
    setNavDisabled(false);
    var elapsed = ((Date.now() - pollStartTime) / 1000).toFixed(1) + "s";
    document.getElementById("btn-detect").disabled = false;

    // Hitung ringkasan (summary) langsung dari serverRows
    var summary = { danger: 0, warning: 0, safe: 0, blocked: 0 };
    (serverRows || []).forEach(function(r) {
      var lbl = (r.final_label || r.label || r.prediction || "unknown").toLowerCase();
      if      (lbl === "danger")  summary.danger++;
      else if (lbl === "warning") summary.warning++;
      else if (lbl === "safe")    summary.safe++;
      else                        summary.blocked++;
    });

    _saveToHistoryFromData(jobId, domain, serverRows, summary);

    if (!viewingHistory) {
      showScreen("screen-results");
      renderPage();
      updateBackButton();
      showDoneBanner(totalCount, elapsed); // ganti modal sukses lama
    } else {
      updateBackButton();
      showToast("Analisis selesai: " + totalCount + " URL dianalisis.");
    }
  }

  pollTimer = setTimeout(poll, POLL_INTERVAL);
}

/* ── Render baris hasil scan ke tabel ─────────────────────── */
function appendRows(rows) {
  var tbody = document.getElementById("results-body");

  rows.forEach(function(r) {
    var url         = r.url            || "\u2014";
    var googleTitle = r.google_snippet || r.sourceTitle || "\u2014";
    var snippet     = r.html_snippet   || r.clean_text  || "\u2014";
    var rawLabel    = (r.final_label   || r.label || r.prediction || "unknown").toLowerCase();

    var statusInfo = LABEL_MAP[rawLabel] || { text: rawLabel.toUpperCase(), cls: "badge-unknown" };

    var tr = document.createElement("tr");
    tr.style.animation = "fadeInRow 0.4s ease";
    tr.dataset.label   = rawLabel;
    tr.style.display   = "none"; // ditampilkan/disembunyikan oleh renderPage()
    tr.innerHTML =
      '<td><a href="'    + escHtml(url) + '" target="_blank" rel="noopener noreferrer" title="' + escHtml(url) + '">' + escHtml(truncate(url, 55)) + '</a></td>' +
      '<td><span class="snippet">' + escHtml(truncate(googleTitle, 120)) + '</span></td>' +
      '<td><span class="snippet">' + escHtml(truncate(snippet, 160))     + '</span></td>' +
      '<td><span class="badge '   + statusInfo.cls + '">' + statusInfo.text + '</span></td>';

    tbody.appendChild(tr);
    updateCounter(rawLabel);
  });

  document.getElementById("res-total").textContent = renderedCount;
  updateFilterCounts();
  renderPage();
}

/* ── Update counter ringkasan (danger/warning/safe/blocked) ── */
function updateCounter(label) {
  if (label === "blocked" || label === "error") {
    var eb = document.getElementById("res-blocked");
    eb.textContent = parseInt(eb.textContent || "0") + 1;
    return;
  }
  var id = label === "danger" ? "res-danger" : label === "warning" ? "res-warning" : "res-safe";
  var el = document.getElementById(id);
  el.textContent = parseInt(el.textContent || "0") + 1;
}

/* ── Riwayat scan (disimpan di localStorage browser) ──────── */
var HISTORY_KEY = "defaceit_history";

function saveInProgressToHistory() {
  var entry = {
    job_id:   currentJobId,
    domain:   currentDomain,
    datetime: new Date().toISOString(),
    status:   "processing",
    summary:  { danger: 0, warning: 0, safe: 0, blocked: 0 },
    results:  []
  };
  try {
    var existing = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    existing = existing.filter(function(e) { return e.job_id !== currentJobId; });
    existing.unshift(entry);
    if (existing.length > 50) existing = existing.slice(0, 50);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(existing));
  } catch(e) {
    console.warn("[DeFaceIt] Gagal simpan in-progress entry:", e);
  }
}

function _saveToHistoryFromData(jobId, domain, serverRows, summary) {
  var rows = (serverRows || []).map(function(r) {
    return {
      url:            r.url            || "",
      google_snippet: r.google_snippet || r.sourceTitle || "",
      html_snippet:   r.html_snippet   || r.clean_text  || "",
      final_label:    (r.final_label   || r.label || r.prediction || "unknown").toLowerCase()
    };
  });

  var entry = {
    job_id:   jobId,
    domain:   domain,
    datetime: new Date().toISOString(),
    status:   "done",
    summary:  summary,
    results:  rows
  };

  try {
    var existing = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    var idx = existing.findIndex(function(e) { return e.job_id === jobId; });
    if (idx !== -1) {
      existing[idx] = entry;
    } else {
      existing.unshift(entry);
    }
    if (existing.length > 50) existing = existing.slice(0, 50);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(existing));
  } catch(e) {
    console.warn("[DeFaceIt] Gagal simpan riwayat:", e);
  }
}

function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
  } catch(e) { return []; }
}

function formatDatetime(iso) {
  try {
    var d   = new Date(iso);
    var pad = function(n) { return String(n).padStart(2, "0"); };
    return pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + d.getFullYear() +
           " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  } catch(e) { return iso; }
}

function openHistory() {
  var list    = document.getElementById("history-list");
  var empty   = document.getElementById("history-empty");
  var entries = loadHistory();

  list.innerHTML = "";

  if (entries.length === 0) {
    empty.style.display = "flex";
    list.style.display  = "none";
  } else {
    empty.style.display = "none";
    list.style.display  = "flex";

    entries.forEach(function(entry) {
      var s     = entry.summary || {};
      var total = (s.danger||0) + (s.warning||0) + (s.safe||0) + (s.blocked||0);

      var isProcessing = entry.status === "processing" && entry.job_id === currentJobId && isScanning;

      var card = document.createElement("div");
      card.className = "history-card" + (isProcessing ? " hc-processing" : "");

      var badgesHtml = isProcessing
        ? '<span class="hc-processing-label"><span class="hc-spinner"></span>Sedang dianalisis\u2026</span>'
        : '<div class="hc-badges">' +
            '<span class="modal-stat danger">Bahaya: '      + (s.danger||0)  + '</span>' +
            '<span class="modal-stat warning">Peringatan: ' + (s.warning||0) + '</span>' +
            '<span class="modal-stat safe">Aman: '          + (s.safe||0)    + '</span>' +
            '<span class="modal-stat blocked">Gagal Akses: '+ (s.blocked||0) + '</span>' +
          '</div>';

      var actionHtml = isProcessing
        ? '<button class="hc-btn hc-btn-detail" onclick="goToActiveResults()">Lihat Proses</button>'
        : '<button class="hc-btn hc-btn-detail" data-jobid="' + escHtml(entry.job_id) + '">Lihat Detail</button>';

      card.innerHTML =
        '<div class="hc-top">' +
          '<div>' +
            '<div class="hc-domain">' + escHtml(entry.domain || "(domain tidak tersedia)") + '</div>' +
            '<div class="hc-date">' + formatDatetime(entry.datetime) +
              (isProcessing ? '' : ' &nbsp;&middot;&nbsp; ' + total + ' URL') +
            '</div>' +
          '</div>' +
          actionHtml +
        '</div>' +
        badgesHtml;

      list.appendChild(card);
    });
  }

  showScreen("screen-history");

  list.onclick = function(e) {
    var btn = e.target.closest(".hc-btn-detail");
    if (btn && btn.dataset.jobid) openHistoryDetailById(btn.dataset.jobid);
  };
}

/* Kembali ke screen-results scan aktif */
function goToActiveResults() {
  if (!currentJobId) {
    openHistory();
    return;
  }

  document.getElementById("results-body").innerHTML = "";
  resetCounters();
  document.getElementById("res-domain-label").textContent = "Domain: " + (currentDomain || "");

  renderedCount = activeJobRows.length;
  if (activeJobRows.length > 0) appendRows(activeJobRows);

  viewingHistory = false;
  setNavActive("scan");

  if (isScanning) {
    if (activeJobRows.length === 0) {
      showScreen("screen-loading");
    } else {
      showScanningBanner(activePagesDone, activeJobRows.length);
      showScreen("screen-results");
    }
  } else {
    showScreen("screen-results");
  }

  updateBackButton();
}

function openHistoryDetailById(jobId) {
  var entries = loadHistory();
  var entry   = entries.find(function(e) { return e.job_id === jobId; });
  if (!entry) {
    showToast("Data riwayat tidak ditemukan.", true);
    return;
  }
  _renderHistoryDetail(entry);
}

function openHistoryDetail(idx) {
  var entries = loadHistory();
  var entry   = entries[idx];
  if (!entry) return;
  _renderHistoryDetail(entry);
}

function _renderHistoryDetail(entry) {
  hideScanningBanner();

  viewingHistory = true;
  currentDomain  = entry.domain || "";

  var tbody = document.getElementById("results-body");
  tbody.innerHTML = "";
  resetCounters();
  currentDomain = entry.domain || "";
  document.getElementById("res-domain-label").textContent =
    "Domain: " + (entry.domain || "(tidak tersedia)");

  var entryResults = entry.results || [];
  renderedCount    = entryResults.length;
  appendRows(entryResults);

  updateBackButton();
  showScreen("screen-results");
}

function updateBackButton() {
  var btn = document.getElementById("btn-back-results");
  if (!btn) return;
  if (viewingHistory) {
    btn.textContent = "\u2190 Kembali ke Riwayat";
    btn.onclick = function() {
      viewingHistory = false;
      openHistory();
      setNavActive("history");
    };
  } else {
    btn.textContent = "\u2190 Deteksi Baru";
    btn.onclick = goHome;
  }
}

/* ── Enter key support + Resume setelah refresh ─────────── */
document.addEventListener("DOMContentLoaded", function() {
  var input = document.getElementById("url-single");
  if (input) {
    input.addEventListener("keydown", function(e) {
      if (e.key === "Enter") detectSingle();
    });
  }

  /* Cek apakah ada job aktif yang terputus karena refresh */
  try {
    var saved = sessionStorage.getItem("dfi_active_job");
    if (saved) {
      var active = JSON.parse(saved);
      if (active && active.job_id && active.domain) {
        /* Cek apakah job masih dalam batas POLL_TIMEOUT */
        var elapsed = Date.now() - (active.startTime || 0);
        if (elapsed < POLL_TIMEOUT) {
          /* Resume: pulihkan state dan lanjutkan polling */
          currentJobId   = active.job_id;
          currentDomain  = active.domain;
          pollStartTime  = active.startTime || (Date.now() - elapsed);
          isScanning     = true;

          document.getElementById("res-domain-label").textContent = "Domain: " + active.domain;
          document.getElementById("loading-domain").textContent   = active.domain;
          updateLoadingProgress(0);
          resetScanningBanner();

          setNavDisabled(true);
          showScreen("screen-loading");
          showToast("Melanjutkan analisis yang terputus…");

          startPolling(currentJobId);
          return;
        } else {
          /* Job sudah timeout, bersihkan */
          sessionStorage.removeItem("dfi_active_job");
        }
      }
    }
  } catch(e) { /* ignore */ }
});