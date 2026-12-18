#!/usr/bin/env python3
"""Gemini media + TTS helper — Murad WhatsApp automation (2026-12-16 upgrade).

stdin JSON, duto mode:
  1) Reply mode : {prompt, mediaBase64?, mimeType?}  -> stdout {text}
     mediaBase64 thakle chhobi/video/voice note Gemini-ke inline pathano hoy.
     Shudhu {prompt} dile ager gemini_reply.py-r motoi text-only reply
     (backward compatible).
  2) TTS mode   : {ttsText} -> stdout {audioBase64, mimeType: "audio/wav"}
     Sulafat gola + Dreamy style (Messenger ALvi Go 51 worker-er hুবহু style).
     Prothom TTS model fail/quota (429) hole ditiyo model try kore.

Key Secure Vault-e (custom.gemini), dynamic_credentials surrogate diye jay.
Key kokhono file/log/argv-te ashe na. Error-eo key/URL print hoy na.
"""
import base64
import io
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import read_json_response, url_with_surrogate_query_param

HOST = "generativelanguage.googleapis.com"
MODEL = "gemini-flash-lite-latest"

# Messenger worker-er hুবহু TTS setup (Sulafat + Dreamy, fallback model soho)
TTS_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"]
TTS_VOICE = "Sulafat"
# 2026-12-16 Dreamy restore: style prefix chara Sulafat default gola
# korkosh shonay (Murad report). Tai Murad-er pochonder exact Dreamy
# style instruction ferot, kintu chhoto + porishkar delimiter soho jate
# instruction pore na fele. Sample diye transcript-e jachai kora.
# 2026-12-17 Murad report: lomba English style instruction majhe majhe
# mukhe pore fele (30-40s English), abar style tulle Dreamy gola haray.
# Somadhan: Gemini TTS-er director-note structure — chhoto style note,
# colon, tarpor transcript. Murad-er exact Dreamy descriptor-gulo rakha,
# shudhu bakko chhoto. Tar upor pathanor age duration + transcript
# jachai: English shona gele ba osavabik lomba hole oi audio fele diye
# abar banano hoy (tts_mode dekho). Style kokhono prothom pochondo theke
# bad jay na; plain transcript shudhu sesh fallback.
DREAMY_STYLE = (
    "Say the following Bengali transcript exactly as written, in a soft, "
    "sweet adult woman's voice — dreamy and gentle, calm, natural "
    "conversational pacing, tender emotion, quiet affection, a faint "
    "smile in the voice, delicate pauses, like a real person speaking "
    "from the heart, not a robot: "
)
DREAMY_STYLE_ALT = (
    "In a soft, sweet, dreamy, gentle adult woman's voice, warm and "
    "tender with a faint smile, read only this Bengali transcript: "
)
import re

def clean_speak(text: str) -> str:
    t = re.sub(r"[A-Za-z]", " ", str(text or ""))
    t = re.sub(r"[\U0001F300-\U0001FAFF\u2600-\u27BF#*_`~|<>]", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    # signature alada kore rakho, pore seshe bosbe
    t = re.sub(r"এম\s*ডি\s*অ্যাসিস্ট্যান্ট[।.!?\s]*$", "", t).strip()
    parts = [p.strip() for p in re.split(r"[।.!?]+", t) if p.strip()]
    t = "। ".join(parts[:5])  # 2026-12-18: 5 bakko porjonto
    if t:
        t += "।"
    if len(re.findall(r"[\u0980-\u09FF]", t)) < 10:
        t = "আচ্ছা, আমি মুরাদ ভাইকে জানিয়ে দিচ্ছি।"
    return (t[:400].rstrip() + " এম ডি অ্যাসিস্ট্যান্ট।")  # 2026-12-18: 400 okkhor porjonto

# Chhoto media inline, boro media Files API diye (2026-12-16 Murad onumodon)
INLINE_MAX_BYTES = 8 * 1024 * 1024
MAX_MEDIA_BYTES = 64 * 1024 * 1024
MEDIA_MODEL = "gemini-3.8-flash"
# 2026-12-18 Murad: 3.8-flash-e thinkingLevel "low" (minimal 3.8-e
# error dey, tai kokhono na). Test-er jonno env diye medium/high
# chalano jay; production-e env na thakle low-i thakbe.
THINKING_LEVEL_38 = os.environ.get("GEMINI_38_THINKING_LEVEL", "low").strip().lower()
if THINKING_LEVEL_38 not in ("low", "medium", "high"):
    THINKING_LEVEL_38 = "low"
ALLOWED_MODELS = (MEDIA_MODEL, "gemini-3-flash-preview",
                  "gemini-3.5-flash-lite", MODEL)
FALLBACK_MODELS = ("gemini-3-flash-preview", "gemini-3.5-flash-lite", MODEL)
# 2026-12-18 Murad: model-er talika env/config file-e, code na chhuye
# bodlano jabe. models.json (ei folder-e) ba env GEMINI_IMAGE_MODELS /
# GEMINI_MEDIA_MODELS / GEMINI_TEXT_MODELS (comma diye alada).
# Chhobite gemini-3-flash-preview prothome, 3.8-flash fallback
# (3.8 bar bar 503/timeout dichhilo, preview protibar thik uttor diyeche).
MODELS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models.json")
_DEFAULT_CHAINS = {
    "imageModels": ["gemini-3.1-flash-lite", MODEL,
                    "gemini-3.5-flash-lite", "gemini-3-flash-preview",
                    MEDIA_MODEL, "gemini-3.6-flash", "gemini-3.5-flash"],
    # Gona/jog proshne shoktishali model prothome (2026-12-18 Murad).
    "imageCountingModels": ["gemini-3-flash-preview", "gemini-3.5-flash",
                    "gemini-3.1-flash-lite", MODEL,
                    "gemini-3.5-flash-lite", MEDIA_MODEL, "gemini-3.6-flash"],
    "mediaModels": [MEDIA_MODEL, "gemini-3-flash-preview",
                    "gemini-3.5-flash-lite", MODEL],
    "textModels": [MODEL, "gemini-3.5-flash-lite", "gemini-3-flash-preview"],
}
def _model_chain(key, env_name):
    raw = os.environ.get(env_name, "").strip()
    names = [x.strip() for x in raw.split(",") if x.strip()] if raw else []
    if not names:
        try:
            cfg = json.load(open(MODELS_FILE))
            v = cfg.get(key)
            if isinstance(v, list):
                names = [str(x).strip() for x in v if str(x).strip()]
        except Exception:
            names = []
    if not names:
        names = list(_DEFAULT_CHAINS[key])
    # Shudhu gemini-* name-i cholbe (config-e bhul/ajebaje name dhukle bad).
    names = [n for n in names if re.fullmatch(r"gemini-[a-z0-9.\-]+", n)]
    return names or list(_DEFAULT_CHAINS[key])
# IMAGE FAST (2026-12-17): gemini-3.8-flash-er free quota dine matro 20,
# sesh hole prottek chhobite 429+retry+503 ghure minute lege jeto.
# Quota-sesh model disk-e mone rakho, somoy na hole ar try-i koro na —
# shoja fast fallback (gemini-3-flash-preview) diye uttor jabe.
DEAD_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "model-dead.json")
def _dead():
    try:
        d = json.load(open(DEAD_FILE))
        return {k: v for k, v in d.items() if v > time.time()}
    except Exception:
        return {}
def _mark_dead(model, err):
    if "HTTP 429" not in (err or ""):
        return
    # 2026-12-18 Murad: shudhu "per day" quota hole 4 ghonta dead,
    # noile (per minute ityadi) matro 60 second — model taratari fire asbe.
    secs = 4 * 3600 if "per day" in (err or "").lower() else 60
    d = _dead(); d[model] = time.time() + secs
    try: json.dump(d, open(DEAD_FILE, "w"))
    except Exception: pass
def _shrink_image(raw, mime):
    """Boro chhobi 2048px JPEG-e namiye ano (2026-12-18 Murad) —
    haate lekha porar moto resolution thake."""
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(raw)); im.load()
        if max(im.size) <= 2048 and len(raw) <= 2500 * 1024:
            return raw, mime
        im = im.convert("RGB"); im.thumbnail((2048, 2048))
        out = io.BytesIO(); im.save(out, "JPEG", quality=82)
        return out.getvalue(), "image/jpeg"
    except Exception:
        return raw, mime


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def _real_error(exc, model):
    """Asol Gemini error ber koro — key/surrogate/URL kokhono na."""
    code = getattr(exc, "code", None)
    detail = ""
    try:
        body = exc.read().decode("utf-8", "replace")
        j = json.loads(body)
        e = j.get("error", {}) if isinstance(j, dict) else {}
        detail = " ".join(str(e.get(k, "")) for k in ("status", "message")).strip()
        if not detail:
            detail = body[:300]
    except Exception:
        detail = str(exc)[:300]
    detail = re.sub(r"(hsurr:[A-Za-z0-9._-]+|key=[^&\s]+|AIza[A-Za-z0-9._-]+)",
                    "[redacted]", detail)
    msg = f"Gemini error model={model} HTTP {code or ''}: {detail}".strip()[:600]
    print(msg, file=sys.stderr, flush=True)
    return msg


def _opener():
    return urllib.request.build_opener(urllib.request.ProxyHandler(), NoRedirect())


def call_gemini(model, body, timeout=90):
    """(data, error_str) ferot dey. Asol error stderr-e log hoy, key na."""
    url = url_with_surrogate_query_param(
        f"https://{HOST}/v1beta/models/{model}:generateContent",
        "custom.gemini",
        allowed_hosts=[HOST],
    )
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with _opener().open(request, timeout=timeout) as response:
            return read_json_response(response), None
    except Exception as exc:
        return None, _real_error(exc, model)


def upload_via_files_api(data: bytes, mime: str):
    """Boro file Files API (resumable) diye tule file_data part ferot dao.
    (part, file_name, error) — file_name pore delete-er jonno."""
    start_url = url_with_surrogate_query_param(
        f"https://{HOST}/upload/v1beta/files", "custom.gemini",
        allowed_hosts=[HOST])
    req = urllib.request.Request(
        start_url,
        data=json.dumps({"file": {"display_name": "whatsapp-media"}}).encode(),
        headers={
            "Content-Type": "application/json",
            "X-Goog-Upload-Protocol": "resumable",
            "X-Goog-Upload-Command": "start",
            "X-Goog-Upload-Header-Content-Length": str(len(data)),
            "X-Goog-Upload-Header-Content-Type": mime,
        }, method="POST")
    try:
        with _opener().open(req, timeout=60) as resp:
            upload_url = resp.headers.get("x-goog-upload-url") or resp.headers.get("X-Goog-Upload-URL")
            resp.read()
    except Exception as exc:
        return None, None, _real_error(exc, "files-api-start")
    if not upload_url or HOST not in upload_url:
        return None, None, "Files API upload URL asheni"
    up = urllib.request.Request(
        upload_url, data=data,
        headers={"Content-Length": str(len(data)),
                 "X-Goog-Upload-Offset": "0",
                 "X-Goog-Upload-Command": "upload, finalize"},
        method="POST")
    try:
        with _opener().open(up, timeout=180) as resp:
            info = read_json_response(resp).get("file", {})
    except Exception as exc:
        return None, None, _real_error(exc, "files-api-upload")
    name, uri = info.get("name"), info.get("uri")
    # Video/PDF process hote somoy lagte pare — ACTIVE na hole opekkha
    for _ in range(30):
        if info.get("state") in (None, "ACTIVE"):
            break
        time.sleep(4)
        get_url = url_with_surrogate_query_param(
            f"https://{HOST}/v1beta/{name}", "custom.gemini",
            allowed_hosts=[HOST])
        try:
            with _opener().open(urllib.request.Request(get_url), timeout=30) as resp:
                info = read_json_response(resp)
            uri = info.get("uri") or uri
        except Exception as exc:
            return None, name, _real_error(exc, "files-api-poll")
    if not uri:
        return None, name, "Files API file uri asheni"
    print(f"Files API upload ok: {name} state={info.get('state')} bytes={len(data)}",
          file=sys.stderr, flush=True)
    return {"file_data": {"mime_type": mime, "file_uri": uri}}, name, None


def delete_uploaded(name):
    if not name:
        return
    try:
        url = url_with_surrogate_query_param(
            f"https://{HOST}/v1beta/{name}", "custom.gemini",
            allowed_hosts=[HOST])
        with _opener().open(urllib.request.Request(url, method="DELETE"),
                             timeout=30) as resp:
            resp.read()
    except Exception:
        pass  # delete fail holeo reply atke na; file 48h-te nije muche jay


# 2026-12-18 Murad: dine kotobar kon model cholllo log-e gono.
# Quota reset midnight Pacific, tai date-o Pacific dhore gona hoy.
USAGE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                          "model-usage.json")
def _usage_today():
    try:
        from zoneinfo import ZoneInfo
        import datetime
        return datetime.datetime.now(ZoneInfo("America/Los_Angeles")).strftime("%Y-%m-%d")
    except Exception:
        return time.strftime("%Y-%m-%d", time.gmtime())
USAGE_CATEGORIES = ("image", "text", "voice", "video", "document",
                    "tts", "tts_validation")
def _usage_load():
    try:
        d = json.load(open(USAGE_FILE))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}
def _downgrade_total(day_data):
    dg = (day_data or {}).get("_downgrades", {})
    return int(dg.get("strong_to_lite", 0)) if isinstance(dg, dict) else 0
def _day_rollover(d, day):
    """Pacific din bodle gele ager diner sesh summary log-e dao
    (2026-12-18 Murad: diner seshe strong->lite downgrade songkhya),
    tarpor purono din fele dao. Helper proti message-e notun process,
    tai din bodlanor prothom call-ei summary ber hoy."""
    for old_day in sorted(k for k in d if k != day):
        old = d.get(old_day, {})
        parts = []
        for m, v in sorted(old.items()):
            if m.startswith("_") or not isinstance(v, dict):
                continue
            cats = ",".join(f"{k}:{cv['ok']}/{cv['calls']}"
                            for k, cv in sorted(v.get("by", {}).items()))
            parts.append(f"{m}={v.get('ok',0)}/{v.get('calls',0)}"
                         + (f"[{cats}]" if cats else ""))
        print(f"Day-end summary ({old_day} Pacific): "
              f"strong->lite downgrades={_downgrade_total(old)}; "
              f"{', '.join(parts)}", file=sys.stderr, flush=True)
    return {day: d.get(day, {})}
def _usage_log_line(day, day_data):
    parts = []
    for m, v in sorted(day_data.items()):
        if m.startswith("_") or not isinstance(v, dict):
            continue
        cats = ",".join(f"{k}:{cv['ok']}/{cv['calls']}"
                        for k, cv in sorted(v.get("by", {}).items()))
        parts.append(f"{m}={v.get('ok',0)}/{v.get('calls',0)}"
                     + (f"[{cats}]" if cats else ""))
    print(f"Model usage today ({day} Pacific): {', '.join(parts)}; "
          f"strong->lite downgrades today={_downgrade_total(day_data)}",
          file=sys.stderr, flush=True)
def _count_usage(model, ok, category="text"):
    # 2026-12-18 Murad: proti model-er daily usage alada category-te
    # gono — image, text, voice, TTS validation alada kore log-e.
    if category not in USAGE_CATEGORIES:
        category = "text"
    day = _usage_today()
    d = _day_rollover(_usage_load(), day)
    e = d[day].setdefault(model, {"calls": 0, "ok": 0, "by": {}})
    if "by" not in e:  # purono format migrate
        e["by"] = {}
    e["calls"] += 1
    if ok: e["ok"] += 1
    c = e["by"].setdefault(category, {"calls": 0, "ok": 0})
    c["calls"] += 1
    if ok: c["ok"] += 1
    try: json.dump(d, open(USAGE_FILE, "w"))
    except Exception: pass
    _usage_log_line(day, d[day])
    return d[day]
def _count_downgrade(to_model):
    """Gona proshne shoktishali model (preview/3.5-flash) quota/503/
    timeout-e bad giye lite-e namle dine kotobar holo gono
    (2026-12-18 Murad). Running total usage log-e, din seshe summary."""
    day = _usage_today()
    d = _day_rollover(_usage_load(), day)
    dg = d[day].setdefault("_downgrades", {"strong_to_lite": 0, "by": {}})
    dg["strong_to_lite"] = int(dg.get("strong_to_lite", 0)) + 1
    by = dg.setdefault("by", {})
    by[to_model] = int(by.get(to_model, 0)) + 1
    try: json.dump(d, open(USAGE_FILE, "w"))
    except Exception: pass
    print(f"Strong->lite downgrade: to={to_model} "
          f"today={dg['strong_to_lite']} ({day} Pacific)",
          file=sys.stderr, flush=True)
    return dg["strong_to_lite"]

# Chhobir uttore "mot N jon" ar talikar songkhya na mille ek dhap
# shoktishali model-e abar chalao (2026-12-18 Murad).
_STRENGTH = ["gemini-flash-lite-latest", "gemini-3.5-flash-lite",
             "gemini-3.1-flash-lite", "gemini-3.5-flash",
             "gemini-3.6-flash", "gemini-3-flash-preview",
             "gemini-3.8-flash"]
_BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")
def _count_mismatch(text):
    """(total, list_count) ferot dao jodi na mile, noile None."""
    t = str(text or "").translate(_BN_DIGITS)
    # Model majhe majhe nije shudhre seshe asol mot bole — sesher-tai nao.
    ms = re.findall(r"(?:মোট|total)\s*(\d+)\s*(?:জন|টি|টা|people|person)?", t, re.I)
    if not ms:
        ms = re.findall(r"(\d+)\s*জন", t)
    if not ms:
        return None
    total = int(ms[-1])
    items = re.findall(r"(?:^|\n)\s*(\d{1,2})\s*[.)।:：-]", t)
    if not items:
        items = re.findall(r"(?:^|\s)(\d{1,2})\s*[.)]\s", t)
    nums = [int(x) for x in items]
    # talika 1 theke shuru holei gonona bhorosa joggo
    if not nums or nums[0] != 1:
        return None
    list_count = max(nums) if nums == list(range(1, max(nums) + 1)) else len(set(nums))
    if total != list_count:
        return total, list_count
    return None
def _extract_total(text):
    """Uttor theke prodhan mot songkhya ber koro, noile None."""
    t = str(text or "").translate(_BN_DIGITS)
    for pat in (r"(?:মোট|সর্বমোট|total)\s*(?:হলো|হবে|:|=)?\s*(\d+)",
                r"(?:যোগফল|sum)\s*(?:হলো|হবে|:|=)?\s*(\d+)",
                r"(\d+)\s*(?:জন|people|person)",
                r"=\s*(\d+)\s*(?:[।.]|$)"):
        ms = re.findall(pat, t, re.I)
        if ms:
            return int(ms[-1])  # sesher mot-i model-er shesh kotha
    return None
_BN_OUT = str.maketrans("0123456789", "০১২৩৪৫৬৭৮৯")
def _uncertainty_line(first, second, unit="জন"):
    """Lite dubar chaliye duto uttor na mille sotorko line.
    N = duto uttorer range (ekta songkhya baniye bola na)."""
    lo, hi = sorted((int(first), int(second)))
    rng = f"{lo}–{hi}".translate(_BN_OUT)
    return f"আনুমানিক {rng} {unit}, ঠিক সংখ্যা নিশ্চিত না।"
def _stronger_model(current):
    try:
        i = _STRENGTH.index(current)
    except ValueError:
        return None
    dead = _dead()
    for cand in _STRENGTH[i + 1:]:
        if cand not in dead:
            return cand
    return None

# Sesh bhorsha: Cloudflare Workers AI vision (free 10,000 neurons/day).
# Murad-er Cloudflare account id + API token env-e lagbe
# (CF_ACCOUNT_ID, CF_API_TOKEN) — chat-e kokhono na. Na thakle chupchap skip.
def _cloudflare_vision(prompt, media_b64, mime):
    acct = os.environ.get("CF_ACCOUNT_ID", "").strip()
    token = os.environ.get("CF_API_TOKEN", "").strip()
    if not acct or not token or not media_b64:
        return None, "cloudflare-not-configured"
    model = "@cf/mistralai/mistral-small-3.1-24b-instruct"
    try:
        cfg = json.load(open(MODELS_FILE))
        model = str(cfg.get("cloudflareVisionModel") or model)
    except Exception:
        pass
    url = f"https://api.cloudflare.com/client/v4/accounts/{acct}/ai/run/{model}"
    body = {"messages": [{"role": "user", "content": [
        {"type": "text", "text": prompt},
        {"type": "image_url",
         "image_url": {"url": f"data:{mime};base64,{media_b64}"}}]}],
        "max_tokens": 1024}
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {token}"}, method="POST")
    try:
        with _opener().open(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
        text = ""
        r = data.get("result", {}) if isinstance(data, dict) else {}
        text = r.get("response") or ""
        if not text and r.get("choices"):
            text = r["choices"][0].get("message", {}).get("content", "")
        if text:
            return str(text).strip(), None
        return None, "cloudflare-faka-reply"
    except Exception as exc:
        code = getattr(exc, "code", "")
        print(f"Cloudflare vision error HTTP {code}", file=sys.stderr, flush=True)
        return None, f"cloudflare-http-{code}"



# 2026-12-18 Murad: "kotojon/koyta/jog/songkhya" dhoroner proshne
# shoktishali model (preview, 3.5-flash) prothome, quota sesh hole lite.
# Baki sob chhobite lite prothome (3.1-flash-lite).
_COUNTING_RE = re.compile(
    r"কতজন|কয়জন|কয়টা|কতটা|কতগুলো|কতটি|যোগ|সংখ্যা|গুন|গণনা|মোট কত|"
    r"koyjon|kotojon|koyta|kotota|jogfol|jog\b|songkhya|gono|"
    r"how many|count|total|sum|add up", re.I)
def _is_counting_question(payload, prompt):
    # Asol user caption/text thakle setai bichar; system prompt-e gona
    # nirdesh sobsomoy thake bole prompt diye bichar korle sob-i counting
    # hoye jeto. Caption field na thakle (internal extract) prompt dekho.
    user_text = str(payload.get("caption", "") or payload.get("userText", ""))
    if "caption" in payload or "userText" in payload:
        return bool(_COUNTING_RE.search(user_text))
    return bool(_COUNTING_RE.search(prompt or ""))
_BLUR_NOTE = "ঝাপসা অংশে ১-২ জন বাদ পড়তে পারে।"
def _maybe_blur_note(text, payload):
    """Jhapsa note shudhu tokhon (2026-12-18 Murad, ager 8+ niyom
    kora holo): gona 10-er beshi, BA model nije osposhto boleche.
    Caption-e "jhapsa" thaklei note na. Shudhu user-facing uttore;
    internal JSON extract-e na."""
    if not payload.get("userFacingImage"):
        return text
    cap = str(payload.get("caption", "") or "")
    t = str(text or "")
    if "ঠিক সংখ্যা নিশ্চিত না" in t:
        return text  # onishchoyota line-i ache, dobol note na
    # Model nije osposhto boleche kina — shudhu uttorer lekha dekho.
    unclear = bool(re.search(
        r"ঝাপসা|অস্পষ্ট|blurry|blurred|unclear|"
        r"স্পষ্ট (?:বোঝা|দেখা) যাচ্ছে না|ঠিকমতো (?:বোঝা|দেখা) যাচ্ছে না",
        t, re.I))
    crowd = False
    total = _extract_total(t)
    if total is not None and total > 10 and \
            re.search(r"জন|মানুষ|manush|people|person", t, re.I):
        crowd = True  # circle/jinish gonay "jon bad" note manay na
    if not (unclear or crowd) or _BLUR_NOTE in t:
        return text
    # Voice JSON hole reply field-er vitore note dao, JSON bhangbe na.
    try:
        j = json.loads(t[t.index("{"):t.rindex("}") + 1])
        if isinstance(j, dict) and j.get("reply"):
            if _BLUR_NOTE not in str(j["reply"]):
                j["reply"] = str(j["reply"]).rstrip() + "\n" + _BLUR_NOTE
            return json.dumps(j, ensure_ascii=False)
    except Exception:
        pass
    return t.rstrip() + "\n" + _BLUR_NOTE

def reply_mode(payload) -> int:
    prompt = str(payload.get("prompt", "")).strip()
    if not prompt:
        print(json.dumps({"error": "prompt faka"}))
        return 1
    parts = [{"text": prompt}]
    via = "text"
    uploaded_name = None
    media_b64 = payload.get("mediaBase64")
    if media_b64:
        mime = str(payload.get("mimeType", "")).strip().lower().split(";")[0].strip()
        if not mime:
            print(json.dumps({"error": "media thakle mimeType lagbe"}))
            return 1
        if mime.startswith("image/"):
            try:
                raw0 = base64.b64decode(media_b64)
                raw0, mime = _shrink_image(raw0, mime)
                media_b64 = base64.b64encode(raw0).decode()
            except Exception:
                pass
        approx_bytes = len(media_b64) * 3 // 4
        if approx_bytes > MAX_MEDIA_BYTES:
            print(json.dumps({"error": f"media khub boro ({approx_bytes} bytes, sima {MAX_MEDIA_BYTES})"}))
            return 1
        if approx_bytes > INLINE_MAX_BYTES:
            try:
                raw = base64.b64decode(media_b64)
            except Exception:
                print(json.dumps({"error": "media base64 thik na"}))
                return 1
            part, uploaded_name, err = upload_via_files_api(raw, mime)
            if err:
                print(json.dumps({"error": err}, ensure_ascii=False))
                return 1
            parts.append(part)
            via = "files_api"
        else:
            parts.append({"inline_data": {"mime_type": mime, "data": media_b64}})
            via = "inline"

    # Model chain models.json/env theke (code na chhuye bodlano jay).
    # Chhobi: gemini-3-flash-preview prothome, 3.8-flash fallback.
    # Onno media (video/PDF/voice): 3.8-flash prothome. Text: halka model.
    mime0 = str(payload.get("mimeType", "")).lower()
    is_image = bool(media_b64) and mime0.startswith("image/")
    if is_image:
        usage_cat = "image"
    elif media_b64 and mime0.startswith("audio/"):
        usage_cat = "voice"
    elif media_b64 and mime0.startswith("video/"):
        usage_cat = "video"
    elif media_b64:
        usage_cat = "document"
    else:
        usage_cat = "text"
    counting_q = is_image and _is_counting_question(payload, prompt)
    if counting_q:
        chain0 = _model_chain("imageCountingModels",
                              "GEMINI_IMAGE_COUNTING_MODELS")
        print(f"Image counting route: {chain0}", file=sys.stderr, flush=True)
    elif is_image:
        chain0 = _model_chain("imageModels", "GEMINI_IMAGE_MODELS")
    elif media_b64:
        chain0 = _model_chain("mediaModels", "GEMINI_MEDIA_MODELS")
    else:
        chain0 = _model_chain("textModels", "GEMINI_TEXT_MODELS")
    # Payload-e nirdishto model chaile seta chain-er prothome bosbe,
    # kintu chhobir khetre na — chhobir order config-i thik korbe.
    want = str(payload.get("model", "")).strip()
    if want and not is_image and re.fullmatch(r"gemini-[a-z0-9.\-]+", want):
        chain0 = [want] + [m for m in chain0 if m != want]
    # Quota-sesh (dead) model skip. Chhobite boro/lite sob model-er
    # timeout 15s (2026-12-18 Murad) — jhule thakle songe songe porer
    # model. Video/PDF 90s, text 45s ager motoi.
    if is_image:
        tmo = 15
        try:
            cfg_t = json.load(open(MODELS_FILE)).get("imageTimeoutSeconds")
            if isinstance(cfg_t, (int, float)) and 5 <= cfg_t <= 60:
                tmo = cfg_t
        except Exception:
            pass
    else:
        tmo = 90 if (mime0.startswith("video/") or mime0 == "application/pdf") else 45
    dead = _dead()
    chain = [m for m in dict.fromkeys(chain0) if m not in dead] or chain0[:1]
    # Gona proshne shoktishali model (preview, 3.5-flash) quota seshe
    # dead thakle ba fail korle lite-e nama = downgrade (2026-12-18
    # Murad): dine gono, ar lite diye dubar chaliye miliye dekho.
    STRONG_COUNTING = ("gemini-3-flash-preview", "gemini-3.5-flash")
    strong_blocked = counting_q and any(
        m in dead for m in chain0 if m in STRONG_COUNTING)
    downgraded = False
    attempts = []; data, err, used = None, None, chain[0]
    t_start = time.time()
    for m in chain:
        used = m
        if counting_q and "lite" in m and strong_blocked and not downgraded:
            downgraded = True
            _count_downgrade(m)
        # Retry niyom: chhobite 503 pele retry NA, songe songe porer model
        # (2026-12-18 Murad). 429(per-minute) hole 3s porpor aro 2 bar.
        # Chhobi chhara media-te 3.8-flash 503/429(per-minute)-e retry ager motoi.
        # 429(per-day) hole kokhonoi retry na — shoja fallback.
        tries = 3 if (is_image or m == MEDIA_MODEL) else 1
        for attempt in range(1, tries + 1):
            body = {"contents": [{"parts": parts}]}
            if m == MEDIA_MODEL:
                body["generationConfig"] = {
                    "thinkingConfig": {"thinkingLevel": THINKING_LEVEL_38}}
            data, err = call_gemini(m, body, timeout=tmo)
            _count_usage(m, not err, usage_cat)
            attempts.append({"model": m, "try": attempt, "error": err})
            if not err:
                break
            e = err or ""
            if is_image:
                retryable = ("HTTP 429" in e and "per day" not in e.lower())
            else:
                retryable = (m == MEDIA_MODEL and
                             ("HTTP 503" in e or
                              ("HTTP 429" in e and "per day" not in e.lower())))
            if attempt < tries and retryable:
                print(f"Retry {m} {attempt}/2, 3s por: {e[:160]}",
                      file=sys.stderr, flush=True)
                time.sleep(3)
                continue
            break
        if not err:
            break
        if counting_q and m in STRONG_COUNTING:
            strong_blocked = True
        _mark_dead(m, err)
    secs = round(time.time() - t_start, 1)
    # Proti request-e log: kon model uttor dilo + koto second laglo.
    print(f"Gemini request done model={used} seconds={secs} via={via} "
          f"attempts={len(attempts)} ok={not err}",
          file=sys.stderr, flush=True)
    # Sob Gemini fail + chhobi hole sesh bhorsha Cloudflare vision.
    if err and is_image:
        cf_text, cf_err = _cloudflare_vision(prompt, media_b64,
                                             str(payload.get("mimeType", "image/jpeg")))
        attempts.append({"model": "cloudflare-mistral-small-3.1",
                         "try": 1, "error": cf_err})
        if cf_err != "cloudflare-not-configured":
            _count_usage("cloudflare-mistral-small-3.1", bool(cf_text), "image")
        if cf_text:
            print(f"Gemini request done model=cloudflare-mistral-small-3.1 "
                  f"seconds={round(time.time()-t_start,1)} via=cloudflare "
                  f"attempts={len(attempts)} ok=True",
                  file=sys.stderr, flush=True)
            delete_uploaded(uploaded_name)
            print(json.dumps({"text": _maybe_blur_note(cf_text, payload),
                              "model": "cloudflare-mistral-small-3.1",
                              "via": "cloudflare",
                              "seconds": round(time.time()-t_start, 1),
                              "attempts": attempts}, ensure_ascii=False))
            return 0
    if err:
        delete_uploaded(uploaded_name)
        print(json.dumps({"error": err, "model": used, "via": via,
                          "seconds": secs,
                          "attempts": attempts}, ensure_ascii=False))
        return 1
    def _extract(d):
        t = ""
        try:
            for part in d["candidates"][0]["content"]["parts"]:
                if part.get("text"):
                    t += part["text"]
        except Exception:
            pass
        return t.strip()
    text = _extract(data)
    if not text:
        delete_uploaded(uploaded_name)
        print(json.dumps({"error": "Gemini faka reply diyeche", "model": used,
                          "via": via, "seconds": secs,
                          "attempts": attempts}, ensure_ascii=False))
        return 1
    # Quota seshe gona lite-e namle lite diye dubar chalao (2026-12-18
    # Murad). Duto mot na mille "anumaanik N jon, thik songkhya
    # nishchit na" — N holo duto uttorer range, banano ekta songkhya na.
    lite_uncertain = False
    if is_image and counting_q and downgraded and "lite" in used:
        body = {"contents": [{"parts": parts}]}
        d2, e2 = call_gemini(used, body, timeout=tmo)
        _count_usage(used, not e2, "image")
        attempts.append({"model": used, "try": 2, "error": e2,
                         "rerun": "lite-double-check"})
        if e2:
            _mark_dead(used, e2)
            print(f"Lite double-check fail model={used}: {e2[:160]}",
                  file=sys.stderr, flush=True)
        else:
            t2 = _extract(d2)
            n1, n2 = _extract_total(text), _extract_total(t2)
            print(f"Lite double-check model={used} first={n1} second={n2} "
                  f"match={n1 == n2}", file=sys.stderr, flush=True)
            if n1 is not None and n2 is not None and n1 != n2:
                lite_uncertain = True
                unit = "জন" if re.search(
                    r"জন|মানুষ|manush|people|person|কতজন|কয়জন",
                    str(payload.get("caption", "")) + " " + text, re.I) else "টা"
                line = _uncertainty_line(n1, n2, unit)
                # Voice JSON hole reply-r vitore line, JSON bhangbe na.
                try:
                    j = json.loads(text[text.index("{"):text.rindex("}") + 1])
                    if isinstance(j, dict) and j.get("reply"):
                        j["reply"] = line + "\n" + str(j["reply"])
                        text = json.dumps(j, ensure_ascii=False)
                    else:
                        raise ValueError
                except Exception:
                    text = line + "\n" + text
        secs = round(time.time() - t_start, 1)
    # Chhobir uttore mot vs talika na mille ek dhap shoktishali model-e rerun.
    # Lite double-check-e onishchoyota berole ar rerun na (quota-o nai).
    if is_image and not lite_uncertain:
        mm = _count_mismatch(text)
        if mm:
            stronger = _stronger_model(used)
            print(f"Count mismatch mot={mm[0]} talika={mm[1]} model={used} "
                  f"rerun={stronger}", file=sys.stderr, flush=True)
            if stronger:
                body = {"contents": [{"parts": parts}]}
                if stronger == MEDIA_MODEL:
                    body["generationConfig"] = {
                        "thinkingConfig": {"thinkingLevel": THINKING_LEVEL_38}}
                d2, e2 = call_gemini(stronger, body, timeout=tmo)
                _count_usage(stronger, not e2, "image")
                attempts.append({"model": stronger, "try": 1, "error": e2,
                                 "rerun": "count-mismatch"})
                if not e2:
                    t2 = _extract(d2)
                    if t2:
                        text, used = t2, stronger
                else:
                    _mark_dead(stronger, e2)
            secs = round(time.time() - t_start, 1)
    delete_uploaded(uploaded_name)
    text = _maybe_blur_note(text, payload) if is_image else text
    print(json.dumps({"text": text, "model": used, "via": via,
                      "seconds": secs,
                      "attempts": attempts}, ensure_ascii=False))
    return 0


def pcm_to_wav(pcm: bytes, sample_rate: int = 24000) -> bytes:
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + len(pcm), b"WAVE",
        b"fmt ", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16,
        b"data", len(pcm),
    )
    return header + pcm


def _wav_seconds(wav: bytes) -> float:
    # PCM16 mono 24kHz: proti second-e 48000 byte (+44 header)
    return max(0.0, (len(wav) - 44) / 48000.0)


def _transcript_ok(wav: bytes, speak: str):
    """Audio shune transcript nao; English instruction shona gele False.
    Jachai nije fail hole None (tokhon duration-i bhorosa)."""
    body = {"contents": [{"parts": [
        {"text": "Transcribe this audio exactly as spoken, in the original "
                 "language and script. Output only the transcript."},
        {"inline_data": {"mime_type": "audio/wav",
                         "data": base64.b64encode(wav).decode("ascii")}},
    ]}]}
    data, err = call_gemini(MODEL, body, timeout=60)
    _count_usage(MODEL, not err, "tts_validation")
    if err:
        return None, ""
    try:
        heard = "".join(p.get("text", "") for p in
                        data["candidates"][0]["content"]["parts"]).strip()
    except Exception:
        return None, ""
    if not heard:
        return None, ""
    latin = len(re.findall(r"[A-Za-z]", heard))
    bengali = len(re.findall(r"[\u0980-\u09FF]", heard))
    leak_words = re.search(
        r"soft|sweet|dreamy|gentle|transcript|exactly|voice|woman|robot|"
        r"following|read|speak|Bengali", heard, re.I)
    ok = latin <= 4 and not leak_words and bengali >= 8
    return ok, heard


def tts_mode(payload) -> int:
    speak = clean_speak(payload.get("ttsText", ""))
    # Savabik goti ~13 Bangla okkhor/second, dreamy dhire holeo ~7.
    # Er cheye onek lomba mane style instruction mukhe poreche.
    max_seconds = len(re.findall(r"[\u0980-\u09FF]", speak)) / 6.0 + 3.0
    # Prothome Dreamy style-i (Murad-er pochondo), duto model-e; plain
    # transcript shudhu ekdom sesh fallback — English leak-er cheye
    # plain Sulafat bhalo, kintu Dreamy-i age sujog pabe.
    attempts = [
        (TTS_MODELS[0], DREAMY_STYLE),
        (TTS_MODELS[0], DREAMY_STYLE_ALT),
        (TTS_MODELS[1], DREAMY_STYLE),
        (TTS_MODELS[1], DREAMY_STYLE_ALT),
        (TTS_MODELS[0], ""),
        (TTS_MODELS[1], ""),
    ]
    last_err = "TTS fail"
    quota_dead = set()
    for model, style in attempts:
        if model in quota_dead:
            continue
        body = {
            "contents": [{"parts": [{"text": style + speak}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": TTS_VOICE}}
                },
            },
        }
        data, err = call_gemini(model, body, timeout=60)
        _count_usage(model, not err, "tts")
        if err:
            last_err = err
            if "HTTP 429" in err:
                quota_dead.add(model)  # quota sesh model-e bar bar try na
            continue
        try:
            inline = data["candidates"][0]["content"]["parts"][0]["inlineData"]
            raw = base64.b64decode(inline["data"])
        except Exception:
            last_err = "TTS faka audio diyeche"
            continue
        if not raw:
            last_err = "TTS faka audio diyeche"
            continue
        wav = raw if raw[:4] == b"RIFF" else pcm_to_wav(raw, 24000)
        secs = _wav_seconds(wav)
        if secs > max_seconds:
            last_err = (f"TTS leak sondeho: {secs:.1f}s > sima "
                        f"{max_seconds:.1f}s, fele dilam")
            print(last_err, file=sys.stderr, flush=True)
            continue
        ok, heard = _transcript_ok(wav, speak)
        if ok is False:
            last_err = f"TTS transcript-e English/leak: {heard[:120]}"
            print(last_err, file=sys.stderr, flush=True)
            continue
        print(f"TTS ok model={model} style={'dreamy' if style else 'plain'} "
              f"secs={secs:.1f} transcript={'ok' if ok else 'skip'}",
              file=sys.stderr, flush=True)
        print(json.dumps({
            "audioBase64": base64.b64encode(wav).decode("ascii"),
            "mimeType": "audio/wav",
            "model": model, "seconds": round(secs, 1),
            "style": "dreamy" if style else "plain",
            "transcript": heard,
        }, ensure_ascii=False))
        return 0
    print(json.dumps({"error": last_err}, ensure_ascii=False))
    return 1


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            raise ValueError
    except Exception:
        print(json.dumps({"error": "stdin-e JSON lagbe"}))
        return 1
    if payload.get("ttsText"):
        return tts_mode(payload)
    return reply_mode(payload)


if __name__ == "__main__":
    sys.exit(main())
