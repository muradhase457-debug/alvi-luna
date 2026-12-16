// alvi-luna — Luna-style comment-to-DM agent for the "ALvi Go 51" Facebook Page.
// Plain Cloudflare Worker, no framework. Static PDF served from ./public.
//
// Flow (soft-gate):
//   1. Someone comments "Done" on a Page post.
//   2. Worker posts a public Bangla reply under the comment.
//   3. Worker sends a private-reply DM asking them to Follow the Page,
//      with a "Follow korechi ✅" postback button.
//   4. When they tap the button, Worker sends a DM with the PDF link.
//
// Facebook CANNOT verify whether someone follows a Page, so there is NO
// follow-verification step anywhere in this code. The confirm button is the
// commenter's own confirmation, by design. Never add one.
//
// Secrets come only from environment variables (set in Cloudflare):
//   VERIFY_TOKEN       — webhook verify token (you choose it)
//   APP_SECRET         — Facebook App secret (for X-Hub-Signature-256)
//   PAGE_ACCESS_TOKEN  — Page access token for "ALvi Go 51"
//   GEMINI_API_KEY     — Gemini API key for AI replies (Murad sets it himself
//                        in Cloudflare; never in code, never in chat)
// No secret is hardcoded here and none is ever written to logs.

const GRAPH_VERSION = "v21.0";
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

const PDF_PATH = "/500-prompts.pdf";
const POSTBACK_PAYLOAD = "LUNA_FOLLOWED";

// ---- Bangla UI text (exact, as specified) ----
const PUBLIC_REPLY = "ধন্যবাদ! ইনবক্স চেক করো ✅";
const DM_STEP1_TEXT =
  "ধন্যবাদ! 🙏 ৫০০ Prompts-এর PDF পেতে প্রথমে আমাদের Page-টি Follow করো, তারপর নিচের বাটনে ট্যাপ করো — সাথে সাথে PDF পেয়ে যাবে।";
const DM_BUTTON_TITLE = "Follow korechi ✅";
const DM_PDF_TEXT = "নাও, তোমার ৫০০ Prompts! 📚";

// "Done" as a standalone word, case-insensitive ("Done", "done", "DONE", "Done ✅").
const DONE_RE = /\bdone\b/i;

// ---------- signature verification (HMAC-SHA256, constant-time compare) ----------

function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignature(secret, rawBody, signatureHeader) {
  if (!secret) return false;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expectedHex = signatureHeader.slice("sha256=".length);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const actualHex = [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return timingSafeEqualHex(actualHex, expectedHex);
}

// ---------- Graph API ----------

async function graphPost(env, path, body) {
  try { if (globalThis.__xrayTrace && body && body.message && body.message.text) globalThis.__xrayTrace.replyPreview = String(body.message.text).slice(0, 300); } catch {}
  const token = env.PAGE_ACCESS_TOKEN;
  if (!token) {
    // Honest state: without a Page token nothing can be sent. Log and move on;
    // the webhook itself must never crash because of this.
    console.error(`[luna] PAGE_ACCESS_TOKEN is not configured; skipping Graph call to ${path}`);
    return null;
  }
  // The token travels as a query param (Graph API convention). It is never
  // written to logs — only the path, HTTP status and error text are logged.
  const url = `${GRAPH_BASE}${path}?access_token=${encodeURIComponent(token)}`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error(`[luna] Graph call failed (network): ${path} — ${String(err)}`);
    return null;
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = await res.text();
    } catch {
      // ignore read errors; the status alone is enough
    }
    console.error(`[luna] Graph call ${path} failed: HTTP ${res.status} ${detail.slice(0, 500)}`);
    return null;
  }
  try {
    return await res.json();
  } catch {
    return {};
  }
}

// Public URL of the PDF on this Worker's own domain (env.PDF_URL overrides it).
function publicPdfUrl(request, env) {
  if (env.PDF_URL) return env.PDF_URL;
  return new URL(PDF_PATH, request.url).href;
}

// ---------- event handlers ----------

async function handleComment(env, value) {
  const text = value.message || "";
  if (!DONE_RE.test(text)) return; // not a "Done" comment — ignore it
  const commentId = value.comment_id;
  if (!commentId) return;

  // 1) Public reply under the comment.
  await graphPost(env, `/${commentId}/comments`, { message: PUBLIC_REPLY });

  // 2) Private-reply DM with the follow ask + confirm button.
  // NOTE: a private reply is allowed in response to a comment regardless of
  // the 24-hour Messenger messaging window, so no window check is needed here.
  await graphPost(env, `/${commentId}/private_replies`, {
    message: {
      attachment: {
        type: "template",
        payload: {
          template_type: "button",
          text: DM_STEP1_TEXT,
          buttons: [{ type: "postback", title: DM_BUTTON_TITLE, payload: POSTBACK_PAYLOAD }],
        },
      },
    },
  });
}

async function handlePostback(env, request, messaging) {
  const postback = messaging.postback || {};
  if (postback.payload !== POSTBACK_PAYLOAD) return; // not our button — ignore
  const senderId = messaging.sender && messaging.sender.id;
  if (!senderId) return;
  const pdfUrl = publicPdfUrl(request, env);
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    messaging_type: "RESPONSE",
    message: { text: `${DM_PDF_TEXT}\n${pdfUrl}` },
  });
}


// ---------- AI reply (Gemini) ----------
// Text DM that is not the "Done" keyword gets a Gemini reply. The Done/PDF
// flow above is untouched. Safeguards are best-effort in Worker memory
// (per-isolate): 60s cooldown per sender, 100 AI replies/day. For a hard
// global cap, move these counters to Cloudflare KV later.
const AI_MODEL = "gemini-flash-lite-latest";
const AI_COOLDOWN_MS = 60_000;
const AI_DAILY_CAP = 100;
const aiLastReplyAt = new Map();
let aiDay = "";
let aiCountToday = 0;

// Voice reply: voice note ele ba manush voice chaile, text reply-r pasapashi
// Gemini TTS diye banano voice message-o jabe. Ek-i GEMINI_API_KEY, Worker
// thekei chole, extra server lage na. TTS fail hole text reply thakbei.
// Prothom model-er free quota sesh (429) hole ditiyo model-e jabe, jate
// voice uttor bondho na hoy. Dui model-ei ek-i Sulafat gola + Dreamy style.
const TTS_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-2.5-flash-preview-tts"];
const TTS_VOICE = "Sulafat"; // Murad-er pochondo: Dreamy style
const TTS_STYLE =
  "Speak the Bengali transcript below as a sweet adult woman in a dreamy, soft, " +
  "almost whispering voice, slow and gentle like a lullaby, full of tender emotion " +
  "and quiet affection. Let the words float softly with delicate pauses, a faint " +
  "smile in the voice, calm and enchanting. Clearly a grown woman, cute and " +
  "mayabi in feeling but mature. Sound like a real person speaking lovingly from " +
  "the heart, never robotic. Do not read these instructions aloud; speak only " +
  "the transcript.\n\nTranscript:\n";
const WANTS_VOICE_RE =
  /voice|ভয়েস|audio|অডিও|কণ্ঠ|শুনিয়ে|শুনতে চাই|বলে শোনাও|শোনাও তো/i;

async function geminiReply(env, userText, audioPart, wantVoice, imagePart, videoPart) {
  const key = env.GEMINI_API_KEY;
  if (!key) {
    console.error("[luna] GEMINI_API_KEY is not configured; skipping AI reply");
    return null;
  }
  const prompt =
    "Tumi Murad boser Facebook Page 'ALvi Go 51'-er assistant. " +
    "Bangla/Banglish-e chhoto, misti, bondhusulov reply dao. " +
    "Manush jevabe boleche (tui/tumi/apni, Bangla ba Banglish) sevabei miliye bolo. " +
    "Dam, stock, delivery ba order niye nije theke kichu baniye bolbe na — " +
    "bolbe Murad confirm kore janabe. Keu PDF chaile bolbe post-e 'Done' comment korte.\n" +
    (audioPart
      ? "Niche ekta voice message ache. Mon diye shune bujhe tar uttor dao. " +
        "Voice-e ja bola hoyeche ta hubuhu tule dio na, sudhu sundor kore jobab dao."
      : imagePart
        ? "Niche ekta chhobi ache. Chhobita bhalo kore dekhe bujhe olpo kothay " +
          "(2-4 line, boro rochona na) sundor kore sothik uttor dao — chhobite ki ache, " +
          "ki kaje lage, seta sohoj kore bujhiye bolo. " +
          (userText.trim()
            ? "Manush chhobir sathe likheche: " + userText.slice(0, 1000) +
              " — ei proshner-i uttor dao chhobi dekhe."
            : "Manush kichu lekheni, tai chhobita ki setai sundor kore bolo.") +
          " Chhobi bujhte na parle ba nischit na hole baniye bolbe na, sweekar korbe. " +
          "Chhobir manush ke seta chenar chesta korbe na."
        : videoPart
          ? "Niche ekta video ache. Video-ta bhalo kore dekhe-shune bujhe olpo kothay " +
            "(2-4 line, boro rochona na) sundor kore sothik uttor dao — video-te ki " +
            "ghotche, ki kaje lage, seta sohoj kore bujhiye bolo. " +
            (userText.trim()
              ? "Manush video-r sathe likheche: " + userText.slice(0, 1000) +
                " — ei proshner-i uttor dao video dekhe."
              : "Manush kichu lekheni, tai video-te ki ache setai sundor kore bolo.") +
            " Video bujhte na parle ba nischit na hole baniye bolbe na, sweekar korbe. " +
            "Video-r manush ke seta chenar chesta korbe na."
          : "Message: " + userText.slice(0, 1000)) +
    (wantVoice
      ? "\nReply-ta voice message-eo bola hobe. Sudhu ei JSON dao, ar kichu na: " +
        '{"reply":"likha reply","speak":"sei eki kotha Bangla horofe, emoji ba link chara, mukhe bolar moto kore"}'
      : "");
  let res;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${AI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ parts: (audioPart || imagePart || videoPart) ? [{ text: prompt }, audioPart || imagePart || videoPart] : [{ text: prompt }] }] }),
      },
    );
  } catch (err) {
    console.error(`[luna] Gemini call failed (network): ${String(err)}`);
    return null;
  }
  if (!res.ok) {
    console.error(`[luna] Gemini call failed: HTTP ${res.status}`);
    return null;
  }
  const j = await res.json().catch(() => null);
  const raw = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw) return null;
  const text = raw.trim().slice(0, 1500);
  if (!wantVoice) return { text, speak: null };
  // Voice chaile JSON ashar kotha; na ele likha reply-tai mukhe bola hobe.
  try {
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(m ? m[0] : text);
    if (parsed && parsed.reply) {
      return {
        text: String(parsed.reply).trim().slice(0, 1500),
        speak: String(parsed.speak || parsed.reply).trim().slice(0, 600),
      };
    }
  } catch {
    // JSON na hole niche fallback
  }
  return { text, speak: text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").slice(0, 600) };
}

// Reply text -> voice (Gemini TTS). WAV bytes ferot dey, fail hole null.
// Prothom model fail/quota-sesh hole ditiyo model try kore.
async function geminiTts(env, speakText) {
  const key = env.GEMINI_API_KEY;
  if (!key || !speakText) return null;
  for (const model of TTS_MODELS) {
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: TTS_STYLE + speakText }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
            },
          }),
        },
      );
    } catch (err) {
      console.error(`[luna] TTS call failed (${model}, network): ${String(err)}`);
      continue;
    }
    if (!res.ok) {
      console.error(`[luna] TTS call failed (${model}): HTTP ${res.status}`);
      continue;
    }
    const j = await res.json().catch(() => null);
    const inline = j?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline || !inline.data) continue;
    const bin = atob(inline.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    // Gemini sadharonoto puro WAV dey; raw PCM ele WAV header bosiye dao.
    const isWav = bytes.length > 4 && bytes[0] === 0x52 && bytes[1] === 0x49; // "RI"
    return isWav ? bytes : pcmToWav(bytes, 24000);
  }
  return null;
}

function pcmToWav(pcm, sampleRate) {
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const wstr = (off, s) => { for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i); };
  wstr(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); wstr(8, "WAVE");
  wstr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); wstr(36, "data"); v.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

// Voice message pathao (multipart upload). Fail holeo text reply agei geche.
async function sendVoice(env, senderId, wavBytes) {
  const token = env.PAGE_ACCESS_TOKEN;
  if (!token || !wavBytes) return false;
  const form = new FormData();
  form.append("recipient", JSON.stringify({ id: senderId }));
  form.append("messaging_type", "RESPONSE");
  form.append("message", JSON.stringify({
    attachment: { type: "audio", payload: { is_reusable: false } },
  }));
  form.append("filedata", new Blob([wavBytes], { type: "audio/wav" }), "reply.wav");
  try {
    const res = await fetch(`${GRAPH_BASE}/me/messages?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      body: form,
    });
    if (!res.ok) {
      console.error(`[luna] Voice send failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[luna] Voice send failed (network): ${String(err)}`);
    return false;
  }
}

// Text reply age, tarpor voice. Voice na hole sudhu text.
async function sendReplyWithVoice(env, senderId, reply) {
  await sendText(env, senderId, reply.text);
  if (reply.speak) {
    const wav = await geminiTts(env, reply.speak);
    if (wav) await sendVoice(env, senderId, wav);
  }
}

async function handleTextMessage(env, messaging) {
  const senderId = messaging.sender && messaging.sender.id;
  const text = (messaging.message && messaging.message.text) || "";
  if (!senderId || !text.trim()) return;
  if (messaging.message && messaging.message.is_echo) return; // own message
  if (DONE_RE.test(text)) return; // Done keyword: PDF flow handles it, not AI
  if (!aiGuardOk(senderId)) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  const reply = await geminiReply(env, text, null, WANTS_VOICE_RE.test(text));
  if (!reply) return;
  await sendReplyWithVoice(env, senderId, reply);
}


// Voice note: audio attachment ele Gemini sune reply dey (text-e).
// Size cap 8 MB — er boro hole alada reply. Cooldown/cap text AI-er sathei shared.
const VOICE_MAX_BYTES = 8 * 1024 * 1024;
const VOICE_TOO_BIG =
  "Voice-ta ektu boro hoye geche, shunte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂";
const VOICE_FAIL =
  "Voice-ta thikmoto shunte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂";

function aiGuardOk(senderId) {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (aiDay !== today) { aiDay = today; aiCountToday = 0; }
  if (aiCountToday >= AI_DAILY_CAP) return false;
  if (now - (aiLastReplyAt.get(senderId) || 0) < AI_COOLDOWN_MS) return false;
  aiLastReplyAt.set(senderId, now);
  aiCountToday++;
  return true;
}

async function sendText(env, senderId, text) {
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    messaging_type: "RESPONSE",
    message: { text },
  });
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function handleVoiceMessage(env, messaging, audioUrl) {
  const senderId = messaging.sender && messaging.sender.id;
  if (!senderId || !audioUrl) return;
  if (!aiGuardOk(senderId)) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(audioUrl);
  } catch (err) {
    console.error(`[luna] Voice download failed (network): ${String(err)}`);
    await sendText(env, senderId, VOICE_FAIL);
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Voice download failed: HTTP ${res.status}`);
    await sendText(env, senderId, VOICE_FAIL);
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > VOICE_MAX_BYTES) {
    await sendText(env, senderId, VOICE_TOO_BIG);
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > VOICE_MAX_BYTES) {
    await sendText(env, senderId, VOICE_TOO_BIG);
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!mime.startsWith("audio/")) mime = "audio/mp4"; // Messenger voice note sadharonoto mp4/m4a
  const audioPart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, "", audioPart, true);
  if (!reply) {
    await sendText(env, senderId, VOICE_FAIL);
    return;
  }
  await sendReplyWithVoice(env, senderId, reply);
}

// Chhobi: image attachment ele Gemini dekhe olpo kothay uttor dey.
// Caption thakle seta soho, caption-e voice chaile voice uttor-o jabe.
// Size cap 8 MB — er boro hole alada reply. Cooldown/cap text AI-er sathei shared.
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_TOO_BIG =
  "Chhobita ektu boro hoye geche, dekhte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂";
const IMAGE_FAIL =
  "Chhobita thikmoto dekhte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂";
// Gemini je chhobi format bujhe; er baire hole (jemon gif) fallback reply.
const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];

async function handleImageMessage(env, messaging, imageUrl) {
  const senderId = messaging.sender && messaging.sender.id;
  const caption = (messaging.message && messaging.message.text) || "";
  if (!senderId || !imageUrl) return;
  if (DONE_RE.test(caption)) return; // Done keyword: PDF flow handles it, not AI
  if (!aiGuardOk(senderId)) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(imageUrl);
  } catch (err) {
    console.error(`[luna] Image download failed (network): ${String(err)}`);
    await sendText(env, senderId, IMAGE_FAIL);
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Image download failed: HTTP ${res.status}`);
    await sendText(env, senderId, IMAGE_FAIL);
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > IMAGE_MAX_BYTES) {
    await sendText(env, senderId, IMAGE_TOO_BIG);
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > IMAGE_MAX_BYTES) {
    await sendText(env, senderId, IMAGE_TOO_BIG);
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime === "image/jpg") mime = "image/jpeg";
  if (!mime.startsWith("image/")) mime = "image/jpeg"; // Messenger chhobi sadharonoto jpeg
  if (!IMAGE_MIMES.includes(mime)) {
    await sendText(env, senderId, IMAGE_FAIL);
    return;
  }
  const imagePart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, caption, null, WANTS_VOICE_RE.test(caption), imagePart);
  if (!reply) {
    await sendText(env, senderId, IMAGE_FAIL);
    return;
  }
  await sendReplyWithVoice(env, senderId, reply);
}

// Video: video attachment ele Gemini dekhe-shune olpo kothay uttor dey.
// Caption thakle seta soho, caption-e voice chaile voice uttor-o jabe.
// Size cap 12 MB — Gemini inline-e mot request ~20 MB, base64-e video
// ~1/3 boro hoy, tai 12 MB-i nirapod sima. Er boro hole alada reply.
// Cooldown/cap text AI-er sathei shared.
const VIDEO_MAX_BYTES = 12 * 1024 * 1024;
const VIDEO_TOO_BIG =
  "Video-ta ektu boro hoye geche, dekhte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂";
const VIDEO_FAIL =
  "Video-ta thikmoto dekhte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂";
// Gemini je video format bujhe; er baire hole fallback reply.
const VIDEO_MIMES = [
  "video/mp4", "video/mpeg", "video/quicktime", "video/avi", "video/x-flv",
  "video/mpg", "video/webm", "video/wmv", "video/3gpp",
];

async function handleVideoMessage(env, messaging, videoUrl) {
  const senderId = messaging.sender && messaging.sender.id;
  const caption = (messaging.message && messaging.message.text) || "";
  if (!senderId || !videoUrl) return;
  if (DONE_RE.test(caption)) return; // Done keyword: PDF flow handles it, not AI
  if (!aiGuardOk(senderId)) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(videoUrl);
  } catch (err) {
    console.error(`[luna] Video download failed (network): ${String(err)}`);
    await sendText(env, senderId, VIDEO_FAIL);
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Video download failed: HTTP ${res.status}`);
    await sendText(env, senderId, VIDEO_FAIL);
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > VIDEO_MAX_BYTES) {
    await sendText(env, senderId, VIDEO_TOO_BIG);
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > VIDEO_MAX_BYTES) {
    await sendText(env, senderId, VIDEO_TOO_BIG);
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime === "video/mov") mime = "video/quicktime";
  if (!mime.startsWith("video/")) mime = "video/mp4"; // Messenger video sadharonoto mp4
  if (!VIDEO_MIMES.includes(mime)) {
    await sendText(env, senderId, VIDEO_FAIL);
    return;
  }
  const videoPart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, caption, null, WANTS_VOICE_RE.test(caption), null, videoPart);
  if (!reply) {
    await sendText(env, senderId, VIDEO_FAIL);
    return;
  }
  await sendReplyWithVoice(env, senderId, reply);
}

// ---------- Page comment AI (post/video comment reply + hide) ----------
// Keu Page-er post/video-te comment korle AI sundor reply dey, seshe
// signature "- MD Assistant". Kharap comment (gali, hate, sexual, spam/scam,
// humki) hole reply na diye hide kore dey. Sadharon somalochona hide hobe na,
// bhodro reply jabe. "Done" comment-e AI na — Done/PDF flow-i cholbe.
// Nijer Page-er comment-e (AI-er nijer reply shoho) kichu hobe na, loop na.
// Comment reply/hide-er jonno Page token-e pages_manage_engagement ar
// comment porar jonno pages_read_user_content permission lagbe.
const COMMENT_SIGNATURE = "- MD Assistant";
const COMMENT_COOLDOWN_MS = 15_000;
const commentLastReplyAt = new Map();

function commentGuardOk(fromId) {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (aiDay !== today) { aiDay = today; aiCountToday = 0; }
  if (aiCountToday >= AI_DAILY_CAP) return false; // DM AI-er sathe shared cap
  if (now - (commentLastReplyAt.get(fromId) || 0) < COMMENT_COOLDOWN_MS) return false;
  commentLastReplyAt.set(fromId, now);
  aiCountToday++;
  return true;
}

async function graphGet(env, path) {
  const token = env.PAGE_ACCESS_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch(
      `${GRAPH_BASE}${path}?access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) {
      console.error(`[luna] Graph GET ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return null;
    }
    return await res.json().catch(() => null);
  } catch (err) {
    console.error(`[luna] Graph GET failed (network): ${path} — ${String(err)}`);
    return null;
  }
}

// Comment-er chhobi/video attachment Graph theke ano (webhook-e url nao thakte pare).
async function fetchCommentMedia(env, commentId) {
  const data = await graphGet(
    env,
    `/${commentId}?fields=${encodeURIComponent("attachment{type,media{image{src},source},url,title,description}")}`,
  );
  const att = data && data.attachment;
  if (!att) return null;
  const type = String(att.type || "").toLowerCase();
  const media = att.media || {};
  if (type.includes("video") && media.source) {
    return { kind: "video", url: media.source };
  }
  const imgSrc = media.image && media.image.src;
  if (imgSrc) return { kind: "image", url: imgSrc };
  return null;
}

async function downloadMediaPart(url, kind) {
  const maxBytes = kind === "video" ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;
  const mimes = kind === "video" ? VIDEO_MIMES : IMAGE_MIMES;
  let res;
  try {
    res = await fetch(url);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  if (Number(res.headers.get("content-length") || 0) > maxBytes) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  if (!buf.length || buf.length > maxBytes) return null;
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime === "image/jpg") mime = "image/jpeg";
  if (mime === "video/mov") mime = "video/quicktime";
  if (!mimes.includes(mime)) mime = kind === "video" ? "video/mp4" : "image/jpeg";
  return { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
}

// Gemini diye comment bichar: {action:"reply",reply:"..."} ba {action:"hide"}.
async function geminiComment(env, text, mediaPart, mediaKind) {
  const key = env.GEMINI_API_KEY;
  if (!key) return null;
  const prompt =
    "Tumi Murad boser Facebook Page 'ALvi Go 51'-er assistant. Page-er post/video-te " +
    "keu comment koreche. Comment-ta pore siddhanto nao.\n" +
    "KHARAP comment hole hide: gali-galaaj, opoman, hate, sexual kotha, spam/scam/link " +
    "prochar, humki. Sadharon somalochona ba opochondo kharap na — tokhon bhodro reply dao.\n" +
    "Bhalo/sadharon comment hole Bangla/Banglish-e chhoto (1-3 line), misti, sundor reply dao. " +
    "Manush jevabe boleche (tui/tumi/apni, Bangla ba Banglish) sevabei miliye bolo. " +
    "Dam, stock, delivery ba order niye baniye bolbe na — bolbe Murad confirm kore janabe. " +
    "PDF chaile bolbe 'Done' comment korte. Reply-te signature likhbe na, ota pore jog hobe.\n" +
    (mediaPart
      ? "Comment-e ekta " + (mediaKind === "video" ? "video" : "chhobi") +
        " ache, seta dekhe upojukto sundor reply dao. Manush ke seta chenar chesta korbe na. "
      : "") +
    "Comment: " + (text ? text.slice(0, 1000) : "(likha nai, sudhu media/sticker)") +
    '\nSudhu ei JSON dao, ar kichu na: {"action":"reply","reply":"..."} ba {"action":"hide"}';
  let res;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${AI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ parts: mediaPart ? [{ text: prompt }, mediaPart] : [{ text: prompt }] }],
        }),
      },
    );
  } catch (err) {
    console.error(`[luna] Gemini comment call failed (network): ${String(err)}`);
    return null;
  }
  if (!res.ok) {
    console.error(`[luna] Gemini comment call failed: HTTP ${res.status}`);
    return null;
  }
  const j = await res.json().catch(() => null);
  const raw = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw) return null;
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(m ? m[0] : raw);
    if (parsed && parsed.action === "hide") return { action: "hide" };
    if (parsed && parsed.action === "reply" && parsed.reply) {
      return { action: "reply", reply: String(parsed.reply).trim().slice(0, 1000) };
    }
  } catch {
    // JSON na hole niche fallback: lekha-tai reply
  }
  const text2 = raw.trim().slice(0, 1000);
  return text2 ? { action: "reply", reply: text2 } : null;
}

async function handleAiComment(env, entry, value) {
  const commentId = value.comment_id;
  const text = (value.message || "").trim();
  const fromId = value.from && value.from.id;
  if (!commentId || !fromId) return;
  if (String(fromId) === String(entry.id)) return; // nijer Page-er comment: loop na
  if (text.includes(COMMENT_SIGNATURE)) return; // AI-er nijer reply
  if (DONE_RE.test(text)) return; // Done: PDF flow, AI reply na
  if (!commentGuardOk(String(fromId))) return;

  // Chhobi/video comment hole media dekhe reply. Webhook-e url thakle seta,
  // na thakle Graph theke attachment ano. Media na paoa gele likha diyei reply.
  let mediaPart = null;
  let mediaKind = null;
  const hookUrl = value.photo || value.video || null;
  if (hookUrl) {
    mediaKind = value.video ? "video" : "image";
    mediaPart = await downloadMediaPart(hookUrl, mediaKind);
  }
  if (!mediaPart && !text) {
    const media = await fetchCommentMedia(env, commentId);
    if (media) {
      mediaKind = media.kind;
      mediaPart = await downloadMediaPart(media.url, media.kind);
    }
  }
  if (!text && !mediaPart) {
    // Sticker/gif jatiyo comment: chhoto sundor reply.
    await graphPost(env, `/${commentId}/comments`, {
      message: `Dhonnobad! ❤️\n${COMMENT_SIGNATURE}`,
    });
    return;
  }

  const verdict = await geminiComment(env, text, mediaPart, mediaKind);
  if (!verdict) return; // Gemini fail hole chup, bhul reply/hide na
  if (verdict.action === "hide") {
    await graphPost(env, `/${commentId}`, { is_hidden: true });
    return;
  }
  const reply = verdict.reply.replace(/\s*-?\s*MD Assistant\s*$/i, "").trim();
  await graphPost(env, `/${commentId}/comments`, {
    message: `${reply}\n${COMMENT_SIGNATURE}`,
  });
}

// ---------- webhook ----------

function handleWebhookGet(request, env) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode === "subscribe" && token && env.VERIFY_TOKEN && token === env.VERIFY_TOKEN) {
    return new Response(challenge || "", { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("verification failed", { status: 403 });
}

async function handleWebhookPost(request, env) {
  const secret = env.APP_SECRET;
  if (!secret) {
    console.error("[luna] APP_SECRET is not configured; refusing webhook POST");
    return new Response("app secret not configured", { status: 401 });
  }
  const rawBody = await request.text();
  const ok = await verifySignature(secret, rawBody, request.headers.get("X-Hub-Signature-256"));
  if (!ok) {
    console.error("[luna] Bad X-Hub-Signature-256; refusing webhook POST");
    return new Response("bad signature", { status: 401 });
  }
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  if (payload.object !== "page") return new Response("EVENT_RECEIVED", { status: 200 });

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    // Feed events: comments on Page posts.
    const changes = Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change.field !== "feed") continue;
      const v = change.value || {};
      if (v.item !== "comment" || v.verb !== "add") continue;
      // parent_id top-level comment-e post_id-i hoy; onno hole reply comment.
      if (DONE_RE.test(v.message || "")) {
        if (v.parent_id && v.parent_id !== v.post_id) continue; // Done sudhu top-level-e
        await xrayRun(env, { channel: "comment", type: "comment", senderId: v.from && v.from.id, senderName: v.from && v.from.name, text: v.message || "" }, () => handleComment(env, v)); // Done/PDF flow, AI reply na
      } else {
        await xrayRun(env, { channel: "comment", type: "comment", senderId: v.from && v.from.id, senderName: v.from && v.from.name, text: v.message || "" }, () => handleAiComment(env, entry, v));
      }
    }
    // Messaging events: postback taps on our button.
    const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const m of messaging) {
      if (m.postback) await xrayRun(env, { channel: "messenger", type: "postback", senderId: m.sender && m.sender.id, text: (m.postback && m.postback.payload) || "" }, () => handlePostback(env, request, m));
      else if (m.message) {
        const atts = Array.isArray(m.message.attachments) ? m.message.attachments : [];
        const audio = atts.find((a) => a && a.type === "audio" && a.payload && a.payload.url);
        const image = atts.find((a) => a && a.type === "image" && a.payload && a.payload.url);
        const video = atts.find((a) => a && a.type === "video" && a.payload && a.payload.url);
        if (audio && !m.message.is_echo) await xrayRun(env, { channel: "messenger", type: "voice", senderId: m.sender && m.sender.id, text: "voice note" }, () => handleVoiceMessage(env, m, audio.payload.url));
        else if (image && !m.message.is_echo) await xrayRun(env, { channel: "messenger", type: "image", senderId: m.sender && m.sender.id, text: m.message.text || "photo" }, () => handleImageMessage(env, m, image.payload.url));
        else if (video && !m.message.is_echo) await xrayRun(env, { channel: "messenger", type: "video", senderId: m.sender && m.sender.id, text: m.message.text || "video" }, () => handleVideoMessage(env, m, video.payload.url));
        else await xrayRun(env, { channel: "messenger", type: "text", senderId: m.sender && m.sender.id, text: m.message.text || "" }, () => handleTextMessage(env, m));
      }
    }
  }
  return new Response("EVENT_RECEIVED", { status: 200 });
}


const PRIVACY_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Privacy Policy - ALvi Go 51 / Alvi Luna</title></head>
<body style="font-family:sans-serif;max-width:720px;margin:40px auto;padding:0 16px;line-height:1.6">
<h1>Privacy Policy</h1><p>Last updated: 15 December 2026</p>
<p>This policy covers the Facebook Page "ALvi Go 51" and its Messenger assistant "Alvi Luna", operated by MD Murad (Bangladesh).</p>
<h2>What we receive</h2>
<p>When you message our Facebook Page, Meta sends us your message text, your Page-scoped ID (PSID), and basic profile information available through the Messenger Platform (such as your name). When you comment "Done" on a post, we receive that comment so we can send you the promised free file. When you comment on our posts or videos, we receive that comment (including any photo or video in it) so our assistant can reply to it or hide abusive comments.</p>
<h2>How we use it</h2>
<p>We use this information only to reply to your message, answer questions about our content and products, and deliver files you requested. Replies may be generated with the help of an AI service (Google Gemini); your message text, and any voice note, photo or video you send us, is sent to that service only to produce the reply.</p>
<h2>What we do not do</h2>
<p>We do not sell your data. We do not send marketing messages to people who have not messaged us first. We do not store your messages in our own database beyond short-term technical logs needed to operate the service.</p>
<h2>Data deletion</h2>
<p>To delete your data, message our Page with the words "delete my data" or contact us through the Page. We will remove any stored records relating to you within 30 days.</p>
<h2>Contact</h2>
<p>Contact us through the ALvi Go 51 Facebook Page.</p>
</body></html>`;


// ---------- X-RAY dashboard (additive; existing behavior untouched) ----------
const xrayMemory = [];
function xrayMask(id) { const t = String(id || ""); return t.length > 4 ? "…" + t.slice(-4) : t; }
async function xraySave(env, trace) {
  xrayMemory.unshift(trace); if (xrayMemory.length > 100) xrayMemory.length = 100;
  try {
    if (env.XRAY_KV) {
      const raw = await env.XRAY_KV.get("traces");
      const arr = raw ? JSON.parse(raw) : [];
      arr.unshift(trace); await env.XRAY_KV.put("traces", JSON.stringify(arr.slice(0, 100)));
    }
  } catch (e) { console.error("[xray] kv save failed"); }
}
async function xrayRun(env, info, fn) {
  const t0 = Date.now();
  const trace = { id: t0 + "-" + Math.random().toString(36).slice(2, 7), time: new Date(t0).toISOString(),
    channel: info.channel, type: info.type, sender: info.senderName || ("ID " + xrayMask(info.senderId)),
    textPreview: String(info.text || "").slice(0, 200), replyPreview: "", stuck: "",
    steps: [ { name: "inbox.read", status: "done" }, { name: "safety.check", status: "done" },
             { name: "intent.detect", status: "done" }, { name: "brain.reply", status: "running" },
             { name: "reply.send", status: "waiting" } ] };
  globalThis.__xrayTrace = trace;
  try { await fn(); } catch (e) { trace.stuck = "handler error: " + String(e && e.message || e).slice(0, 120); }
  trace.steps[3].status = trace.stuck ? "stuck" : "done";
  trace.steps[4].status = trace.replyPreview ? "done" : "stuck";
  if (!trace.replyPreview && !trace.stuck) trace.stuck = "reply jayni — cooldown/cap/Done-keyword ba AI fail hote pare";
  trace.durationMs = Date.now() - t0;
  globalThis.__xrayTrace = null;
  await xraySave(env, trace);
}
async function xrayTraces(env) {
  try { if (env.XRAY_KV) { const raw = await env.XRAY_KV.get("traces"); if (raw) return JSON.parse(raw); } } catch {}
  return xrayMemory;
}
function xrayPinOk(request, env) {
  if (!env.XRAY_PIN) return false;
  return request.headers.get("x-xray-pin") === env.XRAY_PIN;
}
async function xrayApi(request, env) {
  if (!env.XRAY_PIN) return Response.json({ error: "XRAY_PIN set kora nai" }, { status: 503 });
  if (!xrayPinOk(request, env)) return Response.json({ error: "PIN bhul" }, { status: 401 });
  return Response.json({ traces: await xrayTraces(env), kv: !!env.XRAY_KV,
    status: { messenger: "LIVE", whatsapp: "OFF", comment: "OFF (App Review)" } });
}
function xrayPage(env) {
  const setup = env.XRAY_PIN ? "" : `<div class="setup">⚠️ Age Cloudflare-e <b>XRAY_PIN</b> secret set koro, tarpor PIN diye dhuko. KV binding <b>XRAY_KV</b> dile trace permanent thakbe.</div>`;
  const html = `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MURAD AGENT — X-RAY</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#020617;color:#e2e8f0;font-family:system-ui,sans-serif}
.wrap{max-width:1100px;margin:auto;padding:14px}
h1{font-size:clamp(30px,8vw,64px);margin:6px 0 0;letter-spacing:1px}
h1 b{color:#38bdf8}.pill{display:inline-block;background:#0284c7;color:#fff;font-weight:800;padding:4px 16px;border-radius:8px}
.grid{display:grid;grid-template-columns:1fr;gap:12px;margin-top:14px}@media(min-width:820px){.grid{grid-template-columns:1.6fr 1fr}}
.card{border:1px solid #1e40af;border-radius:12px;padding:14px;background:radial-gradient(circle at 50% 40%,#0c2a52,#020617 70%)}
.core{text-align:center;font-size:54px;filter:drop-shadow(0 0 18px #38bdf8)}
.nodes{display:flex;justify-content:space-around;text-align:center;margin-top:10px}
.node{border:1px solid #2563eb;border-radius:12px;padding:10px;background:#0f172a;min-width:92px}
.live{color:#4ade80;font-weight:800}.off{color:#f87171;font-weight:800}
.bar{height:10px;background:#1e293b;border-radius:6px;margin:4px 0 10px}.bar i{display:block;height:100%;background:#38bdf8;border-radius:6px}
.trace{border:1px solid #1e3a5f;border-radius:10px;padding:10px;margin:8px 0;background:#0b1220}
.step{font-size:12px;padding:2px 7px;border-radius:20px;background:#1e293b;margin-right:4px}
.done{color:#4ade80}.stuck{color:#f87171}.setup{background:#713f12;padding:12px;border-radius:10px;margin-top:12px}
input,button{font-size:17px;padding:11px;border-radius:10px;border:1px solid #2563eb}
button{background:#0284c7;color:#fff;font-weight:800}.small{color:#94a3b8;font-size:13px}
</style></head><body><div class="wrap">
<div class="small">MURAD LAB / AGENT ARCHITECTURE · INBOX AGENT + REPLY AGENT</div>
<h1>MURAD <b>AGENT</b></h1><span class="pill">REPLIES 24/7 · X-RAY LIVE</span>
${setup}
<div style="margin-top:14px"><input id="pin" type="password" inputmode="numeric" placeholder="PIN dao"> <button onclick="load()">Dashboard kholo</button></div>
<div class="grid">
 <div class="card"><div class="core">🤖</div><div style="text-align:center" class="small">AGENT CORE · inbox.read → safety.check → intent.detect → brain.reply → reply.send</div>
  <div class="nodes">
   <div class="node">💬<br>Messenger<br><span class="live">● LIVE</span></div>
   <div class="node">🟢<br>WhatsApp<br><span class="off">● OFF</span></div>
   <div class="node">📝<br>Comment<br><span class="off">● OFF</span><br><span class="small">App Review</span></div>
  </div>
  <h3>Channel activity</h3><div id="bars"></div>
  <h3>Skill status</h3><div class="small">text_reply <span class="live">ON</span> · voice_reply (Dreamy) <span class="live">ON</span> · photo_bujha <span class="live">ON</span> · video_bujha <span class="live">ON</span> · comment_reply <span class="off">OFF</span> · whatsapp_reply <span class="off">OFF</span></div>
 </div>
 <div class="card"><h3 style="margin-top:0">LIVE FEED <span class="live">● LIVE</span></h3><div id="tele" class="small">PIN diye kholo…</div><div id="feed"></div></div>
</div></div>
<script>
async function load(){
 const pin=document.getElementById('pin').value; sessionStorage.setItem('xrayPin',pin);
 const r=await fetch('/xray/api/traces',{headers:{'x-xray-pin':pin}}); const j=await r.json();
 if(!r.ok){document.getElementById('tele').textContent=j.error||'PIN bhul';return;}
 const t=j.traces||[]; const ok=t.filter(x=>x.replyPreview).length;
 document.getElementById('tele').innerHTML='TELEMETRY · traces '+t.length+' · reply geche '+ok+' · atke '+(t.length-ok)+' · KV '+(j.kv?'ON':'OFF (memory)');
 const ch={messenger:0,comment:0}; t.forEach(x=>ch[x.channel]=(ch[x.channel]||0)+1);
 document.getElementById('bars').innerHTML=Object.entries(ch).map(([k,v])=>k+' '+v+'<div class="bar"><i style="width:'+Math.min(100,v*10)+'%"></i></div>').join('');
 document.getElementById('feed').innerHTML=t.map(x=>'<div class="trace"><b>'+x.channel+' · '+x.type+'</b> <span class="small">'+new Date(x.time).toLocaleString()+' · '+x.sender+'</span><br>'+(x.textPreview||'')+'<br>'+x.steps.map(s=>'<span class="step '+s.status+'">'+s.name+'</span>').join('')+(x.replyPreview?'<br>↩ '+x.replyPreview:'<br><span class="stuck">⚠ '+x.stuck+'</span>')+'</div>').join('')||'<p class="small">Ekhono trace nai — Messenger-e message dile ekhane live asbe.</p>';
}
const saved=sessionStorage.getItem('xrayPin'); if(saved){document.getElementById('pin').value=saved; load(); setInterval(load,15000);}
</script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/webhook/facebook") {
      if (request.method === "GET") return handleWebhookGet(request, env);
      if (request.method === "POST") return handleWebhookPost(request, env);
      return new Response("method not allowed", { status: 405 });
    }

    if ((url.pathname === "/privacy" || url.pathname === "/data-deletion") && request.method === "GET") {
      return new Response(PRIVACY_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(
        JSON.stringify({ ok: true, service: "alvi-luna", webhook: "/webhook/facebook", pdf: PDF_PATH }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.pathname === "/xray" && request.method === "GET") return xrayPage(env);
    if (url.pathname === "/xray/api/traces" && request.method === "GET") return xrayApi(request, env);

    // Everything else (including /500-prompts.pdf) comes from static assets.
    if (env.ASSETS) {
      try {
        return await env.ASSETS.fetch(request);
      } catch {
        // fall through to 404 below
      }
    }
    return new Response("not found", { status: 404 });
  },
};
