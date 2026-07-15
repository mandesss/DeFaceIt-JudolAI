"""
DeFaceIt — Backend API (backend/main.py)

FastAPI server yang menangani:
- Klasifikasi teks judol/non-judol (GPT-2 + LoRA)
- Scraping halaman (HTTP + fallback Playwright)
- Endpoint job untuk orkestrasi n8n (init/append/get)
- Serving file statis frontend/ (defaceit.html, style.css, app.js)
"""

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel
import torch
from transformers import GPT2Tokenizer, GPT2ForSequenceClassification
from peft import PeftModel
import asyncio
import time
from bs4 import BeautifulSoup
import re
import unicodedata
import logging
import os
from pathlib import Path
from typing import Optional
from dotenv import load_dotenv

load_dotenv()

# ─── Logging ─────────────────────────────────────────────
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("defaceit")

import httpx
try:
    from playwright.async_api import async_playwright
    PLAYWRIGHT_AVAILABLE = True
except ImportError:
    PLAYWRIGHT_AVAILABLE = False
    log.warning("Playwright not installed — /fetch-js endpoint disabled")

# ─── Config ──────────────────────────────────────────────
# BASE_MODEL_PATH & ADAPTER_PATH mengarah ke folder model/
# (lihat struktur repo: model/base, model/final)
BASE_MODEL_PATH = os.getenv("BASE_MODEL_PATH", "../model/base")
ADAPTER_PATH    = os.getenv("ADAPTER_PATH",    "../model/final")
DEVICE          = "cuda" if torch.cuda.is_available() else "cpu"
SCRAPE_TIMEOUT  = 15
SCRAPE_WORKERS  = 10
PW_TIMEOUT      = 12000    # ms — timeout navigasi Playwright
LABELS          = {0: "non-judol", 1: "judol"}

# Folder frontend/ ada di sebelah backend/ (root repo), jadi path-nya
# dihitung relatif terhadap lokasi file ini, bukan working directory
# saat uvicorn dijalankan — supaya /app, /style.css, /app.js tidak 404.
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"

# ─── Job store in-memory ────────────────────────────────
_jobs: dict = {}

# ─── Load tokenizer & model (GPT-2 + LoRA) ──────────────
log.info(f"Loading GPT-2 tokenizer from {BASE_MODEL_PATH} ...")
tokenizer = GPT2Tokenizer.from_pretrained(BASE_MODEL_PATH)
tokenizer.pad_token    = tokenizer.eos_token
tokenizer.padding_side = "left"
log.info("  ✅ Tokenizer loaded")

log.info(f"Loading base GPT-2 model from {BASE_MODEL_PATH} on {DEVICE} ...")
base_model = GPT2ForSequenceClassification.from_pretrained(
    BASE_MODEL_PATH,
    num_labels=len(LABELS),
    ignore_mismatched_sizes=True,
)
base_model.config.pad_token_id = tokenizer.pad_token_id
log.info("  ✅ Base model loaded")

log.info(f"Applying LoRA adapter from {ADAPTER_PATH} ...")
model = PeftModel.from_pretrained(base_model, ADAPTER_PATH)
model.eval()
model.to(DEVICE)
log.info(f"  ✅ Adapter applied — model ready on {DEVICE}")

total     = sum(p.numel() for p in model.parameters())
trainable = sum(p.numel() for p in model.parameters() if p.requires_grad)
log.info(f"  Total params    : {total:,}")
log.info(f"  Trainable params: {trainable:,} ({100 * trainable / total:.2f}%)")

# ─── FastAPI app ─────────────────────────────────────────
app = FastAPI(title="DeFaceIt API", version="1.5.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── Serve file frontend ─────────────────────────────────
# File diambil dari folder frontend/, di-serve langsung
# tanpa web server terpisah (app.js no-cache agar selalu fresh)
@app.get("/app", include_in_schema=False)
def serve_frontend():
    return FileResponse(FRONTEND_DIR / "defaceit.html")

@app.get("/style.css", include_in_schema=False)
def serve_css():
    return FileResponse(FRONTEND_DIR / "style.css", media_type="text/css")

@app.get("/app.js", include_in_schema=False)
def serve_js():
    return FileResponse(
        FRONTEND_DIR / "app.js",
        media_type="application/javascript",
        headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
    )

# ─── Schemas request/response ────────────────────────────
class PredictRequest(BaseModel):
    url:            str
    google_snippet: Optional[str] = None
    html_snippet:   Optional[str] = None

class PredictResponse(BaseModel):
    url:            str
    google_snippet: str
    html_snippet:   str
    google_label:   str
    html_label:     str
    final_label:    str
    google_score:   float
    html_score:     float

class BatchItem(BaseModel):
    url: Optional[str] = None
    google_snippet: str = ""
    text_chunks: list[str] = []
    blocked: bool = False

    job_id: str = ""
    page: int = 0
    is_last: bool = False

class BatchRequest(BaseModel):
    job_id: str
    page: int
    total_pages: int
    is_last: bool = False

    items: list[BatchItem] = []

# ─── Inference model ─────────────────────────────────────
def predict_text(text: str) -> tuple[str, float]:
    if not text or text.strip() in ("", "—"):
        return "non-judol", 0.0

    # Normalisasi NFKC: seragamkan karakter obfuskasi (homoglyph,
    # fullwidth, dll.) ke bentuk standar sebelum tokenisasi
    text = unicodedata.normalize("NFKC", text)

    inputs = tokenizer(
        text,
        return_tensors="pt",
        truncation=True,
        padding=True,
    ).to(DEVICE)

    with torch.no_grad():
        outputs = model(**inputs)
        probs   = torch.softmax(outputs.logits, dim=-1)[0]
        pred    = torch.argmax(probs).item()

    label      = LABELS[pred]
    confidence = round(float(probs[pred].item()), 4)
    return label, confidence

# ─── Scraper (HTTP, async) ───────────────────────────────
REQ_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
}

def _clean_soup(soup: BeautifulSoup) -> BeautifulSoup:
    for tag in soup.find_all(["script", "style", "svg", "noscript",
                               "iframe", "link", "button", "input",
                               "form", "nav", "footer", "header"]):
        tag.decompose()

    from bs4 import Comment
    for comment in soup.find_all(string=lambda t: isinstance(t, Comment)):
        comment.extract()

    KEEP_ATTRS = {"href", "content", "name", "property"}
    for tag in soup.find_all(True):
        attrs_to_remove = [a for a in tag.attrs if a not in KEEP_ATTRS]
        for a in attrs_to_remove:
            del tag[a]

    return soup


def _extract_relevant_text(soup: BeautifulSoup) -> str:
    parts = []
    title = soup.find("title")
    if title:
        parts.append(title.get_text(strip=True))

    for h in soup.find_all(["h1", "h2", "h3"])[:10]:
        t = h.get_text(strip=True)
        if t:
            parts.append(t)

    links = []
    for a in soup.find_all("a", href=True)[:30]:
        t = a.get_text(strip=True)
        if t and len(t) > 2:
            links.append(t)
    if links:
        parts.append(" ".join(links))

    for p in soup.find_all("p")[:5]:
        t = p.get_text(strip=True)
        if t:
            parts.append(t)

    combined = " ".join(parts)
    words    = combined.split()
    if len(words) > 800:
        combined = " ".join(words[:800])

    return combined.strip()


async def scrape_async(url: str, client: httpx.AsyncClient) -> tuple[str, str]:
    try:
        resp = await client.get(url, headers=REQ_HEADERS, timeout=SCRAPE_TIMEOUT, follow_redirects=True)
        resp.raise_for_status()

        soup = BeautifulSoup(resp.text, "html.parser")

        hidden_texts = []
        for tag in soup.find_all(True):
            style = tag.get("style", "")
            if "display:none" in style.replace(" ","").lower() or "display: none" in style.lower():
                t = tag.get_text(separator=" ", strip=True)
                if t:
                    hidden_texts.append(t)

        soup = _clean_soup(soup)

        title_tag      = soup.find("title")
        google_snippet = title_tag.get_text(strip=True) if title_tag else ""

        relevant = _extract_relevant_text(soup)

        if hidden_texts:
            hidden_combined = " ".join(hidden_texts)[:500]
            relevant = hidden_combined + " " + relevant

        words = relevant.split()
        if len(words) > 800:
            relevant = " ".join(words[:800])

        return google_snippet or "—", relevant.strip() or "—"

    except httpx.TimeoutException:
        log.warning(f"Timeout: {url}")
        return "—", "—"
    except httpx.ConnectError:
        log.warning(f"Cannot connect: {url}")
        return "—", "—"
    except Exception as e:
        log.warning(f"Scrape error {url}: {e}")
        return "—", "—"

def scrape(url: str) -> tuple[str, str]:
    async def _run():
        async with httpx.AsyncClient() as client:
            return await scrape_async(url, client)
    return asyncio.run(_run())

# ─── Agregasi label akhir ────────────────────────────────
HTML_JUDOL_THRESHOLD = 0.80

def derive_final(google_judol: bool, html_judol: bool, html_score: float = 0.0) -> str:
    if html_judol and html_score >= HTML_JUDOL_THRESHOLD:
        return "danger"
    if google_judol and html_judol:
        return "warning"
    if google_judol:
        return "warning"
    return "safe"

# ─── Prediksi satu item (google_snippet + html_snippet) ──
def _predict_one(url: str, google_snippet: str, html_snippet: str) -> dict:
    google_label, google_score = predict_text(google_snippet)
    html_label,   html_score   = predict_text(html_snippet)
    final_label = derive_final(google_label == "judol", html_label == "judol", html_score)

    log.info(
        f"{url} | "
        f"google={google_label}({google_score:.4f}) "
        f"html={html_label}({html_score:.4f}) "
        f"→ {final_label}"
    )

    return {
        "url":            url,
        "google_snippet": google_snippet,
        "html_snippet":   html_snippet,
        "google_label":   google_label,
        "html_label":     html_label,
        "final_label":    final_label,
        "google_score":   google_score,
        "html_score":     html_score,
    }

# ─── Routes ──────────────────────────────────────────────
@app.get("/", include_in_schema=False)
def root():
    return RedirectResponse(url="/app")

# Script stealth manual (tanpa library eksternal) untuk
# menyamarkan Playwright dari deteksi anti-bot/Cloudflare
STEALTH_SCRIPT = """
// Hapus webdriver flag
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

// Fake plugins (browser asli punya plugins, headless tidak)
Object.defineProperty(navigator, 'plugins', {
    get: () => {
        const arr = [
            { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer' },
            { name: 'Chrome PDF Viewer', filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai' },
            { name: 'Native Client', filename: 'internal-nacl-plugin' },
        ];
        arr.__proto__ = PluginArray.prototype;
        return arr;
    }
});

// Bahasa Indonesia
Object.defineProperty(navigator, 'languages', {
    get: () => ['id-ID', 'id', 'en-US', 'en']
});

// Fake chrome runtime (headless tidak punya)
window.chrome = {
    runtime: {
        onConnect: { addListener: () => {} },
        onMessage: { addListener: () => {} },
    },
    loadTimes: () => {},
    csi: () => {},
    app: {},
};

// Sembunyikan headless dari permissions API
const originalQuery = window.navigator.permissions.query;
window.navigator.permissions.query = (parameters) => (
    parameters.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : originalQuery(parameters)
);

// Fake screen resolution (headless sering 0x0)
Object.defineProperty(screen, 'width',  { get: () => 1920 });
Object.defineProperty(screen, 'height', { get: () => 1080 });
Object.defineProperty(screen, 'availWidth',  { get: () => 1920 });
Object.defineProperty(screen, 'availHeight', { get: () => 1040 });

// Fake hardware concurrency (CPU cores)
Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });

// Fake device memory
Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
"""

def _is_cf_challenge(html: str) -> bool:
    """Deteksi halaman Cloudflare challenge."""
    if not html:
        return False
    lower = html.lower()
    return (
        (lower.count("just a moment") > 0 and "enable javascript" in lower) or
        "cf-mitigated" in lower or
        "_cf_chl_opt" in lower or
        "cloudflare ray id" in lower or
        ("checking your browser" in lower and "cloudflare" in lower)
    )

@app.get("/fetch-js")
async def fetch_js(url: str):
    """
    Fetch halaman dengan Playwright + manual stealth injection.
    Tanpa library playwright_stealth — semua inject dilakukan via add_init_script.
    """
    if not PLAYWRIGHT_AVAILABLE:
        return {"html": "", "status": 0, "error": "Playwright not installed"}

    html   = ""
    status = 0

    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=[
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-blink-features=AutomationControlled",
                "--disable-infobars",
                "--disable-dev-shm-usage",
                "--disable-extensions",
                "--window-size=1920,1080",
                "--start-maximized",
                # Hindari deteksi lewat CDP
                "--disable-automation",
            ]
        )

        context = await browser.new_context(
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/125.0.0.0 Safari/537.36"
            ),
            viewport={"width": 1920, "height": 1080},
            locale="id-ID",
            timezone_id="Asia/Jakarta",
            extra_http_headers={
                "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                "sec-ch-ua": '"Chromium";v="125", "Google Chrome";v="125", "Not-A.Brand";v="99"',
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua-platform": '"Windows"',
            }
        )

        # Inject stealth SEBELUM halaman apapun dimuat
        await context.add_init_script(STEALTH_SCRIPT)

        page = await context.new_page()

        try:
            log.info(f"[Playwright] Fetching: {url}")
            response = await page.goto(
                url,
                wait_until="domcontentloaded",
                timeout=PW_TIMEOUT
            )
            status = response.status if response else 0

            # Tunggu JS render sebentar
            await page.wait_for_timeout(2500)

            html = await page.content()

            # Kalau masih CF challenge, tunggu lebih lama dan retry sekali
            if _is_cf_challenge(html):
                log.warning(f"[Playwright] Cloudflare detected, retrying: {url}")
                await page.wait_for_timeout(5000)
                html = await page.content()

            if _is_cf_challenge(html):
                log.warning(f"[Playwright] Still blocked: {url}")
                html   = ""
                status = 0
            else:
                log.info(f"[Playwright] Done: {url} (status={status}, chars={len(html)})")

        except Exception as e:
            log.warning(f"[Playwright] Navigation failed: {url} — {e}")
            html   = ""
            status = 0
        finally:
            await browser.close()

    return {"html": html, "status": status}

@app.get("/status")
def status():
    return {
        "status":  "ok",
        "model":   "GPT-2 + LoRA",
        "base":    BASE_MODEL_PATH,
        "adapter": ADAPTER_PATH,
        "device":  DEVICE,
    }

@app.get("/health")
def health():
    return {"status": "healthy"}

@app.post("/predict", response_model=PredictResponse)
def predict(req: PredictRequest):
    if req.google_snippet and req.html_snippet:
        google_snippet = req.google_snippet
        html_snippet   = req.html_snippet
    else:
        log.info(f"Scraping {req.url}")
        google_snippet, html_snippet = scrape(req.url)

    result = _predict_one(req.url, google_snippet, html_snippet)
    return PredictResponse(**result)

# Grace period: hasil yang baru selesai tak lama setelah job
# ditandai "done" tetap diterima, agar sub-batch paralel yang
# masih berjalan saat is_last=True tidak kehilangan hasilnya.
LATE_RESULT_GRACE_SECONDS = 45

def append_result_to_job(job_id: str, result: dict):
    if job_id not in _jobs:
        return

    state = _jobs[job_id]

    if state.get("status") == "done":
        done_at    = state.get("done_at", 0)
        elapsed    = time.time() - done_at
        within_grace = elapsed <= LATE_RESULT_GRACE_SECONDS
        if not within_grace:
            log.warning(
                f"[append] Ignored late result for {result.get('url')} "
                f"— job {job_id} done {elapsed:.1f}s ago (grace={LATE_RESULT_GRACE_SECONDS}s)"
            )
            return
        log.info(
            f"[append] Late result accepted for {result.get('url')} "
            f"— job {job_id} done {elapsed:.1f}s ago, within grace period"
        )

    url = result.get("url")
    if url:
        existing_urls = {r.get("url") for r in state["results"]}
        if url in existing_urls:
            log.warning(f"[append] Duplicate URL skipped: {url} (job={job_id})")
            return

    state["results"].append(result)

def mark_page_done(job_id: str, total_pages: int, page: int, is_last: bool = False):
    if job_id not in _jobs:
        return

    state = _jobs[job_id]

    if state.get("status") == "done":
        return

    state["total_pages"] = total_pages

    if "pages_seen" not in state:
        state["pages_seen"] = set()
    state["pages_seen"].add(page)
    state["pages_done"] = len(state["pages_seen"])

    all_pages_complete = state["pages_done"] >= total_pages
    if all_pages_complete and is_last:
        state["status"]  = "done"
        state["done_at"] = time.time()
        log.info(f"Job {job_id} — pages_done={state['pages_done']}/{total_pages} → status=done")
    else:
        log.info(f"Job {job_id} — page {page} seen, pages_done={state['pages_done']}/{total_pages}")

# ─── Endpoint batch inference (dipanggil n8n Classifier Worker) ──
@app.post("/predict/batch")
async def predict_batch(req: BatchRequest):
    semaphore = asyncio.Semaphore(SCRAPE_WORKERS)

    job_id      = req.job_id
    page        = req.page
    total_pages = req.total_pages

    async def process_one(item: BatchItem) -> Optional[dict]:
        async with semaphore:
            try:
                if not item.url:
                    log.warning(f"Skip item tanpa url (job_id={job_id}, page={page}, blocked={item.blocked})")
                    return None

                if item.blocked or not item.text_chunks:
                    log.info(f"Blocked/empty: {item.url}")
                    google_snippet             = item.google_snippet or "—"
                    google_label, google_score = predict_text(google_snippet)
                    final_label                = derive_final(google_label == "judol", False)
                    log.info(
                        f"{item.url} | blocked/empty "
                        f"google={google_label}({google_score:.4f}) "
                        f"→ {final_label}"
                    )
                    result = {
                        "url":            item.url,
                        "google_snippet": google_snippet,
                        "html_snippet":   "—",
                        "google_label":   google_label,
                        "html_label":     "—",
                        "final_label":    final_label,
                        "google_score":   google_score,
                        "html_score":     0.0,
                    }
                    append_result_to_job(job_id, result)
                    return result

                google_snippet = item.google_snippet or "—"

                ERROR_SIGNALS = [
                    "page not found", "404 not found", "error 404",
                    "oops! that page", "couldn't be found",
                    "halaman tidak ditemukan", "halaman tidak tersedia",
                    "halaman yang anda cari",
                ]
                all_text      = " ".join(item.text_chunks).lower()
                is_error_page = (
                    len(item.text_chunks) == 1 and
                    any(sig in all_text for sig in ERROR_SIGNALS)
                )

                if is_error_page:
                    log.info(f"Error page detected: {item.url}")
                    html_label             = "non-judol"
                    html_score             = 0.0
                    html_snippet           = all_text[:500]
                    google_label, google_score = predict_text(google_snippet)
                    final_label            = derive_final(google_label == "judol", False)
                    log.info(
                        f"{item.url} | error-page "
                        f"google={google_label}({google_score:.4f}) "
                        f"→ {final_label}"
                    )
                    result = {
                        "url":            item.url,
                        "google_snippet": google_snippet,
                        "html_snippet":   html_snippet,
                        "google_label":   google_label,
                        "html_label":     html_label,
                        "final_label":    final_label,
                        "google_score":   google_score,
                        "html_score":     html_score,
                    }
                    append_result_to_job(job_id, result)
                    return result

                best_label      = "non-judol"
                best_score      = 0.0
                best_chunk_text = item.text_chunks[0]

                for chunk in item.text_chunks:
                    if len(chunk) < 100:
                        continue
                    label, score = predict_text(chunk)
                    if label == "judol":
                        if score > best_score:
                            best_label      = "judol"
                            best_score      = score
                            best_chunk_text = chunk
                    else:
                        if best_label == "non-judol" and score > best_score:
                            best_score      = score
                            best_chunk_text = chunk

                if best_score == 0.0 and item.text_chunks:
                    best_label, best_score = predict_text(item.text_chunks[0])
                    best_chunk_text        = item.text_chunks[0]

                html_label   = best_label
                html_score   = round(best_score, 4)
                html_snippet = best_chunk_text[:500]

                google_label, google_score = predict_text(google_snippet)
                final_label = derive_final(google_label == "judol", html_label == "judol", html_score)

                log.info(
                    f"{item.url} | chunks={len(item.text_chunks)} "
                    f"google={google_label}({google_score:.4f}) "
                    f"html={html_label}({html_score:.4f}) "
                    f"→ {final_label}"
                )

                result = {
                    "url":            item.url,
                    "google_snippet": google_snippet,
                    "html_snippet":   html_snippet,
                    "google_label":   google_label,
                    "html_label":     html_label,
                    "final_label":    final_label,
                    "google_score":   google_score,
                    "html_score":     html_score,
                }
                append_result_to_job(job_id, result)
                return result

            except Exception as e:
                log.warning(f"Batch error for {item.url}: {e}")
                result = {
                    "url":         item.url,
                    "final_label": "error",
                    "detail":      str(e),
                }
                append_result_to_job(job_id, result)
                return result

    results = await asyncio.gather(*[process_one(item) for item in req.items])
    results = [r for r in results if r is not None]

    mark_page_done(job_id, total_pages, page=page, is_last=req.is_last)

    return {
        "ok":        True,
        "processed": len(results),
        "job_id":    job_id,
    }

# ═══ JOB ENDPOINTS (init, append, get, save) ═══

class InitJobRequest(BaseModel):
    job_id:      str
    total_pages: int

class AppendJobRequest(BaseModel):
    job_id:  str
    results: list
    page:    int
    done:    bool

@app.post("/job/init")
def init_job(payload: InitJobRequest):
    _jobs[payload.job_id] = {
        "status":      "processing",
        "results":     [],
        "total_pages": payload.total_pages,
        "pages_done":  0,
    }
    log.info(f"Job {payload.job_id} initialized — expecting {payload.total_pages} pages")
    return {"ok": True, "job_id": payload.job_id}

@app.post("/job/append")
def append_job(payload: AppendJobRequest):
    log.info(
        f"APPEND RECEIVED "
        f"page={payload.page} "
        f"results={len(payload.results)} "
        f"done={payload.done}"
    )
    if payload.job_id not in _jobs:
        log.warning(f"Job {payload.job_id} not initialized, creating on-the-fly")
        _jobs[payload.job_id] = {
            "status":      "processing",
            "results":     [],
            "total_pages": 10,
            "pages_done":  0,
        }

    state = _jobs[payload.job_id]

    if state.get("status") == "done":
        done_at      = state.get("done_at", 0)
        elapsed      = time.time() - done_at
        within_grace = elapsed <= LATE_RESULT_GRACE_SECONDS
        if not within_grace:
            log.warning(f"[/job/append] Job {payload.job_id} already done {elapsed:.1f}s ago, ignoring page {payload.page}")
            return {"ok": False, "reason": "job already done", "status": "done"}
        log.info(f"[/job/append] Late page {payload.page} accepted — job {payload.job_id} done {elapsed:.1f}s ago, within grace period")

    existing_urls = {r.get("url") for r in state["results"] if r.get("url")}
    new_results   = [r for r in payload.results if r.get("url") not in existing_urls]
    dupes         = len(payload.results) - len(new_results)
    if dupes:
        log.warning(f"[/job/append] {dupes} duplicate URL(s) skipped (job={payload.job_id})")

    state["results"].extend(new_results)
    state["pages_done"] = state.get("pages_done", 0) + 1

    if payload.done:
        state["status"]  = "done"
        state["done_at"] = time.time()

    log.info(
        f"Job {payload.job_id} — page {payload.page} appended "
        f"({len(new_results)} results, total={len(state['results'])}, done={payload.done})"
    )
    return {
        "ok":         True,
        "pages_done": state["pages_done"],
        "total":      len(state["results"]),
        "status":     state["status"],
    }

@app.get("/job/{job_id}")
def get_job(job_id: str):
    if job_id not in _jobs:
        return {
            "status":      "processing",
            "results":     [],
            "pages_done":  0,
            "total_pages": 0,
        }
    state = _jobs[job_id]
    return {
        "status":      state.get("status",      "processing"),
        "results":     state.get("results",     []),
        "pages_done":  state.get("pages_done",  0),
        "total_pages": state.get("total_pages", 0),
    }

# ─── Endpoint lama (disimpan untuk kompatibilitas) ───────
class SaveJobRequest(BaseModel):
    job_id:  str
    results: list

@app.post("/job/save")
def save_job(payload: SaveJobRequest):
    _jobs[payload.job_id] = {
        "status":  "done",
        "results": payload.results,
        "total":   len(payload.results),
    }
    log.info(f"[legacy] Job {payload.job_id} saved — {len(payload.results)} results")
    return {"ok": True}