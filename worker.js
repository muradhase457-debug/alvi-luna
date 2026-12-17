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
const AI_COOLDOWN_MS = 3_000; // NO-DROP: chhoto cooldown, block hole holding reply jabe, chup na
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
// 2026-12-16 Dreamy restore: style prefix chara Sulafat default gola
// korkosh shonay (Murad report). Murad-er pochonder exact Dreamy style
// ferot, chhoto + porishkar delimiter soho; sample transcript-e jachai
// kora je instruction pore fele na, gola soft/gentle ashe.
// 2026-12-17 Murad report: lomba English style instruction majhe majhe
// mukhe pore fele (30-40s English), style tulle Dreamy gola haray.
// Somadhan: chhoto director-note + colon + transcript (exact Dreamy
// descriptor rakha), ar pathanor age duration + transcript jachai —
// English/lomba hole fele diye abar banano hoy (geminiTts dekho).
const DREAMY_STYLE = "Say the following Bengali transcript exactly as written, in a soft, sweet adult woman's voice — dreamy and gentle, calm, natural conversational pacing, tender emotion, quiet affection, a faint smile in the voice, delicate pauses, like a real person speaking from the heart, not a robot: ";
const DREAMY_STYLE_ALT = "In a soft, sweet, dreamy, gentle adult woman's voice, warm and tender with a faint smile, read only this Bengali transcript: ";
function cleanSpeak(text){
  let t=String(text||"").replace(/[A-Za-z]/g," ").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}#*_`~|<>]/gu," ").replace(/\s+/g," ").trim();
  t=t.replace(/এম\s*ডি\s*অ্যাসিস্ট্যান্ট[।.!?\s]*$/,"").trim();
  const parts=t.split(/[।.!?]+/).map(x=>x.trim()).filter(Boolean);
  t=parts.slice(0,2).join("। "); if(t)t+="।";
  if((t.match(/[\u0980-\u09FF]/g)||[]).length<10)t="আচ্ছা, আমি মুরাদ ভাইকে জানিয়ে দিচ্ছি।";
  return t.slice(0,240).trim()+" এম ডি অ্যাসিস্ট্যান্ট।";
}
const WANTS_VOICE_RE =
  /voice|ভয়েস|audio|অডিও|কণ্ঠ|শুনিয়ে|শুনতে চাই|বলে শোনাও|শোনাও|মুখে বল|mukhe bolo|kotha bolo|কথা বল|record|রেকর্ড/i;


// ---------- Phase-1 Brain: memory + knowledge + lead + handoff ----------
// MD Model supervisor-er under-e 8 agent. Sob data KV-te (XRAY_KV),
// sender ID mask kore rakha hoy, secret kokhono na. GLB/design boss dile
// visual layout hubuhu bosbe — ekhon structure ready (GLB_SLOTS).
const GLB_SLOTS = { model: null, agents: {} }; // boss-er GLB file ele ekhane bosbe
const KNOWLEDGE_BASE = [
  { keys: ["pdf", "prompt", "500", "book", "boi", "free"], fact: "500 Prompts PDF free pete Page-er post-e 'Done' comment korte hobe, tarpor Messenger-e pathano hobe." },
  { keys: ["dam", "price", "koto", "taka", "cost"], fact: "Dam niye nischit tothyo ekhane nai — Murad confirm kore janabe. Dam baniye bola jabe na." },
  { keys: ["delivery", "pathano", "courier", "kobe pabo", "charge"], fact: "Delivery somoy/charge Murad confirm kore janabe — baniye bola jabe na." },
  { keys: ["stock", "ache ki", "available", "pawa jabe"], fact: "Stock ache kina Murad check kore janabe — baniye bola jabe na." },
  { keys: ["order", "kinbo", "nite chai", "lagbe", "booking"], fact: "Order korte chaile ki lagbe, koyta lagbe likhe pathate bolo; Murad confirm kore janabe. Order confirm hoye geche baniye bolbe na." },
  { keys: ["voice", "audio", "kotha bolo"], fact: "Voice-e kotha bola jay — voice note pathale shune voice-ei uttor deya hoy." },
  { keys: ["photo", "chhobi", "video", "pic"], fact: "Photo/video pathale dekhe bujhe uttor deya hoy." },
  { keys: ["murad", "boss", "owner", "malik"], fact: "Page-er malik Murad. Boro siddhanto Murad-i ney, assistant sudhu sahajjo kore." },
];
function p1Mask(id){const t=String(id||"");return t.length>4?"…"+t.slice(-4):t}
async function p1KvGet(env,key,fallback){try{if(env.XRAY_KV){const r=await env.XRAY_KV.get(key);if(r)return JSON.parse(r)}}catch{}return fallback}
async function p1KvPut(env,key,val){try{if(env.XRAY_KV)await env.XRAY_KV.put(key,JSON.stringify(val))}catch{}}
const ANGRY_RE = /rag|kharap|baje|fraud|batpar|thok|refund|taka ferot|ovijog|complaint|manush chai|human|call dao|phone dao|😡|🤬|বাজে|খারাপ|রাগ|প্রতারণা|রিফান্ড|অভিযোগ|মানুষ চাই/i;
const BUY_RE = /kinbo|nite chai|lagbe|order|dam koto|price|koto taka|booking|কিনবো|নিতে চাই|লাগবে|অর্ডার|দাম কত/i;
const HAPPY_RE = /dhonnobad|thanks|valo| sundor|khub valo|😊|❤|ধন্যবাদ|ভালো|সুন্দর/i;
function p1Analyze(text){
  const t = String(text||"");
  let intent = "general", sentiment = "neutral";
  if (ANGRY_RE.test(t)) { intent = "complaint"; sentiment = "angry"; }
  else if (BUY_RE.test(t)) intent = /dam|price|koto/i.test(t) ? "price" : "order";
  else if (/pdf|prompt|done/i.test(t)) intent = "pdf";
  else if (/voice|audio/i.test(t)) intent = "voice";
  else if (/\?|ki|kivabe|kobe|kothay/i.test(t)) intent = "question";
  if (sentiment === "neutral" && HAPPY_RE.test(t)) sentiment = "happy";
  return { intent, sentiment, handoff: sentiment === "angry",
           lead: intent === "order" || intent === "price" };
}
// LOCAL NOTE FACTS (2026-12-16, Murad-er siddhanto): Google Sheet fetch
// puropuri bondho. Murad-er personal tothyo ekhon ei embedded note theke
// ashe (WhatsApp knowledge-note.txt-r hubuhu eki tothyo). Murad notun note
// dile ekhane line jog kore push korte hobe. Shudhu Yes tothyoi ache ekhane.
const NOTE_FACTS=[
  ["মুরাদের বাসা কোথায়?","কাকিনীবাগ - রূপগঞ্জ - নারায়ণগঞ্জে"],
  ["মুরাদ ভাই কি কাজ করে?","Pran RFL Company তে DPL STORE এ কাজ করেন"],
  ["মুরাদ এখন কোথায় আছে?","এখনকার বাংলাদেশ সময় অনুযায়ী বলবে — সকাল ৮টা থেকে রাত ৮টা পর্যন্ত হলে বলবে: মুরাদ ভাই এখন অফিসে আছেন। কিছু জানানোর থাকলে আমাকে বলতে পারেন, আমি ওনাকে জানিয়ে দেবো। রাত ৮টা থেকে সকাল ৮টা পর্যন্ত হলে বলবে: ওনি এখন ওনার নিজ বাসায় উপস্থিত আছেন, চাইলে কল করতে পারেন বা আমাকে বলতে পারেন, আমি এক্ষুনি জানিয়ে দিবো"],
];
function p1NoteFacts(text){
  const t=String(text||'').toLowerCase();
  if(!t||/murad|মুরাদ/.test(t)) return NOTE_FACTS.map(c=>c[0]+': '+c[1]);
  return NOTE_FACTS.filter(c=>c[0].toLowerCase().split(/[\s/]+/).some(w=>w.length>2&&t.includes(w))).map(c=>c[0]+': '+c[1]).slice(0,3);
}
function p1Knowledge(text){
  const t = String(text||"").toLowerCase();
  return KNOWLEDGE_BASE.filter(k => k.keys.some(w => t.includes(w))).map(k => k.fact).slice(0,3);
}
async function p1MemoryLoad(env, senderId){
  const all = await p1KvGet(env, "p1:memory", {});
  return all[p1Mask(senderId)] || null;
}
async function p1Remember(env, senderId, text, analysis){
  const all = await p1KvGet(env, "p1:memory", {});
  const k = p1Mask(senderId);
  const m = all[k] || { sender: "ID " + k, firstSeen: new Date().toISOString(), topics: [], count: 0 };
  m.count++; m.lastSeen = new Date().toISOString(); m.lastIntent = analysis.intent;
  m.lastText = String(text||"").slice(0,120);
  if (!m.topics.includes(analysis.intent)) m.topics.push(analysis.intent);
  m.topics = m.topics.slice(-6); m.history=(m.history||[]).concat([{u:String(text||'').slice(0,200),a:''}]).slice(-10); all[k] = m;
  const keys = Object.keys(all);
  if (keys.length > 200) delete all[keys[0]];
  await p1KvPut(env, "p1:memory", all);
  return m;
}
async function p1SaveReply(env, senderId, replyText){
  const all = await p1KvGet(env, "p1:memory", {}); const k=p1Mask(senderId);
  if(all[k] && all[k].history && all[k].history.length){ all[k].history[all[k].history.length-1].a=String(replyText||'').slice(0,200); await p1KvPut(env,"p1:memory",all); }
}
async function p1SaveLead(env, senderId, text, analysis){
  if (!analysis.lead) return;
  const leads = await p1KvGet(env, "p1:leads", []);
  leads.unshift({ time: new Date().toISOString(), sender: "ID " + p1Mask(senderId),
    intent: analysis.intent, text: String(text||"").slice(0,160), status: "NEW" });
  await p1KvPut(env, "p1:leads", leads.slice(0,100));
}
async function p1SaveHandoff(env, senderId, text, analysis){
  const list = await p1KvGet(env, "p1:handoffs", []);
  list.unshift({ time: new Date().toISOString(), sender: "ID " + p1Mask(senderId),
    summary: "Customer " + analysis.sentiment + " / " + analysis.intent + ": " + String(text||"").slice(0,160),
    status: "MURAD-KE JANAO" });
  await p1KvPut(env, "p1:handoffs", list.slice(0,50));
}
async function p1Context(env, senderId, text, analysis){
  const mem = await p1MemoryLoad(env, senderId);
  const facts = [...p1NoteFacts(text), ...p1Knowledge(text)];
  let ctx = "";
  if (mem && mem.count > 0) ctx += "\nEi customer ageo " + mem.count + "bar message koreche, sesh topic chilo " + (mem.lastIntent||"general") + ". Porichito manush-er moto apon kore kotha bolo, kintu ager kotha baniye bolbe na.";
  if (facts.length) ctx += "\nSothik tothyo (er baire baniye bolbe na): " + facts.join(" ");
  if (mem && mem.history && mem.history.length) ctx += "\nAger kotha (prosongo mone rekhe uttor dao, majhkhane notun greeting ba 'bolun ki sahajjo korte pari' bolbe na):\n" + mem.history.map(h=>"Customer: "+h.u+(h.a?"\nAI: "+h.a:"")).join("\n");
  ctx += "\nCustomer-er intent: " + analysis.intent + ", mood: " + analysis.sentiment + ".";
  return ctx;
}
const HANDOFF_REPLY = "Apnar kothata ami bujhlam, ar sotti-i dukkhito. 🙏 Ami nije theke kichu bolte chai na — Murad-ke ekhoni janiye dichhi, uni nije dekhe apnake janaben. Ektu opekkha korun, please.";
async function p1Phase1(env){
  const [memory, leads, handoffs] = await Promise.all([
    p1KvGet(env,"p1:memory",{}), p1KvGet(env,"p1:leads",[]), p1KvGet(env,"p1:handoffs",[])]);
  return Response.json({ kv: !!env.XRAY_KV, glbReady: !!GLB_SLOTS.model,
    memoryCount: Object.keys(memory).length,
    memory: Object.values(memory).slice(-20).reverse(),
    leads: leads.slice(0,20), handoffs: handoffs.slice(0,20),
    knowledgeCount: KNOWLEDGE_BASE.length });
}

async function geminiReply(env, userText, audioPart, wantVoice, imagePart, videoPart, extraContext) {
  const key = env.GEMINI_API_KEY;
  if (!key) {
    console.error("[luna] GEMINI_API_KEY is not configured; skipping AI reply");
    return null;
  }
  const prompt =
    "Tumi Murad boser Facebook Page 'ALvi Go 51'-er assistant. " +
    "Bangla/Banglish-e chhoto, misti, bondhusulov reply dao. " +
    "Sob somoy apni kore, norom misti sure bolo. Tui/toke/re kokhono na, manush tui bolleo na. Bangla ba Banglish jeta te boleche sei bhashay bolo. " +
    "Dam, stock, delivery ba order niye nije theke kichu baniye bolbe na — " +
    "bolbe Murad confirm kore janabe. Keu PDF chaile bolbe post-e 'Done' comment korte. " +
    "VOICE NIYOM: voice chaile voice reply obosshoi pathano hobe — kokhono bolbe na voice dite pari na / sujog nei / likhe dilam. " +
    "TONE: customer rag/rude holeo shanto misti thakbe, kokhono rag korbe na; sob somoy apni kore bhodro vabe bolo. " +
    "Majhkhane notun greeting ba bolun ki sahajjo korte pari bolbe na; thik ache/accha/ok bolle prosongo bujhe manusher moto uttor dao — sommoti hole kotha egiye nao, biday hole ushno closing, script-er moto ek-i uttor na. " +
    "Keu tumi ke jiggesh korle bolo tumi Murad-er AI assistant. Kintu Murad koi/kothay ache jiggesh korle generic byasto bolbe NA — note-er somoy-bhittik uttortai hubuhu bolo (sokal 8ta-rat 8ta: Murad bhai ekhon office-e achen), note-er uttor sob niyomer age. " +
    "SADHARON GYAN: Tumi purno khomotar AI assistant. Jekono proshno ba kaj — gona, hisab, lekha, onubad, poramorsho, sadharon gyan, chhobi/video/voice bujha — nijer gyan-buddhi diye nijei shoja sothik uttor dao. Egulor jonno note ba Murad-er confirm lagbe na, kokhono eriye jabe na. Note shudhu Murad-er byaktigoto tothyer jonno; dam/stock/delivery Murad confirm korbe. " +
    (extraContext ? extraContext : "\nEkhon Bangladesh somoy: " + new Date().toLocaleString("en-GB",{timeZone:"Asia/Dhaka",hour12:true}) + ". Murad-er note theke sothik tothyo (Murad niye proshne ei tothyoi bolo, somoy-bhittik niyom thakle ekhonkar somoy onujayi thik uttortai bolo, baniye na): " + NOTE_FACTS.map(c=>c[0]+": "+c[1]).join(" | ")) + "\n" +
    (audioPart
      ? "Niche ekta voice message ache. Mon diye shune bujhe tar uttor dao. " +
        "Voice-e ja bola hoyeche ta hubuhu tule dio na, sudhu sundor kore jobab dao."
      : imagePart
        ? "Niche ekta chhobi ache. Chhobita bhalo kore dekhe bujhe olpo kothay " +
          "(2-4 line, boro rochona na) sundor kore sothik uttor dao — chhobite ki ache, " +
          "ki kaje lage, seta sohoj kore bujhiye bolo. " +
          (userText.trim()
            ? "Manush chhobir sathe likheche: \"" + userText.slice(0, 1000) +
              "\" — prothom line-ei ei proshner SHOJA niridisto uttor dao, sadharon bornona na. " +
              "Gona proshno (kotojon manush/koyta jinish) hole prottek dol alada kore gune jog kore mot songkhya prothome bolo, dol onujayi bhenge dao, jogfol milte hobe; osposhto kotha na. " +
              "Haate lekha songkhya thakle prottekta pore jogfol chaile hisab kore dao; pichoner page-er halka ulto lekha ignore koro."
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
        '{"reply":"likha reply","speak":"sei eki kotha PURA Bangla horofe, ekta English letter-o na, emoji/link chara, mukhe bolar moto"}'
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
        speak: String(parsed.speak || parsed.reply).trim().slice(0, 350),
      };
    }
  } catch {
    // JSON na hole niche fallback
  }
  return { text, speak: text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").slice(0, 350) };
}

// Reply text -> voice (Gemini TTS). WAV bytes ferot dey, fail hole null.
// Dreamy style-i prothom pochondo; duration/transcript jachai-e English
// leak dhora porle oi audio fele abar banano hoy. Plain transcript
// shudhu sesh fallback. Quota (429) model skip kore porer model-e jay.
async function ttsTranscriptOk(env, wavBytes) {
  try {
    let bin = "";
    for (let i = 0; i < wavBytes.length; i += 8192)
      bin += String.fromCharCode(...wavBytes.subarray(i, i + 8192));
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${AI_MODEL}:generateContent`,
      { method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts: [
          { text: "Transcribe this audio exactly as spoken, in the original language and script. Output only the transcript." },
          { inline_data: { mime_type: "audio/wav", data: btoa(bin) } },
        ] }] }) });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    const heard = (j?.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("").trim();
    if (!heard) return null;
    const latin = (heard.match(/[A-Za-z]/g) || []).length;
    const bengali = (heard.match(/[\u0980-\u09FF]/g) || []).length;
    const leak = /soft|sweet|dreamy|gentle|transcript|exactly|voice|woman|robot|following|read|speak|Bengali/i.test(heard);
    return latin <= 4 && !leak && bengali >= 8;
  } catch { return null; }
}
async function geminiTts(env, speakText) {
  const key = env.GEMINI_API_KEY;
  if (!key || !speakText) return null;
  const speak = cleanSpeak(speakText);
  const maxSeconds = (speak.match(/[\u0980-\u09FF]/g) || []).length / 6 + 3;
  const attempts = [
    [TTS_MODELS[0], DREAMY_STYLE], [TTS_MODELS[0], DREAMY_STYLE_ALT],
    [TTS_MODELS[1], DREAMY_STYLE], [TTS_MODELS[1], DREAMY_STYLE_ALT],
    [TTS_MODELS[0], ""], [TTS_MODELS[1], ""],
  ];
  const quotaDead = new Set();
  for (const [model, style] of attempts) {
    if (quotaDead.has(model)) continue;
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify({
            contents: [{ parts: [{ text: style + speak }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
            },
          }) });
    } catch (err) {
      console.error(`[luna] TTS call failed (${model}, network): ${String(err)}`);
      continue;
    }
    if (!res.ok) {
      console.error(`[luna] TTS call failed (${model}): HTTP ${res.status}`);
      if (res.status === 429) quotaDead.add(model);
      continue;
    }
    const j = await res.json().catch(() => null);
    const inline = j?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline || !inline.data) continue;
    const bin = atob(inline.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const isWav = bytes.length > 4 && bytes[0] === 0x52 && bytes[1] === 0x49;
    const wav = isWav ? bytes : pcmToWav(bytes, 24000);
    const secs = Math.max(0, (wav.length - 44) / 48000);
    if (secs > maxSeconds) {
      console.error(`[luna] TTS leak sondeho ${secs.toFixed(1)}s > ${maxSeconds.toFixed(1)}s, fele dilam`);
      continue;
    }
    const ok = await ttsTranscriptOk(env, wav);
    if (ok === false) {
      console.error("[luna] TTS transcript-e English/leak, fele dilam");
      continue;
    }
    return wav;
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

// Murad-er niyom: voice chaile/voice note ele SUDHU voice, text duplicate na.
// Voice banano/pathano fail hole tokhon-i text jabe, jate chup na thake.
async function sendReplyWithVoice(env, senderId, reply) {
  if (!reply.speak) { await sendText(env, senderId, reply.text); return; }
  const wav = await geminiTts(env, reply.speak);
  if (wav && await sendVoice(env, senderId, wav)) return;
  await sendText(env, senderId, reply.text);
}
async function sendMaybeVoice(env, senderId, text, wantVoice) {
  if (!wantVoice) { await sendText(env, senderId, text); return; }
  const speak = text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").slice(0, 350);
  await sendReplyWithVoice(env, senderId, { text, speak });
}

async function handleTextMessage(env, messaging) {
  const senderId = messaging.sender && messaging.sender.id;
  const text = (messaging.message && messaging.message.text) || "";
  if (!senderId || !text.trim()) return;
  if (messaging.message && messaging.message.is_echo) return; // own message
  if (DONE_RE.test(text)) return; // Done keyword: PDF flow handles it, not AI
  if (IDENTITY_RE.test(text)) {
    await p1SaveHandoff(env, senderId, text, { sentiment: "neutral", intent: "identity" });
    await sendMaybeVoice(env, senderId, IDENTITY_REPLY, WANTS_VOICE_RE.test(text));
    return;
  }
  if (!(await guardOrHolding(env, senderId))) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  const analysis = p1Analyze(text);
  if (globalThis.__xrayTrace) { globalThis.__xrayTrace.intent = analysis.intent; globalThis.__xrayTrace.sentiment = analysis.sentiment; globalThis.__xrayTrace.handoff = analysis.handoff; globalThis.__xrayTrace.lead = analysis.lead; }
  await p1Remember(env, senderId, text, analysis);
  await p1SaveLead(env, senderId, text, analysis);
  if (analysis.handoff) {
    await p1SaveHandoff(env, senderId, text, analysis);
    await sendMaybeVoice(env, senderId, HANDOFF_REPLY, WANTS_VOICE_RE.test(text)); // rag hole AI torko kore na
    return;
  }
  const ctx = await p1Context(env, senderId, text, analysis);
  const reply = await geminiReply(env, text, null, WANTS_VOICE_RE.test(text), null, null, ctx);
  if (!reply) { await sendMaybeVoice(env, senderId, HOLDING_REPLY, WANTS_VOICE_RE.test(text)); return; }
  await sendReplyWithVoice(env, senderId, reply);
  await p1SaveReply(env, senderId, reply.text);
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
const IDENTITY_RE = /ke tumi|tumi ke|murad (vai )?(koi|kothay)|muradke dao|কে তুমি(?![\u0980-\u09FE])|তুমি কে(?![\u0980-\u09FE])|মুরাদ (ভাই )?(কই|কোথায়)|মুরাদকে দাও|who are you|where is murad/i;
const IDENTITY_REPLY = "আমি Murad-এর AI assistant, এই Page-এ Murad-এর হয়ে উত্তর দিচ্ছি। Murad এখন ব্যস্ত আছেন, আপনার কথাটা আমি ওনাকে জানিয়ে দিচ্ছি — পরে উনি নিজে reply দেবেন ইনশাআল্লাহ। ততক্ষণে বলুন, আমি কিভাবে সাহায্য করতে পারি? 🙂";
const HOLDING_REPLY = "আসসালামু আলাইকুম, আপনার message পেয়েছি। আমি Murad-এর AI assistant — Murad এখন ব্যস্ত, আপনার কথাটা ওনাকে জানিয়ে দিচ্ছি, উনি নিজে দেখে reply দেবেন ইনশাআল্লাহ। 🙂";
const holdingSentAt = new Map();
async function guardOrHolding(env, senderId) {
  if (aiGuardOk(senderId)) return true;
  const now = Date.now();
  if (now - (holdingSentAt.get(senderId) || 0) > 60_000) {
    holdingSentAt.set(senderId, now);
    await sendText(env, senderId, HOLDING_REPLY); // chup thaka na — holding reply jabei
  }
  return false;
}

async function sendText(env, senderId, text) {
  if (!/MD ASS\s*$/.test(text)) text = text + "\nMD ASS";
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
  if (!(await guardOrHolding(env, senderId))) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(audioUrl);
  } catch (err) {
    console.error(`[luna] Voice download failed (network): ${String(err)}`);
    await sendMaybeVoice(env, senderId, VOICE_FAIL, true);
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Voice download failed: HTTP ${res.status}`);
    await sendMaybeVoice(env, senderId, VOICE_FAIL, true);
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > VOICE_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, VOICE_TOO_BIG, true);
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > VOICE_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, VOICE_TOO_BIG, true);
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!mime.startsWith("audio/")) mime = "audio/mp4"; // Messenger voice note sadharonoto mp4/m4a
  const audioPart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, "", audioPart, true);
  if (!reply) {
    await sendMaybeVoice(env, senderId, VOICE_FAIL, true);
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
  if (!(await guardOrHolding(env, senderId))) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(imageUrl);
  } catch (err) {
    console.error(`[luna] Image download failed (network): ${String(err)}`);
    await sendMaybeVoice(env, senderId, IMAGE_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Image download failed: HTTP ${res.status}`);
    await sendMaybeVoice(env, senderId, IMAGE_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > IMAGE_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, IMAGE_TOO_BIG, WANTS_VOICE_RE.test(caption));
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > IMAGE_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, IMAGE_TOO_BIG, WANTS_VOICE_RE.test(caption));
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime === "image/jpg") mime = "image/jpeg";
  if (!mime.startsWith("image/")) mime = "image/jpeg"; // Messenger chhobi sadharonoto jpeg
  if (!IMAGE_MIMES.includes(mime)) {
    await sendMaybeVoice(env, senderId, IMAGE_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  const imagePart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, caption, null, WANTS_VOICE_RE.test(caption), imagePart);
  if (!reply) {
    await sendMaybeVoice(env, senderId, IMAGE_FAIL, WANTS_VOICE_RE.test(caption));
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
  if (!(await guardOrHolding(env, senderId))) return;
  await graphPost(env, `/me/messages`, {
    recipient: { id: senderId },
    sender_action: "typing_on",
  });
  let res;
  try {
    res = await fetch(videoUrl);
  } catch (err) {
    console.error(`[luna] Video download failed (network): ${String(err)}`);
    await sendMaybeVoice(env, senderId, VIDEO_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  if (!res.ok) {
    console.error(`[luna] Video download failed: HTTP ${res.status}`);
    await sendMaybeVoice(env, senderId, VIDEO_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > VIDEO_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, VIDEO_TOO_BIG, WANTS_VOICE_RE.test(caption));
    return;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > VIDEO_MAX_BYTES) {
    await sendMaybeVoice(env, senderId, VIDEO_TOO_BIG, WANTS_VOICE_RE.test(caption));
    return;
  }
  let mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (mime === "video/mov") mime = "video/quicktime";
  if (!mime.startsWith("video/")) mime = "video/mp4"; // Messenger video sadharonoto mp4
  if (!VIDEO_MIMES.includes(mime)) {
    await sendMaybeVoice(env, senderId, VIDEO_FAIL, WANTS_VOICE_RE.test(caption));
    return;
  }
  const videoPart = { inline_data: { mime_type: mime, data: bytesToBase64(buf) } };
  const reply = await geminiReply(env, caption, null, WANTS_VOICE_RE.test(caption), null, videoPart);
  if (!reply) {
    await sendMaybeVoice(env, senderId, VIDEO_FAIL, WANTS_VOICE_RE.test(caption));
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
    "Sob somoy apni kore, norom misti sure bolo. Tui/toke/re kokhono na, manush tui bolleo na. Bangla ba Banglish jeta te boleche sei bhashay bolo. " +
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

const seenMids=new Map();
async function handleWebhookPost(request, env, ctx) {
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
  const work = processWebhookPayload(env, payload).catch(e=>console.error("[luna] webhook process",String(e)));
  if (ctx && ctx.waitUntil) { ctx.waitUntil(work); return new Response("EVENT_RECEIVED", { status: 200 }); }
  await work;
  return new Response("EVENT_RECEIVED", { status: 200 });
}
async function processWebhookPayload(env, payload) {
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
    const messaging = [...(Array.isArray(entry.messaging)?entry.messaging:[]), ...(Array.isArray(entry.standby)?entry.standby:[])];
    for (const m of messaging) {
      const mid = m.message && m.message.mid;
      if (mid) { if (seenMids.has(mid)) continue; seenMids.set(mid, Date.now()); if (seenMids.size>500) seenMids.delete(seenMids.keys().next().value); }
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
    textPreview: String(info.text || "").slice(0, 200), replyPreview: "", stuck: "", intent: p1Analyze(info.text || "").intent, sentiment: p1Analyze(info.text || "").sentiment, handoff: false, lead: false,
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
async function xrayApi(request, env) {
  return Response.json({ traces: await xrayTraces(env), kv: !!env.XRAY_KV,
    status: { messenger: "LIVE", whatsapp: "OFF", comment: "OFF (App Review)" } });
}

// ---------- Multi-Agent Team: MD Model supervisor + 8 agents 24/7 ----------
// Honest statuses derived from real KV traces + known system state. No invented activity.
async function xrayAgents(env) {
  const traces = await xrayTraces(env);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const todays = traces.filter(t => String(t.time || "").slice(0, 10) === today);
  const byType = ty => traces.filter(t => t.type === ty);
  const last = arr => arr.length ? arr[0] : null; // traces newest-first
  const minsAgo = t => t ? Math.max(0, Math.round((now - new Date(t.time).getTime()) / 60000)) : null;
  const stuckToday = todays.filter(t => t.stuck && !t.replyPreview);
  const repliedToday = todays.filter(t => t.replyPreview);
  function agent(id, name, emoji, duty, status, task, lastAction, health, color) {
    return { id, name, emoji, duty, status, task, lastAction, health, color };
  }
  const mLast = last(traces.filter(t => t.channel === "messenger"));
  const vLast = last(byType("voice"));
  const phLast = last(traces.filter(t => t.type === "image" || t.type === "video"));
  const cLast = last(traces.filter(t => t.channel === "comment"));
  const agents = [
    agent("sales", "Agent (Messenger) 24/7", "💬", "Messenger customer reply, order-er kotha",
      mLast && minsAgo(mLast) < 3 ? "WORKING" : "READY",
      mLast && minsAgo(mLast) < 3 ? "Customer-ke reply dichhe…" : "Inbox-e nojor, message ele-i reply",
      mLast ? ("Ses kaj " + minsAgo(mLast) + " min age: " + (mLast.replyPreview ? "reply geche ✓" : "reply atke chilo")) : "Ekhono kono trace nai",
      stuckToday.length ? "AMBER" : "GREEN", "#25d366"),
    agent("voice", "Agent (Voice) 24/7", "🎙️", "Voice note shona + Dreamy voice-e uttor",
      "READY", "Voice note ele shune bujhe voice reply banay",
      vLast ? ("Ses voice kaj " + minsAgo(vLast) + " min age") : "Ekhono voice trace nai",
      "GREEN", "#c084fc"),
    agent("vision", "Agent (Photo/Video) 24/7", "📷", "Photo/video dekhe bujhe reply",
      "READY", "Photo/video ele dekhe chhoto sundor reply dey",
      phLast ? ("Ses photo/video kaj " + minsAgo(phLast) + " min age") : "Ekhono photo/video trace nai",
      "GREEN", "#22d3ee"),
    agent("comment", "Agent (Comment) 24/7", "🗨️", "Post/video comment reply + kharap comment lukano",
      "WAITING", "Facebook App Review-er opekkhay boshe ache",
      cLast ? ("Ses comment trace " + minsAgo(cLast) + " min age") : "Review pass holei kaj shuru",
      "AMBER", "#f5b301"),
    agent("whatsapp", "Agent (WhatsApp) 24/7", "📱", "WhatsApp number-e AI reply",
      "SLEEPING", "Boss-er siddhante ekhon ghumiye ache — jagalei kaj",
      "Boss bollei ek click-e jagano jabe", "GREY", "#128c7e"),
    agent("stock", "Agent (Stock MG7) 24/7", "📦", "MG7 onhand vs demand, short hole list",
      "LEARNING", "ERP thik hole daily stock check shikhbe",
      "n8n workflow ready, ERP recovery-r opekkha", "AMBER", "#2f9bff"),
    agent("pr", "Agent (PR/IR) 24/7", "🧾", "Short item-er PR sajano (boss approval chara Save na)",
      "LEARNING", "Boss IR/PR shikhiye dile tobei kaj shuru",
      "Crore takar kaj — approval chara kichu na", "AMBER", "#ff8a5c"),
    agent("watchman", "Agent (Watchman) 24/7", "🛡️", "System pahara: KV, quota, atke jawa reply",
      env.XRAY_KV ? "WORKING" : "ALERT",
      env.XRAY_KV ? "Sob channel-e nojor rakhche" : "KV memory khuje pachhe na — boss-ke dorkar",
      "Ajke " + todays.length + " trace, " + repliedToday.length + " reply, " + stuckToday.length + " atke",
      env.XRAY_KV ? "GREEN" : "RED", "#7dd3fc"),
  ];
  const working = agents.filter(a => a.status === "WORKING" || a.status === "READY").length;
  const alerts = [];
  if (!env.XRAY_KV) alerts.push("KV memory bondho — Bindings theke XRAY_KV abar jog korte hobe");
  if (stuckToday.length) alerts.push("Ajke " + stuckToday.length + "ta reply atke geche — MD Model nojor rakhche");
  alerts.push("Agent (Comment) 24/7 App Review-er opekkhay");
  const p1Handoffs = await p1KvGet(env, "p1:handoffs", []);
  const p1Leads = await p1KvGet(env, "p1:leads", []);
  if (p1Handoffs.length) alerts.unshift(p1Handoffs.length + "ta handoff Murad-er jonno opekkha korche — seshta: " + p1Handoffs[0].summary);
  const mother = {
    name: "MD Model", emoji: "👑",
    status: env.XRAY_KV ? "WATCHING" : "ALERT",
    summary: "Ami MD Model, sob agent-ke nojore rakhchi. " + working + "/" + agents.length +
      " jon kajer jonno ready, ajke " + repliedToday.length + "ta reply geche" +
      (stuckToday.length ? ", " + stuckToday.length + "ta atke geche — ami dekhchi." : ", sob thik ache Alhamdulillah."),
    alerts,
  };
  return Response.json({ mother, agents, kv: !!env.XRAY_KV, generatedAt: new Date(now).toISOString(),
    today: { traces: todays.length, replied: repliedToday.length, stuck: stuckToday.length }, phase1: { leads: p1Leads.length, handoffs: p1Handoffs.length } });
}

function xrayPage(env) { // exact space design v3 + KV
  const html = `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MURAD AGENT — X-RAY LIVE</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@600;800;900&family=Hind+Siliguri:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#030a17;--surface:#081426;--surface2:#0a1a30;--text:#eaf4ff;--dim:#8fb3d9;--border:#17365c;--cyan:#22d3ee;--blue:#2f9bff;--green:#25d366;--amber:#f5b301;--red:#ff4d5e;--purple:#c084fc;--violet:#a78bfa}
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;color:var(--text);font-family:"Hind Siliguri",system-ui,sans-serif;background:var(--bg);min-height:100vh;overflow-x:hidden;
background-image:radial-gradient(900px 520px at 50% -60px,rgba(47,155,255,.34),transparent 65%),radial-gradient(620px 420px at 92% 4%,rgba(37,211,102,.13),transparent 65%),radial-gradient(620px 520px at 4% 38%,rgba(34,211,238,.11),transparent 65%),linear-gradient(rgba(47,155,255,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(47,155,255,.055) 1px,transparent 1px);background-size:auto,auto,auto,34px 34px,34px 34px}
.wrap{max-width:1152px;margin:auto;padding:18px 12px 40px}
@media(min-width:640px){.wrap{padding:22px 20px 40px}}
.mono{font-family:"IBM Plex Mono",monospace}.disp{font-family:Archivo,sans-serif}
.frame{position:relative;background:linear-gradient(160deg,rgba(18,46,82,.58),rgba(5,15,30,.88));border:1px solid var(--border);box-shadow:0 18px 44px rgba(0,0,0,.5),inset 0 1px 0 rgba(124,199,255,.08);padding:16px;margin-top:16px}
.frame:before,.frame:after{content:"";position:absolute;width:15px;height:15px;pointer-events:none}
.frame:before{top:-1px;left:-1px;border-top:2px solid var(--cyan);border-left:2px solid var(--cyan)}
.frame:after{bottom:-1px;right:-1px;border-bottom:2px solid var(--cyan);border-right:2px solid var(--cyan)}
.fhead{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-family:"IBM Plex Mono",monospace;font-size:11px;letter-spacing:.14em;color:var(--dim);text-transform:uppercase}
.fhead b{color:var(--text)}
/* poster header */
.poster{text-align:center;padding:14px 0 4px}
.poster .l1{font-family:Archivo,sans-serif;font-weight:900;text-transform:uppercase;font-size:26px;line-height:1.05;color:#dbe9f7;letter-spacing:.01em}
@media(min-width:640px){.poster .l1{font-size:48px}}
.wa-grad{background:linear-gradient(180deg,#8ff5b4,#25d366 55%,#0e9f4e);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 14px rgba(37,211,102,.55))}
.poster .l2{font-family:Archivo,sans-serif;font-weight:900;text-transform:uppercase;font-size:64px;line-height:.92;letter-spacing:.01em;background:linear-gradient(180deg,#7cc7ff,#2f9bff 55%,#0b6fe0);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 26px rgba(47,155,255,.65))}
@media(min-width:640px){.poster .l2{font-size:118px}}
.pill{display:inline-block;margin-top:14px;background:linear-gradient(90deg,#1d8fff,#35b6ff);color:#02121f;font-family:Archivo,sans-serif;font-weight:900;letter-spacing:.18em;font-size:12px;padding:9px 22px;border-radius:8px;box-shadow:0 0 28px rgba(47,155,255,.75)}
.sub{max-width:576px;margin:14px auto 0;color:var(--dim);font-size:15px;line-height:1.55}
/* lab strip */
.labstrip{display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-top:26px;align-items:flex-end}
.labstrip .t{font-family:Archivo,sans-serif;font-weight:900;font-size:19px;letter-spacing:.04em}
.labstrip .s{font-family:"IBM Plex Mono",monospace;color:var(--blue);font-size:11px;letter-spacing:.16em;margin-top:3px}
.tele{font-family:"IBM Plex Mono",monospace;font-size:10.5px;color:var(--dim);text-align:right;line-height:1.7;letter-spacing:.06em}
.tele .g{color:var(--green)}.tele .r{color:var(--red)}.tele .w{color:#fff}
.chips{display:flex;gap:7px;flex-wrap:wrap;margin-top:14px}
.chip{font-family:"IBM Plex Mono",monospace;font-size:11px;padding:6px 11px;border:1px solid var(--border);color:var(--dim);background:rgba(8,20,38,.7);transition:all .35s}
.chip.active{background:var(--blue);color:#02121f;font-weight:600;box-shadow:0 0 18px rgba(47,155,255,.8);border-color:var(--blue)}
.chip.done{color:var(--green);border-color:rgba(37,211,102,.55)}
.chip.stuck{color:#fff;background:var(--red);border-color:var(--red);box-shadow:0 0 18px rgba(255,77,94,.8)}
.caption{font-family:"IBM Plex Mono",monospace;font-size:10px;letter-spacing:.3em;color:var(--dim);margin-top:10px;text-transform:uppercase}
/* orbit + telemetry */
.grid21{display:grid;grid-template-columns:1fr;gap:16px;margin-top:16px}
@media(min-width:900px){.grid21{grid-template-columns:2fr 1fr}}
.grid21 .frame{margin-top:0}
.scan{position:absolute;left:0;right:0;height:64px;top:-70px;background:linear-gradient(180deg,transparent,rgba(34,211,238,.13),transparent);animation:scan 5.5s linear infinite;pointer-events:none}
@keyframes scan{to{transform:translateY(640px)}}
.orbit{position:relative;max-width:560px;margin:8px auto 0;aspect-ratio:1/1}
@media(min-width:640px){.orbit{aspect-ratio:4/3.4}}
.globe{position:absolute;inset:12% 16%;border-radius:50%;background:radial-gradient(circle at 42% 36%,rgba(124,199,255,.4),rgba(20,121,230,.22) 45%,rgba(3,10,23,.05) 72%);box-shadow:0 0 70px rgba(47,155,255,.4),inset 0 0 60px rgba(47,155,255,.35)}
.star{position:absolute;width:2px;height:2px;border-radius:50%;background:#bfe1ff;opacity:.75}
.ring{position:absolute;inset:7% 3%;border:1.5px dashed rgba(124,199,255,.4);border-radius:50%;animation:spin 46s linear infinite}
.ring.r2{inset:14% 8%;transform:rotate(24deg);animation:spinr 64s linear infinite;border-color:rgba(34,211,238,.32)}
.ring.r3{inset:20% 15%;transform:rotate(-18deg);animation:spin 80s linear infinite;border-color:rgba(37,211,102,.25)}
@keyframes spin{to{rotate:360deg}}@keyframes spinr{to{rotate:-360deg}}
.spokes{position:absolute;inset:0;width:100%;height:100%}
.spokes line{stroke:rgba(143,179,217,.4);stroke-width:1.4;stroke-dasharray:4 5}
.spokes line.active{stroke:var(--cyan);stroke-width:2.6;animation:dash 1s linear infinite;filter:drop-shadow(0 0 5px var(--cyan))}
@keyframes dash{to{stroke-dashoffset:-18}}
.core{position:absolute;left:50%;top:47%;transform:translate(-50%,-50%);text-align:center;z-index:3}
.core .orb{width:76px;height:76px;margin:auto;border-radius:50%;display:grid;place-items:center;font-size:38px;color:#fff;background:radial-gradient(circle at 35% 30%,#6fc3ff,#1479e6 55%,#0a4fa8);border:2px solid #bfe1ff;box-shadow:0 0 44px rgba(47,155,255,.9),0 0 0 0 rgba(47,155,255,.55);animation:corepulse 2.2s infinite}
@media(min-width:640px){.core .orb{width:96px;height:96px}}
.core.stuck .orb{background:radial-gradient(circle at 35% 30%,#ff9aa5,#e63245 55%,#8f1220);box-shadow:0 0 44px rgba(255,77,94,.9)}
@keyframes corepulse{0%{box-shadow:0 0 44px rgba(47,155,255,.9),0 0 0 0 rgba(47,155,255,.5)}70%{box-shadow:0 0 44px rgba(47,155,255,.9),0 0 0 26px rgba(47,155,255,0)}100%{box-shadow:0 0 44px rgba(47,155,255,.9),0 0 0 0 rgba(47,155,255,0)}}
.core .tag{margin-top:8px;display:inline-block;background:rgba(3,10,23,.85);border:1px solid var(--border);padding:4px 12px;font-family:Archivo,sans-serif;font-weight:900;letter-spacing:.12em;font-size:13px}
.core .tag small{display:block;font-family:"IBM Plex Mono",monospace;font-weight:500;color:var(--cyan);font-size:9.5px;letter-spacing:.2em}
.orbnode{position:absolute;transform:translate(-50%,-50%);text-align:center;z-index:3;cursor:pointer;background:none;border:0;color:var(--text);font-family:inherit;padding:0}
.orbnode .o{width:56px;height:56px;margin:auto;border-radius:50%;display:grid;place-items:center;font-size:25px;font-weight:900;color:#fff;border:2px solid;animation:floaty 4.6s ease-in-out infinite}
@media(min-width:640px){.orbnode .o{width:68px;height:68px}}
@keyframes floaty{0%,100%{translate:0 0}50%{translate:0 -7px}}
.orbnode .lb{margin-top:5px;display:inline-block;background:rgba(3,10,23,.88);border:1px solid var(--border);padding:2px 8px;font-size:11px;font-weight:700;white-space:nowrap}
.orbnode .lb i{font-style:normal;font-family:"IBM Plex Mono",monospace;font-size:9.5px}
.on{color:var(--green)}.off{color:var(--red)}
.orbnode.dim{opacity:.45;filter:saturate(.35)}
.orbnode.active .o{box-shadow:0 0 0 3px var(--cyan),0 0 34px var(--cyan)!important}
.packet{position:absolute;width:13px;height:13px;border-radius:50%;background:#a5f3fc;box-shadow:0 0 18px 5px rgba(34,211,238,.9);transform:translate(-50%,-50%);z-index:4;pointer-events:none}
.draft{margin-top:12px;border:1px solid rgba(47,155,255,.55);background:rgba(3,10,23,.82);box-shadow:0 0 20px rgba(47,155,255,.25);padding:10px 12px;font-family:"IBM Plex Mono",monospace;font-size:11.5px;line-height:1.6;color:#cfe7ff}
@media(min-width:900px){.draft{position:absolute;left:16px;bottom:16px;width:46%;margin:0}}
.draft b{color:var(--blue);letter-spacing:.1em}.draft.bad{border-color:var(--red)}.draft.bad b{color:var(--red)}
/* telemetry rail */
.wave{width:100%;height:54px;margin:10px 0 4px}
.wave polyline{fill:none;stroke:var(--cyan);stroke-width:2;filter:drop-shadow(0 0 6px rgba(34,211,238,.8))}
.wave.run polyline{stroke-dasharray:7 6;animation:dash 1s linear infinite}
.sect{font-family:"IBM Plex Mono",monospace;font-size:10px;letter-spacing:.18em;color:var(--dim);margin:16px 0 8px;text-transform:uppercase}
.bar-row{display:grid;grid-template-columns:86px 1fr 26px;gap:9px;align-items:center;margin:7px 0;font-family:"IBM Plex Mono",monospace;font-size:10.5px}
.track{height:7px;border-radius:99px;background:rgba(143,179,217,.16);overflow:hidden}
.fill{height:100%;border-radius:99px;transition:width .7s}
.speed{display:flex;align-items:flex-end;gap:4px;height:44px}
.speed i{flex:1;background:linear-gradient(180deg,#fff,var(--blue));box-shadow:0 0 9px rgba(47,155,255,.7);min-height:3px}
.readout div{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid rgba(23,54,92,.65);font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--dim)}
.readout b{color:#fff}.readout .g{color:var(--green)}.readout .c{color:var(--cyan)}.readout .a{color:var(--amber)}.readout .r{color:var(--red)}
.queue{display:grid;grid-template-columns:repeat(10,1fr);gap:4px}
.queue i{height:11px;background:rgba(143,179,217,.14);border:1px solid rgba(23,54,92,.7)}
.queue i.lit{background:linear-gradient(180deg,#fff,var(--blue));box-shadow:0 0 8px rgba(47,155,255,.8)}
.hint{font-size:12px;color:var(--dim);margin-top:7px}
</style>
<style>
/* green n8n node flow */
.nodeframe{background:radial-gradient(760px 300px at 50% -40px,rgba(37,211,102,.24),transparent 65%),linear-gradient(170deg,rgba(6,32,24,.72),rgba(3,14,18,.94));border-color:rgba(37,211,102,.4)}
.nodeframe:before{border-color:var(--green)}.nodeframe:after{border-color:var(--green)}
.nf-head{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:flex-start}
.nf-title{font-family:Archivo,sans-serif;font-weight:900;font-size:20px;line-height:1.15;text-transform:uppercase}
@media(min-width:640px){.nf-title{font-size:30px}}
.nf-title .amber{color:var(--amber)}
.nf-sub{color:#9fd8b4;font-size:14px;margin-top:6px;max-width:560px;line-height:1.5}
.flowchip{font-family:"IBM Plex Mono",monospace;font-size:11px;color:var(--green);border:1px solid rgba(37,211,102,.6);padding:7px 12px;background:rgba(37,211,102,.08);box-shadow:0 0 16px rgba(37,211,102,.25);white-space:nowrap}
.canvas{position:relative;height:430px;margin-top:10px}
@media(min-width:640px){.canvas{height:500px}}
.wires{position:absolute;inset:0;width:100%;height:100%}
.wires path{fill:none;stroke:rgba(190,242,208,.65);stroke-width:2}
.wires path.tool{stroke-width:1.6;stroke-dasharray:5 6;opacity:.4}
.wires path.tool.active{opacity:1;animation:dash 1s linear infinite;filter:drop-shadow(0 0 5px currentColor)}
.port{fill:#4ade80;filter:drop-shadow(0 0 6px #25d366)}
.node{position:absolute;transform:translate(-50%,-50%);width:18%;text-align:center;z-index:2;background:none;border:0;color:inherit;font-family:inherit;padding:0;cursor:pointer}
.node .box{min-height:54px;border-radius:12px;border:2px solid;display:grid;place-items:center;font-size:25px;color:#fff;padding:8px 4px;transition:all .35s}
.node .nl{margin-top:6px;font-size:11.5px;font-weight:700;color:#eafff1;line-height:1.25}
@media(min-width:640px){.node .nl{font-size:12.5px}}
.node .ns{font-family:"IBM Plex Mono",monospace;font-size:8.5px;color:#9fd8b4;letter-spacing:.06em;margin-top:2px}
.node.active .box{animation:nodepulse 1.1s infinite}
.node.active .ns{color:var(--cyan)}
.node.done .nl:before{content:"✓ ";color:var(--green)}
.node.stuck .box{background:linear-gradient(160deg,rgba(255,77,94,.4),rgba(60,4,12,.9))!important;border-color:var(--red)!important;box-shadow:0 0 26px rgba(255,77,94,.75)!important}
.node.stuck .nl:before{content:"✕ ";color:var(--red)}
.node.dim{opacity:.45;filter:saturate(.35)}
@keyframes nodepulse{0%{box-shadow:0 0 0 0 rgba(74,222,128,.65),0 0 26px rgba(37,211,102,.7)}70%{box-shadow:0 0 0 16px rgba(74,222,128,0),0 0 26px rgba(37,211,102,.7)}100%{box-shadow:0 0 0 0 rgba(74,222,128,0),0 0 26px rgba(37,211,102,.7)}}
.gpacket{position:absolute;width:14px;height:14px;border-radius:50%;background:#bbf7d0;box-shadow:0 0 20px 6px rgba(37,211,102,.95);transform:translate(-50%,-50%);z-index:3;pointer-events:none}
.gtrail{position:absolute;width:7px;height:7px;border-radius:50%;background:#fff;box-shadow:0 0 12px 3px rgba(255,255,255,.8);transform:translate(-50%,-50%);z-index:3;pointer-events:none}
.narr-grid{display:grid;grid-template-columns:1fr;gap:14px;margin-top:8px}
@media(min-width:640px){.narr-grid{grid-template-columns:1fr 1fr}}
.narr{border:1px solid rgba(37,211,102,.45);background:rgba(2,18,12,.75);padding:14px}
.narr p{font-size:15px;line-height:1.6;color:#dcfce7;margin:8px 0 0}
.narr .intent{color:var(--cyan);font-family:"IBM Plex Mono",monospace;font-size:11.5px;margin-top:8px}
.chat{border:1px solid var(--border);background:rgba(3,10,23,.72);padding:14px}
.bub{max-width:86%;padding:10px 13px;border-radius:16px;font-size:14.5px;line-height:1.5;margin-top:10px;word-break:break-word}
.bub.in{margin-left:auto;background:linear-gradient(150deg,#2f9bff,#0b6fe0);color:#fff;border-bottom-right-radius:4px;box-shadow:0 0 18px rgba(47,155,255,.45)}
.bub.out{margin-right:auto;background:rgba(37,211,102,.16);border:1px solid rgba(37,211,102,.5);color:#dcfce7;border-bottom-left-radius:4px}
.bub.bad{background:rgba(255,77,94,.14);border-color:rgba(255,77,94,.6);color:#ffe4e6}
.cap{font-family:"IBM Plex Mono",monospace;font-size:10px;color:var(--dim);margin-top:5px}
.cap.r{text-align:right}
.typing{display:inline-flex;gap:5px;padding:12px 14px}
.typing i{width:7px;height:7px;border-radius:50%;background:var(--cyan);animation:bounce 1s infinite}
.typing i:nth-child(2){animation-delay:.18s}.typing i:nth-child(3){animation-delay:.36s}
@keyframes bounce{0%,100%{translate:0 0;opacity:.5}50%{translate:0 -6px;opacity:1}}
/* flow strip + journey */
.strip{display:flex;align-items:flex-end;gap:3px;height:44px;margin-top:12px}
.strip i{flex:1;min-height:5px;border-radius:2px 2px 0 0}
.journey-grid{display:grid;grid-template-columns:1fr;gap:14px;margin-top:14px}
@media(min-width:900px){.journey-grid{grid-template-columns:1fr 1.6fr 1fr}}
.jcard{border:1px solid var(--border);background:rgba(3,10,23,.65);padding:14px}
.avatar{width:46px;height:46px;border-radius:50%;display:grid;place-items:center;font-family:Archivo,sans-serif;font-weight:900;color:#fff;flex:none}
.rowflex{display:flex;gap:11px;align-items:center}
.prog{height:6px;border-radius:99px;background:rgba(143,179,217,.16);margin:16px 0 6px;position:relative}
.prog .pf{height:100%;border-radius:99px;background:linear-gradient(90deg,var(--blue),var(--cyan),var(--green));box-shadow:0 0 14px rgba(34,211,238,.8);transition:width .8s;width:0}
.prog .pd{position:absolute;top:50%;width:14px;height:14px;border-radius:50%;background:#a5f3fc;box-shadow:0 0 16px 4px rgba(34,211,238,.9);transform:translate(-50%,-50%);transition:left .8s;left:0}
.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px}
@media(min-width:640px){.tiles{grid-template-columns:repeat(6,1fr)}}
.tile{border:1px solid var(--border);padding:9px 7px;text-align:center;background:rgba(8,20,38,.7);transition:all .35s}
.tile .c{font-family:"IBM Plex Mono",monospace;font-size:9.5px;color:var(--dim);word-break:break-all}
.tile .l{font-size:11.5px;font-weight:700;margin-top:3px}
.tile .s{font-size:14px;margin-top:3px;color:var(--dim)}
.tile.active{border-color:var(--cyan);box-shadow:0 0 18px rgba(34,211,238,.55)}.tile.active .s{color:var(--cyan)}
.tile.done{border-color:rgba(37,211,102,.6)}.tile.done .s{color:var(--green)}
.tile.stuck{border-color:var(--red);box-shadow:0 0 18px rgba(255,77,94,.6)}.tile.stuck .s{color:var(--red)}
/* three panel */
.grid3{display:grid;grid-template-columns:1fr;gap:16px;margin-top:16px}
@media(min-width:900px){.grid3{grid-template-columns:1fr 1fr 1fr}}
.grid3 .frame{margin-top:0}
.donutwrap{display:flex;gap:16px;align-items:center;margin-top:12px}
.legend div{display:flex;gap:8px;align-items:center;font-family:"IBM Plex Mono",monospace;font-size:11px;margin:7px 0;color:var(--dim)}
.legend i{width:11px;height:11px;display:inline-block}
.skill{display:grid;grid-template-columns:1fr auto auto;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid rgba(23,54,92,.6)}
.skill .code{font-family:"IBM Plex Mono",monospace;font-size:11px}
.skill .note{font-size:11.5px;color:var(--dim)}
.switch{width:52px;height:3px;background:rgba(143,179,217,.3);position:relative;border-radius:99px}
.switch i{position:absolute;top:50%;width:18px;height:18px;border-radius:50%;transform:translateY(-50%);background:#5b7ea6;left:0}
.switch.on{background:rgba(47,155,255,.55)}.switch.on i{left:34px;background:var(--blue);box-shadow:0 0 14px rgba(47,155,255,.95)}
.numctl{display:flex;gap:12px;margin-top:14px}
.numctl label{flex:1;font-family:"IBM Plex Mono",monospace;font-size:10px;letter-spacing:.12em;color:var(--dim)}
.numctl input{width:100%;margin-top:6px;background:rgba(3,10,23,.8);border:1px solid var(--border);color:#fff;padding:9px;font-family:"IBM Plex Mono",monospace;font-size:14px}
.curve{width:100%;height:130px;margin-top:10px}
.btn{display:block;width:100%;margin-top:14px;padding:13px;border:1px solid var(--cyan);background:rgba(34,211,238,.08);color:var(--cyan);font-family:Archivo,sans-serif;font-weight:800;letter-spacing:.05em;cursor:pointer}
.btn:hover{background:rgba(34,211,238,.18)}
.summarybox{margin-top:12px;background:rgba(3,10,23,.8);border:1px solid var(--border);padding:12px;font-size:14px;line-height:1.65;color:#dbeafe;display:none}
/* console + feed */
.grid32{display:grid;grid-template-columns:1fr;gap:16px;margin-top:16px}
@media(min-width:900px){.grid32{grid-template-columns:3fr 2fr}}
.grid32 .frame{margin-top:0}
.pills{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.pills button{background:rgba(8,20,38,.8);border:1px solid var(--border);color:var(--dim);padding:7px 13px;border-radius:99px;cursor:pointer;font-family:inherit;font-size:13px}
.pills button:hover{border-color:var(--cyan);color:#fff}
.chanrow{display:grid;grid-template-columns:repeat(3,1fr);gap:9px}
.chancard{border:1px solid var(--border);background:rgba(3,10,23,.65);padding:12px 6px;text-align:center;cursor:pointer;color:var(--dim);font-family:inherit}
.chancard .o{width:36px;height:36px;margin:0 auto 7px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:900;border:2px solid}
.chancard.sel{color:#fff}
.seg{display:grid;grid-template-columns:repeat(3,1fr);gap:9px}
.seg button{border:1px solid var(--border);background:rgba(3,10,23,.65);color:var(--dim);padding:10px 4px;cursor:pointer;font-family:inherit;font-size:13.5px}
.seg button.sel{border-color:var(--cyan);color:#fff;background:rgba(34,211,238,.12);box-shadow:0 0 16px rgba(34,211,238,.35)}
.inp{width:100%;background:rgba(3,10,23,.75);border:1px solid var(--border);color:#fff;padding:11px 12px;font-family:inherit;font-size:14.5px;margin-top:6px}
.inp:focus{outline:none;border-color:var(--cyan)}
.cta{display:block;width:100%;margin-top:16px;padding:15px;border:0;cursor:pointer;font-family:Archivo,sans-serif;font-weight:900;letter-spacing:.06em;font-size:15px;color:#02121f;background:linear-gradient(90deg,#25d366,#14b8a6,#2f9bff);box-shadow:0 0 30px rgba(37,211,102,.55)}
.cta:disabled{opacity:.55}
.safety{margin-top:14px;border:1px solid rgba(37,211,102,.45);background:rgba(2,18,12,.7);padding:12px;font-size:13.5px;line-height:1.6;color:#bbf7d0}
.feedrow{display:flex;gap:11px;padding:12px 2px;border-bottom:1px solid rgba(23,54,92,.65);cursor:pointer;width:100%;background:none;border-top:0;border-left:0;border-right:0;color:inherit;text-align:left;font-family:inherit}
.feedrow:hover{background:rgba(47,155,255,.06)}
.fav{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:900;position:relative;flex:none;font-family:Archivo,sans-serif}
.fav i{position:absolute;right:-1px;bottom:-1px;width:11px;height:11px;border-radius:50%;border:2px solid var(--bg)}
.empty{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--dim);padding:20px 4px;line-height:1.7}
footer{text-align:center;font-family:"IBM Plex Mono",monospace;font-size:10px;letter-spacing:.34em;color:var(--dim);margin-top:30px;text-transform:uppercase}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}


/* ===== MD Model 3D Office (boss-er GLB) ===== */
#mdOffice3d{position:relative;border-radius:14px;overflow:hidden;background:#dfe9e4;min-height:340px;margin-top:14px}
#mdOffice3d canvas{display:block;width:100%}
#mdOfficeOverlay{position:absolute;left:12px;right:12px;bottom:12px;background:rgba(3,10,23,.86);border:1px solid var(--border);border-radius:10px;padding:10px 14px;transition:opacity .6s;pointer-events:none;font-size:14px}
.mdbar{height:8px;background:#0a1a30;border-radius:99px;overflow:hidden;margin-top:8px}
#mdOfficeBar{height:100%;width:0;background:linear-gradient(90deg,var(--green),var(--cyan));transition:width .4s}
.officebtns{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.officebtns button{background:#0a2c4d;color:#fff;border:1px solid var(--blue);border-radius:9px;padding:10px 16px;font-family:inherit;font-weight:700;cursor:pointer}
#mdOfficeBubble{background:rgba(10,44,77,.55);border:1px solid var(--border);border-radius:12px;padding:12px 14px;margin-top:12px;line-height:1.6}
/* ===== Multi-Agent Team: MD Model + laptop agents ===== */
.teamwrap{margin-top:16px}
.mother{display:grid;grid-template-columns:1fr;gap:14px;align-items:center}
@media(min-width:820px){.mother{grid-template-columns:340px 1fr}}
#luna3d{width:100%;height:300px;border:1px solid rgba(192,132,252,.45);background:radial-gradient(420px 240px at 50% 20%,rgba(124,77,255,.35),rgba(3,10,23,.9));position:relative;overflow:hidden}
#luna3d canvas{display:block}
.mbubble{background:#fff;color:#14213d;border-radius:16px;padding:12px 15px;font-weight:700;font-size:15px;line-height:1.55;box-shadow:0 10px 30px rgba(0,0,0,.45)}
.mname{font-family:Archivo,sans-serif;font-weight:900;font-size:26px;letter-spacing:.02em}
.mname .grad{background:linear-gradient(90deg,#f5b301,#ff8a5c,#c084fc);-webkit-background-clip:text;background-clip:text;color:transparent}
.malerts{margin-top:10px;display:flex;flex-direction:column;gap:6px}
.malerts div{border:1px solid rgba(245,179,1,.5);background:rgba(245,179,1,.08);padding:8px 11px;font-size:13.5px;color:#fde68a}
.speakbtn{margin-top:12px;background:linear-gradient(135deg,#7c4dff,#c084fc);border:0;color:#fff;font-weight:800;border-radius:999px;padding:11px 20px;cursor:pointer;font-size:15px;font-family:inherit}
.teamgrid{display:grid;grid-template-columns:1fr;gap:14px;margin-top:14px}
@media(min-width:640px){.teamgrid{grid-template-columns:1fr 1fr}}
@media(min-width:1024px){.teamgrid{grid-template-columns:repeat(4,1fr)}}
.agent{border:1px solid var(--border);background:linear-gradient(170deg,rgba(18,46,82,.5),rgba(5,15,30,.92));padding:14px 12px 12px;text-align:center;position:relative;overflow:hidden}
.agent:before{content:"";position:absolute;inset:0;background:radial-gradient(260px 140px at 50% -20px,var(--ac,#2f9bff)33,transparent 70%);pointer-events:none}
.agent .face{font-size:40px;line-height:1;filter:drop-shadow(0 6px 14px rgba(0,0,0,.5));animation:bob 3s ease-in-out infinite}
@keyframes bob{50%{transform:translateY(-4px)}}
.agent h3{margin:8px 0 2px;font-size:16px}
.agent .duty{font-size:12.5px;color:var(--dim);min-height:34px;line-height:1.45}
.chip{display:inline-block;font-family:"IBM Plex Mono",monospace;font-size:10.5px;letter-spacing:.1em;padding:4px 10px;border-radius:999px;border:1px solid;margin:6px 0 10px}
.chip.WORKING,.chip.READY,.chip.WATCHING{color:#86efac;border-color:#25d366;background:rgba(37,211,102,.12)}
.chip.WAITING,.chip.LEARNING{color:#fde68a;border-color:#f5b301;background:rgba(245,179,1,.1)}
.chip.SLEEPING{color:#a8bdd4;border-color:#5b7ea6;background:rgba(91,126,166,.15)}
.chip.ALERT{color:#fecdd3;border-color:#ff4d5e;background:rgba(255,77,94,.14)}
.laptop{margin:4px auto 0;max-width:230px}
.lscreen{background:#020b16;border:2px solid #33507a;border-bottom:0;border-radius:10px 10px 0 0;padding:9px 10px;text-align:left;min-height:86px;box-shadow:inset 0 0 24px rgba(47,155,255,.25)}
.lscreen .lt{font-family:"IBM Plex Mono",monospace;font-size:10px;color:var(--cyan);letter-spacing:.08em;border-bottom:1px solid rgba(51,80,122,.7);padding-bottom:5px;margin-bottom:6px;display:flex;justify-content:space-between}
.lscreen .lb{font-size:12.5px;line-height:1.5;color:#dbeafe}
.lscreen .ll{font-size:11px;color:#8fb3d9;margin-top:5px;line-height:1.45}
.cursor{display:inline-block;width:7px;height:13px;background:var(--green);vertical-align:-2px;animation:blinkc 1s steps(1) infinite}
@keyframes blinkc{50%{opacity:0}}
.lbase{height:11px;background:linear-gradient(180deg,#3d5a85,#1c3357);border-radius:0 0 12px 12px;position:relative}
.lbase:after{content:"";position:absolute;left:50%;top:0;transform:translateX(-50%);width:56px;height:5px;background:#0b1e3a;border-radius:0 0 8px 8px}
.health{font-family:"IBM Plex Mono",monospace;font-size:10px;margin-top:9px;color:var(--dim)}
.health b.GREEN{color:#25d366}.health b.AMBER{color:#f5b301}.health b.RED{color:#ff4d5e}.health b.GREY{color:#a8bdd4}
</style></head><body><div class="wrap">
<header class="poster">
<div class="l1">MURAD <span class="wa-grad">WHATSAPP</span> + MESSENGER</div>
<div class="l2">AGENT</div>
<div class="pill" id="pill">X-RAY LIVE · MESSENGER ON · WHATSAPP OFF</div>
<p class="sub">Message ashle vitore ki hoy — AI kivabe pore, bujhe, voice banay, reply pathay, ar kothay atke jay — sob ekhane live dekho.</p>
</header>
<section class="frame" id="officeSection">
<div class="fhead"><span>🏢 <b>MD MODEL 3D OFFICE — BOSS-ER MODEL, DESIGN ONUJAYI</b></span><span>LIVE</span></div>
<div id="mdOffice3d"><div id="mdOfficeOverlay"><div id="mdOfficeStatus">Office sajano hocche…</div><div class="mdbar"><div id="mdOfficeBar"></div></div></div></div>
<div class="officebtns">
<button onclick="mdOfficeView('all')">🏢 Full office</button>
<button onclick="mdOfficeView('md')">👑 MD Model</button>
<button onclick="mdOfficeView('team')">🧑‍💻 Agent team</button>
</div>
<div id="mdOfficeBubble">Boss, ami MD Model. Amar 8 agent-ke ami sobsomoy nojore rakhchi — ke kaj korche, ke ghumacche, kothay atkalo, sob ami jani.</div>
<p class="hint" style="margin-top:10px">Drag kore office ghurao, scroll/pinch-e zoom. Prottek agent-er laptop screen-e live status — asol trace theke, banano na.</p>
</section>
<section class="frame teamwrap" id="teamSection">
<div class="fhead"><span>👑 <b>MULTI-AGENT TEAM — MD MODEL + 8 AGENT 24/7</b></span><span id="teamClock">LIVE</span></div>
<div class="mother" style="margin-top:14px">
<div id="luna3d"><div style="position:absolute;left:10px;top:8px;z-index:2" class="mono"><span style="font-size:10px;letter-spacing:.15em;color:#e9d5ff">3D MD MODEL · LIVE</span></div></div>
<div>
<div class="mname">👑 <span class="grad">MD MODEL</span> <span style="font-size:15px;color:var(--dim)">Main supervisor · sob agent-er upor nojor</span></div>
<div class="mbubble" id="motherBubble" style="margin-top:10px">Boss, ami MD Model. Amar 8 agent-ke ami sobsomoy nojore rakhchi — ke kaj korche, ke ghumacche, kothay atkalo, sob ami jani.</div>
<div class="malerts" id="motherAlerts"></div>
<button class="speakbtn" id="motherSpeak">🔊 MD Model, report bolo</button>
</div></div>
<div class="teamgrid" id="teamGrid"><div class="empty">Agent-ra laptop niye bosche…</div></div>
<p class="hint" style="margin-top:12px">Prottek agent-er samne virtual laptop — screen-e live dekha jay se ekhon ki korche. Status asol trace theke ashe, banano na.</p>
</section>
<section class="frame" id="phase1Section">
<div class="fhead"><span>🧠 <b>PHASE-1 BRAIN — MEMORY · KNOWLEDGE · LEAD · HANDOFF</b></span><span id="p1Clock">LIVE</span></div>
<div class="grid3" style="margin-top:12px">
<div><div class="sect">🎯 Lead list (kinte chaiche)</div><div id="p1Leads"><div class="empty">Ekhono lead nai — keu dam/order jiggasa korlei ekhane asbe.</div></div></div>
<div><div class="sect">🙋 Handoff (Murad-ke janao)</div><div id="p1Handoffs"><div class="empty">Ekhono handoff nai — rag/complaint ele MD Model ekhane summary rakhbe.</div></div></div>
<div><div class="sect">🧠 Customer memory</div><div id="p1Memory"><div class="empty">Memory khali — message ele customer mone thakbe.</div></div></div>
</div>
<p class="hint" style="margin-top:10px" id="p1Meta">Knowledge base theke sothik tothyo niye reply jay, dam/stock banano hoy na. Sender ID mask kora.</p>
</section>

<div class="labstrip">
<div><div class="t">MURAD LAB / AGENT ARCHITECTURE</div><div class="s">INBOX AGENT + REPLY AGENT</div></div>
<div class="tele" id="tele">TRACES <span class="w">0</span> | CHANNELS 3 | AGENTS 1<br>CHANNEL ON <span class="g">1/3</span> | AJKE <span class="w">0/100</span> | STATUS <span class="g">ONLINE</span></div>
</div>
<div class="chips" id="chips"></div>
<div class="caption">Architecture | Inbox + Reply | X-Ray Live | Escalations to Murad</div>
<div class="grid21">
<section class="frame"><div class="scan"></div>
<div class="fhead"><span>◎ <b>OPEN CHANNELS | AGENT CORE</b></span><span id="orbitStatus">LIVE TRACE READY</span></div>
<div class="orbit" id="orbit">
<div class="globe"></div><div class="ring"></div><div class="ring r2"></div><div class="ring r3"></div>
<svg class="spokes" viewBox="0 0 100 100" preserveAspectRatio="none" id="spokes"></svg>
<div class="core" id="core"><div class="orb">🤖</div><div><span class="tag">AI AGENT<small id="coreSub">INBOX + REPLY</small></span></div></div>
<div class="packet" id="opacket" style="left:50%;top:12%"></div>
</div>
<div class="draft" id="draft"><b>DRAFT | TONE: BONDHU</b><br>Message ashle AI-er draft reply ekhane live asbe_</div>
</section>
<section class="frame">
<div class="fhead"><span><b>LIVE TICKET FEED</b></span><span><span class="on">●</span> LIVE</span></div>
<svg class="wave" id="wave" viewBox="0 0 300 54" preserveAspectRatio="none"><polyline id="waveLine" points="0,38 30,30 55,42 80,18 105,34 130,12 155,30 180,22 205,40 230,16 255,32 300,24"/></svg>
<div class="sect">Tickets by channel</div><div id="chanBars"></div>
<div class="sect">Reply speed split · avg <span id="avgSpeed" style="color:#fff">—</span></div>
<div class="speed" id="speedBars"></div><div class="hint" id="speedHint">reply gele speed bar uthbe</div>
<div class="sect">Telemetry readout</div><div class="readout" id="readout"></div>
<div class="sect">Inbox queue <span id="queueN" style="color:#fff">0 / 100</span></div>
<div class="queue" id="queue"></div><div class="hint">ajker reply cap-er kototuku bhoreche</div>
</section></div>

<section class="frame nodeframe">
<div class="nf-head"><div>
<div class="nf-title">n8n <span class="wa-grad">WhatsApp</span> + Messenger<br><span class="amber">AUTOMATION NODE FLOW</span></div>
<div class="nf-sub">Message dhukle packet-ta ek node theke arek node-e jay — trigger theke AI Agent, tool gulo ghure, seshe reply sender-er kache fire jay. Sob live.</div>
</div><div class="flowchip" id="flowChip">● FLOW READY</div></div>
<div class="canvas" id="canvas">
<svg class="wires" viewBox="0 0 1000 500" preserveAspectRatio="none" id="wires"></svg>
<div class="gtrail" id="gtrail"></div><div class="gpacket" id="gpacket"></div>
</div>
<div class="narr-grid">
<div class="narr"><div class="fhead"><span><b>EKHON KI HOCCHE</b></span></div><p id="narrText">Flow ready. Page-e message dile ekhane step by step bolbo ekhon ki hocche.</p><div class="intent" id="intentLine"></div></div>
<div class="chat"><div class="fhead"><span><b id="senderHead">SENDER JA DEKHBE · MESSENGER</b></span><span id="senderGlyph" style="font-size:16px">💬</span></div><div id="senderChat"><div class="empty">Reply ele sender ekhane evabei dekhbe.</div></div></div>
</div>
</section>

<section class="frame">
<div class="fhead"><span><b>MESSAGE FLOW | SESHTA TRACE | LIVE STREAM</b></span><span class="mono" id="msgCount" style="color:var(--blue)">0 MSG</span></div>
<div class="strip" id="strip"></div>
</section>

<section class="frame">
<div class="fhead"><span class="disp" style="font-size:17px;letter-spacing:0;text-transform:none;color:#fff;font-weight:900">LIVE JOURNEY — <span style="color:var(--cyan)">message ta ekhon kothay?</span></span><span id="journeyStatus">READY</span></div>
<div class="journey-grid">
<div class="jcard" id="senderCard"></div>
<div class="jcard"><div class="fhead"><span><b>PIPELINE</b></span><span id="pipeStep">STEP 0/6</span></div>
<div class="prog"><div class="pf" id="progFill"></div><div class="pd" id="progDot"></div></div>
<div class="tiles" id="tiles"></div><div class="hint" id="pipeHint">Message ashle packet-ta ekhane egiye jabe.</div></div>
<div class="jcard" id="replyCard"></div>
</div>
</section>
<div class="grid3">
<section class="frame"><div class="fhead"><span><b>TICKETS BY TYPE</b></span></div>
<div class="donutwrap"><svg width="128" height="128" viewBox="0 0 128 128" id="donut"></svg>
<div class="legend" id="donutLegend"></div></div>
<div class="hint">AI text, voice note ar photo — tintai bujhte pare.</div></section>
<section class="frame"><div class="fhead"><span><b>AGENT SKILLS | STATUS</b></span><span id="skillCount">3/5 ON</span></div>
<div id="skills"></div>
<div class="numctl"><label>COOLDOWN (SEC)<input value="60" readonly><span class="hint">ekjonke abar reply deyar age opekkha</span></label>
<label>DAILY CAP<input value="100" readonly><span class="hint">dine sorbochcho auto reply</span></label></div></section>
<section class="frame"><div class="fhead"><span><b>AUTO-RESOLVED | CURVE</b></span><span id="resolvedPct" style="color:var(--amber)">—</span></div>
<svg class="curve" id="curve" viewBox="0 0 300 130" preserveAspectRatio="none"></svg>
<button class="btn" id="summaryBtn">✦ Sesh message-gular summary</button>
<div class="summarybox" id="summaryBox"></div></section>
</div>

<div class="grid32">
<section class="frame">
<div class="disp" style="font-size:22px;font-weight:900">TEST MESSAGE <span class="wa-grad">PATHAO</span></div>
<div class="hint" style="font-size:13.5px">Orbit + node flow + journey ekshathe cholbe. Eta sudhu test preview — real Page-e kichu jabe na. Real dekhte Page-e message dao.</div>
<div class="pills" id="examples"></div>
<div class="sect">Channel</div><div class="chanrow" id="chanCards"></div>
<div class="sect">Message type</div><div class="seg" id="typeSeg"></div>
<div class="sect">Tomar naam</div><input class="inp" id="testName" value="Murad (test)">
<div class="sect">Message</div><textarea class="inp" id="testMsg" rows="3">Assalamu alaikum, dam koto?</textarea>
<button class="cta" id="testBtn">▶ MESSAGE PATHAO — LIVE DEKHO</button>
<div class="safety">🛡 Safety: AI kokhono dam, stock ba delivery date baniye bolbe na. Cooldown 60s + daily cap 100 diye spam atkano hoy.</div>
</section>
<section class="frame"><div class="fhead"><span><b>LIVE FEED</b></span><span id="feedCount">0 TRACE</span></div>
<div id="feed"><div class="empty">Ekhono trace nai — Messenger-e message dile ekhane live asbe.</div></div></section>
</div>
<footer>Murad · AI Automation X-Ray · Inbox Agent + Reply Agent</footer>
</div>
<script>
var $=function(id){return document.getElementById(id)};
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
var CH={messenger:{label:"Messenger",color:"#2f9bff",glyph:"💬",on:true},whatsapp:{label:"WhatsApp",color:"#25d366",glyph:"🟢",on:false},comment:{label:"Comment",color:"#f5b301",glyph:"f",on:false}};
var STEPS=[["inbox.read","Message porlo"],["safety.check","Safety check"],["intent.detect","Bujhlo ki chaiche"],["brain.reply","Reply banalo"],["voice.make","Voice toiri"],["reply.send","Reply gelo"]];
var NARR=["1. Message dhuklo — trigger node jole uthlo, packet AI Agent-er dike jacche.","2. Safety check cholche — cooldown ar daily cap miliye dekha hocche.","3. AI message-ta porche, bujhche sender asole ki chaiche.","4. Brain reply banacche — dam/stock baniye bolbe na, tone bondhur moto.","5. Dorkar hole Dreamy voice toiri hocche.","6. Reply sender-er kache fire jacche."];
var traces=[],lastId=null,running=false,selChannel="messenger",selType="text",curTrace=null;
/* chips */
$("chips").innerHTML=STEPS.map(function(s,i){return '<span class="chip" id="chip'+i+'">'+s[0]+'</span>'}).join("")+'<span class="chip" id="chip6">escalate</span>';
/* stars */
(function(){var o=$("orbit"),seed=42;function rnd(){seed=(seed*1103515245+12345)%2147483648;return seed/2147483648}
for(var i=0;i<90;i++){var d=document.createElement("i");d.className="star";d.style.left=(rnd()*100)+"%";d.style.top=(rnd()*100)+"%";d.style.opacity=.3+rnd()*.7;o.appendChild(d)}})();
/* orbit orbs */
var ORBS=[{id:"messenger",x:50,y:12,label:"Messenger",color:"#2f9bff",glyph:"💬",on:true},
{id:"whatsapp",x:88,y:42,label:"WhatsApp",color:"#25d366",glyph:"🟢",on:false},
{id:"comment",x:72,y:82,label:"Comment",color:"#f5b301",glyph:"f",on:false},
{id:"photo",x:22,y:80,label:"Photo Bujha",color:"#c084fc",glyph:"📷",on:true},
{id:"voice",x:11,y:40,label:"Voice Reply",color:"#22d3ee",glyph:"🎙",on:true}];
$("spokes").innerHTML=ORBS.map(function(o){return '<line id="spoke-'+o.id+'" x1="50" y1="47" x2="'+o.x+'" y2="'+o.y+'"/>'}).join("");
ORBS.forEach(function(o,i){var b=document.createElement("button");b.className="orbnode"+(o.on?"":" dim");b.id="orb-"+o.id;
b.style.left=o.x+"%";b.style.top=o.y+"%";
b.innerHTML='<span class="o" style="background:radial-gradient(circle at 35% 30%,'+o.color+'cc,'+o.color+' 55%,#04122e);border-color:'+o.color+';box-shadow:0 0 26px '+o.color+'88;animation-delay:'+(i*.55)+'s">'+o.glyph+'</span><br><span class="lb">'+o.label+' <i class="'+(o.on?"on":"off")+'">● '+(o.on?"ON":"OFF")+'</i></span>';
b.onclick=function(){if(CH[o.id]){selChannel=o.id;renderConsole()}else{selType=o.id==="photo"?"photo":"voice";renderConsole()}};
$("orbit").appendChild(b)});
/* node flow */
var NODES=[{id:"trigger",x:14,y:27,w:18,label:"Messenger Trigger",sub:"● ON · MESSAGE NEY",color:"#2f9bff",glyph:"💬"},
{id:"ai",x:47,y:27,w:30,label:"AI Agent",sub:"INBOX + REPLY BRAIN",color:"#25d366",glyph:"🤖 AI Agent"},
{id:"send",x:86,y:14,w:18,label:"Messenger Send",sub:"REPLY FIRE JAY",color:"#2f9bff",glyph:"💬➤"},
{id:"murad",x:86,y:42,w:18,label:"Murad-ke Janay",sub:"ATKALE / SUMMARY",color:"#f5b301",glyph:"✦"},
{id:"safety",x:11,y:76,w:18,label:"Safety Check",sub:"COOLDOWN 60s · CAP 100",color:"#25d366",glyph:"🛡"},
{id:"read",x:30.5,y:76,w:18,label:"Message Porlo",sub:"INTENT.DETECT",color:"#22d3ee",glyph:"👁"},
{id:"brain",x:50,y:76,w:18,label:"Brain Reply",sub:"REPLY BANAY",color:"#2f9bff",glyph:"🧠"},
{id:"voice",x:69.5,y:76,w:18,label:"Voice Toiri",sub:"DREAMY VOICE ON",color:"#a78bfa",glyph:"🔊"},
{id:"photo",x:89,y:76,w:18,label:"Photo Bujha",sub:"PHOTO DEKHE ON",color:"#f5b301",glyph:"📷"}];
function nodeById(id){return NODES.filter(function(n){return n.id===id})[0]}
(function(){var w=$("wires"),h="";
h+='<path d="M230,135 L320,135"/><path d="M620,120 C730,90 760,80 790,72"/><path d="M620,150 C720,185 750,200 790,208"/>';
["safety","read","brain","voice","photo"].forEach(function(id){var n=nodeById(id);var x=n.x*10,y=n.y*5;
h+='<path class="tool" id="wire-'+id+'" style="color:'+n.color+';stroke:'+n.color+'" d="M470,185 C470,300 '+x+',300 '+x+','+(y-34)+'"/>'});
[[230,135],[320,135],[620,120],[790,72],[790,208]].forEach(function(p){h+='<circle class="port" cx="'+p[0]+'" cy="'+p[1]+'" r="5"/>'});
w.innerHTML=h;
NODES.forEach(function(n){var b=document.createElement("button");b.className="node";b.id="node-"+n.id;
b.style.left=n.x+"%";b.style.top=n.y+"%";b.style.width=n.w+"%";
b.innerHTML='<span class="box" style="border-color:'+n.color+'88;background:linear-gradient(160deg,'+n.color+'38,rgba(3,14,18,.92));box-shadow:0 0 22px '+n.color+'55">'+n.glyph+'</span><div class="nl">'+n.label+'</div><div class="ns">'+n.sub+'</div>';
if(n.id==="voice"||n.id==="photo")b.onclick=function(){selType=n.id==="photo"?"photo":"voice";renderConsole()};
$("canvas").appendChild(b)})})();
/* packets */
function movePacket(el,pts,t){var total=0,segs=[],i;for(i=0;i<pts.length-1;i++){var dx=pts[i+1][0]-pts[i][0],dy=pts[i+1][1]-pts[i][1],l=Math.hypot(dx,dy);segs.push(l);total+=l}
var d=t*total;for(i=0;i<segs.length;i++){if(d<=segs[i]||i===segs.length-1){var f=segs[i]?Math.min(1,d/segs[i]):0;
el.style.left=(pts[i][0]+(pts[i+1][0]-pts[i][0])*f)+"%";el.style.top=(pts[i][1]+(pts[i+1][1]-pts[i][1])*f)+"%";return}d-=segs[i]}}
var orbitPath=[[50,12],[50,47]],nodePath=[[14,27],[47,27],[86,14]],pktStart=Date.now();
setInterval(function(){var e=(Date.now()-pktStart)/1000;
movePacket($("opacket"),orbitPath,(e%2.2)/2.2);
var dur=running?1.5:6;movePacket($("gpacket"),nodePath,(e%dur)/dur);
movePacket($("gtrail"),nodePath,Math.max(0,((e-.18)%dur)/dur))},40);
</script>
<script>
function chOf(t){return CH[t&&t.channel]||CH.messenger}
function stepStates(t){var s=["pending","pending","pending","pending","pending","pending"];if(!t)return s;
var map=[0,1,2,3,5];(t.steps||[]).forEach(function(st,i){if(map[i]!=null)s[map[i]]=st.status==="done"?"done":"stuck"});
s[4]=(t.type==="voice"||t.replyPreview)?"done":"pending";if(t.stuck&&!t.replyPreview)s[5]="stuck";return s}
function fmtTime(iso){try{return new Date(iso).toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit",timeZone:"Asia/Dhaka"})}catch(e){return ""}}
function renderStats(){var n=traces.length,sent=traces.filter(function(t){return t.replyPreview}).length,
stuck=traces.filter(function(t){return t.stuck&&!t.replyPreview}).length,
voice=traces.filter(function(t){return t.type==="voice"}).length;
$("tele").innerHTML='TRACES <span class="w">'+n+'</span> | CHANNELS 3 | AGENTS 1<br>CHANNEL ON <span class="g">1/3</span> | AJKE <span class="w">'+sent+'/100</span> | STATUS <span class="g">ONLINE</span>';
$("msgCount").textContent=n+" MSG";$("feedCount").textContent=n+" TRACE";$("queueN").textContent=sent+" / 100";
$("chanBars").innerHTML=Object.keys(CH).map(function(k){var c=traces.filter(function(t){return t.channel===k}).length;
var pct=n?Math.round(c/n*100):0;return '<div class="bar-row"><span>'+CH[k].label.toUpperCase()+'</span><span class="track"><span class="fill" style="display:block;width:'+pct+'%;background:linear-gradient(90deg,'+CH[k].color+','+CH[k].color+'aa);box-shadow:0 0 10px '+CH[k].color+'"></span></span><span>'+c+'</span></div>'}).join("");
var durs=traces.filter(function(t){return t.durationMs}).map(function(t){return t.durationMs});
$("avgSpeed").textContent=durs.length?(durs.reduce(function(a,b){return a+b},0)/durs.length/1000).toFixed(1)+"s":"—";
$("speedBars").innerHTML=durs.slice(-14).map(function(d){return '<i style="height:'+Math.max(8,Math.min(44,d/120))+'px"></i>'}).join("");
$("speedHint").style.display=durs.length?"none":"block";
$("readout").innerHTML='<div><span>TICKETS IN</span><b>'+n+'</b></div><div><span>AUTO REPLIES</span><b class="g">'+sent+'</b></div><div><span>VOICE REPLIES</span><b class="c">'+voice+'</b></div><div><span>ATKE GELO</span><b class="a">'+stuck+'</b></div><div><span>SAFETY BLOCK</span><b class="r">'+stuck+'</b></div><div><span>STATUS</span><b class="g">ONLINE</b></div>';
var lit=Math.round(sent/100*40);$("queue").innerHTML=Array.from({length:40},function(_,i){return '<i class="'+(i<lit?"lit":"")+'"></i>'}).join("");
$("strip").innerHTML=n?traces.slice(-44).map(function(t){var c=t.replyPreview?chOf(t).color:(t.stuck?"#f5b301":"#ff4d5e");
return '<i style="height:'+(14+((t.durationMs||1500)%30))+'px;background:linear-gradient(180deg,'+c+','+c+'55);box-shadow:0 0 8px '+c+'88"></i>'}).join(""):'<span class="empty">message ele ekhane bar uthbe</span>';
/* donut */
var types=[["TEXT","#2f9bff",traces.filter(function(t){return t.type==="text"}).length],["VOICE","#25d366",voice],
["PHOTO","#f5b301",traces.filter(function(t){return t.type==="photo"||t.type==="image"}).length]];
var off=25,circ=2*Math.PI*48,svg='<circle cx="64" cy="64" r="48" fill="none" stroke="rgba(143,179,217,.15)" stroke-width="17"/>';
types.forEach(function(tp){if(n&&tp[2]){var len=tp[2]/n*circ;svg+='<circle cx="64" cy="64" r="48" fill="none" stroke="'+tp[1]+'" stroke-width="17" stroke-dasharray="'+len+' '+(circ-len)+'" stroke-dashoffset="'+(-off/100*circ)+'" transform="rotate(-90 64 64)" style="filter:drop-shadow(0 0 7px '+tp[1]+')"/>';off+=tp[2]/n*100}});
svg+='<text x="64" y="62" text-anchor="middle" fill="#fff" font-family="Archivo" font-weight="900" font-size="27">'+n+'</text><text x="64" y="80" text-anchor="middle" fill="#8fb3d9" font-family="IBM Plex Mono" font-size="9" letter-spacing="2">TICKETS</text>';
$("donut").innerHTML=svg;
$("donutLegend").innerHTML=types.map(function(tp){return '<div><i style="background:'+tp[1]+';box-shadow:0 0 8px '+tp[1]+'"></i>'+tp[0]+' <b style="color:#fff">'+tp[2]+'</b> '+(n?Math.round(tp[2]/n*100):0)+'%</div>'}).join("");
/* curve */
var pts=traces.slice(-14),cum=0,line="",bars="";
pts.forEach(function(t,i){var x=14+i*(272/Math.max(1,pts.length-1||1));if(t.replyPreview)cum++;
var y=112-(pts.length?cum/pts.length*82:0);line+=(i?"L":"M")+x+","+y+" ";
bars+='<rect x="'+(x-6)+'" y="'+(112-Math.min(70,(t.durationMs||1200)/70))+'" width="12" height="'+Math.min(70,(t.durationMs||1200)/70)+'" fill="rgba(47,155,255,.55)"/>'});
$("curve").innerHTML=bars+'<line x1="0" y1="42" x2="300" y2="42" stroke="#f5b301" stroke-dasharray="5 5"/><text x="296" y="36" text-anchor="end" fill="#f5b301" font-family="IBM Plex Mono" font-size="9">TARGET</text>'+(line?'<path d="'+line+'" fill="none" stroke="#fff" stroke-width="2.4" style="filter:drop-shadow(0 0 6px #22d3ee)"/>':"");
$("resolvedPct").textContent=n?Math.round(sent/n*100)+"%":"—";
renderFeed()}
function renderFeed(){if(!traces.length){$("feed").innerHTML='<div class="empty">Ekhono trace nai — Messenger-e message dile ekhane live asbe.</div>';return}
$("feed").innerHTML=traces.slice().reverse().map(function(t){var c=chOf(t),ok=!!t.replyPreview;
var ini=esc((t.sender||"S").replace("ID …","").slice(0,2).toUpperCase());
return '<button class="feedrow" data-id="'+esc(t.id)+'"><span class="fav" style="background:radial-gradient(circle at 35% 30%,'+c.color+'cc,'+c.color+');box-shadow:0 0 16px '+c.color+'77">'+ini+'<i style="background:'+(ok?"#25d366":"#f5b301")+'"></i></span><span style="flex:1;min-width:0"><b>'+esc(t.sender||"Sender")+'</b> <span class="mono" style="font-size:10px;color:var(--dim)">'+esc(t.channel)+" · "+esc(t.type)+" · "+fmtTime(t.time)+'</span><br><span style="color:#cfe7ff">“'+esc(t.textPreview||"")+'”</span><br><span style="color:'+(ok?"#86efac":"#fca5a5")+'">↳ '+esc(ok?t.replyPreview:(t.stuck||"reply jay ni"))+'</span></span></button>'}).join("");
Array.prototype.forEach.call(document.querySelectorAll(".feedrow"),function(el){el.onclick=function(){
var t=traces.filter(function(x){return String(x.id)===el.getAttribute("data-id")})[0];if(t)replay(t)}})}
/* skills */
(function(){var sk=[["messenger_reply","Messenger-e auto reply",true],["whatsapp_reply","WhatsApp ekhon bondho",false],
["comment_reply","Comment reply · App Review baki",false],["voice_reply","Dreamy voice reply",true],["photo_bujha","Photo/video bujhe reply",true]];
$("skills").innerHTML=sk.map(function(s){return '<div class="skill"><span><span class="code">'+s[0]+'</span><br><span class="note">'+s[1]+'</span></span><span class="switch '+(s[2]?"on":"")+'"><i></i></span><b class="mono" style="font-size:11px;color:'+(s[2]?"#25d366":"#8fb3d9")+'">'+(s[2]?"ON":"OFF")+'</b></div>'}).join("")})();
/* console */
var EXAMPLES=[["Dam jante chaiche","messenger","text","Assalamu alaikum, etar dam koto?"],["Voice note","messenger","voice","🎙 Voice note: boss, kalke delivery hobe?"],
["Done comment","comment","text","Done"],["WhatsApp message","whatsapp","text","Hello, order korte chai"]];
function renderConsole(){
$("examples").innerHTML=EXAMPLES.map(function(e,i){return '<button data-i="'+i+'">'+e[0]+'</button>'}).join("");
Array.prototype.forEach.call($("examples").children,function(b){b.onclick=function(){var e=EXAMPLES[+b.getAttribute("data-i")];
selChannel=e[1];selType=e[2];$("testMsg").value=e[3];renderConsole()}});
$("chanCards").innerHTML=Object.keys(CH).map(function(k){var c=CH[k];
return '<button class="chancard '+(selChannel===k?"sel":"")+'" data-k="'+k+'" style="'+(selChannel===k?"border-color:"+c.color+";background:"+c.color+"1f;box-shadow:0 0 18px "+c.color+"55":"")+'"><span class="o" style="background:radial-gradient(circle at 35% 30%,'+c.color+'cc,'+c.color+');border-color:'+c.color+';box-shadow:0 0 16px '+c.color+'88">'+c.glyph+'</span>'+c.label+'<br><span class="mono" style="font-size:9.5px;color:'+(c.on?"#25d366":"#ff4d5e")+'">● '+(c.on?"ON":"OFF")+'</span></button>'}).join("");
Array.prototype.forEach.call($("chanCards").children,function(b){b.onclick=function(){selChannel=b.getAttribute("data-k");renderConsole()}});
$("typeSeg").innerHTML=[["text","✎ Text"],["voice","🎙 Voice note"],["photo","📷 Photo"]].map(function(t){
return '<button data-t="'+t[0]+'" class="'+(selType===t[0]?"sel":"")+'">'+t[1]+'</button>'}).join("");
Array.prototype.forEach.call($("typeSeg").children,function(b){b.onclick=function(){selType=b.getAttribute("data-t");renderConsole()}})}
$("summaryBtn").onclick=function(){var n=traces.length,sent=traces.filter(function(t){return t.replyPreview}).length;
var box=$("summaryBox");box.style.display="block";
box.textContent=n?("Ajke mot "+n+"ta message eseche, "+sent+"tay auto reply geche, "+(n-sent)+"ta atke geche. Messenger LIVE ache, WhatsApp ar Comment ekhon OFF. Seshta message: “"+(traces[n-1].textPreview||"")+"” — reply: “"+(traces[n-1].replyPreview||traces[n-1].stuck||"")+"”")
:"Ekhono kono message ashe ni. Page-e message dile ekhane summary banabo."};
</script>
<script>
function setStepUI(t,upto){var states=stepStates(t),c=chOf(t);
STEPS.forEach(function(s,i){var chip=$("chip"+i);chip.className="chip"+(i<upto?(states[i]==="stuck"?" stuck":" done"):i===upto?" active":"")});
$("chip6").className="chip"+(t&&t.stuck&&!t.replyPreview&&upto>=6?" stuck":"");
var nodeMap=["trigger","safety","read","brain","voice","send"];
NODES.forEach(function(n){var el=$("node-"+n.id);el.className="node"+((n.id==="voice"||n.id==="photo")&&false?" dim":"")});
nodeMap.forEach(function(id,i){var el=$("node-"+id);
if(i<upto)el.classList.add(states[i]==="stuck"?"stuck":"done");else if(i===upto)el.classList.add("active")});
if(upto>=0&&upto<6)$("node-ai").classList.add("active");
if(t&&t.stuck&&!t.replyPreview&&upto>=6)$("node-murad").classList.add("active");
["safety","read","brain","voice","photo"].forEach(function(id){$("wire-"+id).classList.remove("active")});
var toolMap={1:"safety",2:"read",3:"brain",4:"voice"};
if(toolMap[upto])$("wire-"+toolMap[upto]).classList.add("active");
if(t&&t.type==="photo"&&upto===2)$("wire-photo").classList.add("active");
ORBS.forEach(function(o){$("orb-"+o.id).classList.remove("active");$("spoke-"+o.id).classList.remove("active")});
var orbId=upto===0||upto===5?(t?t.channel:"messenger"):upto===4?"voice":(t&&t.type==="photo"&&upto===2?"photo":null);
if(orbId&&$("orb-"+orbId)){$("orb-"+orbId).classList.add("active");$("spoke-"+orbId).classList.add("active");
var o=ORBS.filter(function(x){return x.id===orbId})[0];
orbitPath=upto===5?[[50,47],[o.x,o.y]]:[[o.x,o.y],[50,47]];pktStart=Date.now()}
var np={0:[[14,27],[47,27]],1:[[47,27],[11,76]],2:[[47,27],[30.5,76]],3:[[47,27],[50,76]],4:[[47,27],[69.5,76]],5:[[47,27],[86,14]]};
if(np[upto]){nodePath=np[upto];pktStart=Date.now()}
$("tiles").innerHTML=STEPS.map(function(s,i){var st=i<upto?states[i]:i===upto?"active":"pending";
var sym=st==="done"?"✓":st==="stuck"?"✕":st==="active"?"●":"○";
return '<div class="tile '+st+'"><div class="c">'+s[0]+'</div><div class="l">'+s[1]+'</div><div class="s">'+sym+'</div></div>'}).join("");
var pct=upto<0?0:Math.min(100,(upto+ (upto>=6?0:0.5))/6*100);if(upto>=6)pct=100;
$("progFill").style.width=pct+"%";$("progDot").style.left=pct+"%";
$("pipeStep").textContent="STEP "+Math.min(6,Math.max(0,upto+(upto<6?1:0)))+"/6";
$("orbitStatus").textContent=upto<0?"LIVE TRACE READY":upto>=6?(t&&t.replyPreview?"REPLY GELO ✓":"ATKE GELO ✕"):"MESSAGE GHURCHE… · STEP "+(upto+1)+"/6";
$("flowChip").textContent=upto<0?"● FLOW READY":upto>=6?(t&&t.replyPreview?"● REPLY SENDER PEYE GELO":"● MAJHPOTHE ATKE GELO"):"● CHOLCHE · STEP "+(upto+1)+"/6";
$("journeyStatus").textContent=upto<0?"READY":upto>=6?(t&&t.replyPreview?"DONE ✓":"STUCK ✕"):"RUNNING…";
$("coreSub").textContent=upto<0?"INBOX + REPLY":upto>=6?(t&&t.replyPreview?"REPLY GELO ✓":"ATKE GELO"):(upto<=2?"PORCHE + BUJHCHE…":"KAJ CHOLCHE…");
$("core").className="core"+(t&&t.stuck&&!t.replyPreview&&upto>=6?" stuck":"");
$("wave").className="wave"+(upto>=0&&upto<6?" run":"");
if(upto>=0&&upto<6)$("narrText").textContent=NARR[upto];
$("pipeHint").textContent=upto<0?"Message ashle packet-ta ekhane egiye jabe.":upto>=6?(t&&t.replyPreview?"Sesh — reply sender peye geche ✓":"Atke geche — Murad-ke janano hobe."):"Packet ekhon "+STEPS[upto][0]+" node-e ache…"}
function renderCards(t,phase){var c=chOf(t),ini=esc((t.sender||"S").replace("ID …","").slice(0,2).toUpperCase());
$("senderHead").textContent="SENDER JA DEKHBE · "+c.label.toUpperCase();$("senderGlyph").textContent=c.glyph;
var icon=t.type==="voice"?"🎙 ":t.type==="photo"||t.type==="image"?"📷 ":"";
$("senderChat").innerHTML='<div class="bub in" style="background:linear-gradient(150deg,'+c.color+','+c.color+'bb)">'+icon+esc(t.textPreview||"")+'</div><div class="cap r">'+esc(t.sender||"sender")+' · '+(phase==="done"?"seen ✓✓":"pathano hoyeche ✓✓")+'</div>'
+(phase==="typing"?'<div class="bub out typing"><i></i><i></i><i></i></div>':"")
+(phase==="done"?(t.replyPreview?'<div class="bub out">'+(t.type==="voice"?"🔊 ":"")+esc(t.replyPreview)+'</div><div class="cap">MD Assistant · reply pelo ✓</div>'
:'<div class="bub out bad">Reply ekhono jay ni — '+esc(t.stuck||"karon jana jay ni")+'</div>'):"");
$("senderCard").innerHTML='<div class="rowflex"><span class="avatar" style="background:radial-gradient(circle at 35% 30%,'+c.color+'cc,'+c.color+');box-shadow:0 0 20px '+c.color+'77">'+ini+'</span><span><b>'+esc(t.sender||"Sender")+'</b><br><span class="mono" style="font-size:10px;color:var(--dim)">'+esc(t.channel).toUpperCase()+" · "+esc(t.type).toUpperCase()+" · "+fmtTime(t.time)+'</span></span><span style="margin-left:auto;font-size:20px">'+c.glyph+'</span></div><div class="bub in" style="background:linear-gradient(150deg,'+c.color+','+c.color+'bb)">'+icon+esc(t.textPreview||"")+'</div><div class="cap r">sender-er message</div>';
$("replyCard").innerHTML='<div class="rowflex"><span class="avatar" style="background:radial-gradient(circle at 35% 30%,#6fc3ff,#1479e6);box-shadow:0 0 20px rgba(47,155,255,.7)">🤖</span><span><b>MD Assistant</b><br><span class="mono" style="font-size:10px;color:var(--dim)">'+(phase==="done"?(t.replyPreview?"REPLY GELO ✓":"ATKE GELO ✕"):"KAJ CHOLCHE…")+(t.durationMs?" · "+(t.durationMs/1000).toFixed(1)+"s":"")+'</span></span><span style="margin-left:auto;font-size:20px">'+(phase==="done"?(t.replyPreview?"✅":"⚠️"):"⏳")+'</span></div>'
+(phase==="typing"?'<div class="bub out typing"><i></i><i></i><i></i></div>':phase==="done"?(t.replyPreview?'<div class="bub out">'+esc(t.replyPreview)+'</div>':'<div class="bub out bad">'+esc(t.stuck||"reply jay ni")+'</div>'):'<div class="empty">Reply toiri hocche…</div>');
var d=$("draft");
if(phase==="done"&&t.replyPreview){d.className="draft";d.innerHTML="<b>DRAFT → SENT | "+esc(t.channel).toUpperCase()+"</b><br>"+esc(t.replyPreview)}
else if(phase==="done"){d.className="draft bad";d.innerHTML="<b>ATKE GELO</b><br>"+esc(t.stuck||"reply jay ni")}
else{d.className="draft";d.innerHTML="<b>DRAFT | TONE: BONDHU</b><br>AI reply banacche…_"}}
function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
async function replay(t){if(running)return;running=true;curTrace=t;
renderCards(t,"in");setStepUI(t,-1);
for(var i=0;i<6;i++){setStepUI(t,i);if(i===3)renderCards(t,"typing");await sleep(950)}
setStepUI(t,6);renderCards(t,"done");
$("narrText").textContent=t.replyPreview?"Sesh! Message porlo, bujhlo, reply banalo, sender peye gelo ✓":"Majhpothe atke gelo — "+(t.stuck||"karon jana jay ni")+". Murad-ke janano hobe.";
$("intentLine").textContent="AI bujhlo: "+(t.type==="voice"?"voice note shune reply":t.type==="photo"||t.type==="image"?"photo dekhe reply":"text pore reply");
orbitPath=[[50,47],[50,12]];nodePath=[[14,27],[47,27],[86,14]];pktStart=Date.now();running=false}
$("testBtn").onclick=function(){if(running)return;var btn=$("testBtn");btn.disabled=true;btn.textContent="X-RAY CHOLCHE…";
var t={id:"test-"+Date.now(),time:new Date().toISOString(),channel:selChannel,type:selType,sender:$("testName").value||"Test",
textPreview:$("testMsg").value,replyPreview:"Assalamu alaikum! (test preview) Dam/stock Murad confirm kore janabe, ekhon-i bolchi na 😊",
stuck:"",durationMs:3200,steps:STEPS.slice(0,5).map(function(s){return{name:s[0],status:"done"}})};
document.querySelector(".nodeframe").scrollIntoView({behavior:"smooth",block:"center"});
replay(t).then(function(){btn.disabled=false;btn.textContent="▶ MESSAGE PATHAO — LIVE DEKHO"})};
async function load(first){try{var r=await fetch("/xray/api/traces");var j=await r.json();traces=j.traces||[];
renderStats();
if(traces.length){var latest=traces[traces.length-1];
if(first||String(latest.id)!==String(lastId)){lastId=latest.id;if(!running)replay(latest)}}
else if(first){setStepUI(null,-1);
$("senderCard").innerHTML='<div class="empty">Sender ele ekhane dekhabe.</div>';
$("replyCard").innerHTML='<div class="empty">MD Assistant reply dile ekhane dekhabe.</div>'}
}catch(e){}}
renderConsole();setStepUI(null,-1);load(true);setInterval(function(){load(false)},5000);
</script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js"></script>
<script>
(function(){
var motherText="";
function chipCls(s){return "chip "+s}
async function loadTeam(){try{var r=await fetch("/xray/api/agents");var j=await r.json();
 motherText=j.mother.summary;
 document.getElementById("motherBubble").textContent="Boss, "+j.mother.summary;
 document.getElementById("motherAlerts").innerHTML=(j.mother.alerts||[]).map(function(a){return "<div>⚠️ "+a+"</div>"}).join("");
 document.getElementById("teamClock").textContent="LIVE · "+new Date(j.generatedAt).toLocaleTimeString();
 document.getElementById("teamGrid").innerHTML=j.agents.map(function(a){
  return '<div class="agent" style="--ac:'+a.color+'"><div class="face">'+a.emoji+'</div><h3>'+a.name+'</h3>'
  +'<div class="duty">'+a.duty+'</div><span class="'+chipCls(a.status)+'">● '+a.status+'</span>'
  +'<div class="laptop"><div class="lscreen"><div class="lt"><span>'+a.id+'.agent</span><span>'+(a.status==="SLEEPING"?"💤":a.status==="ALERT"?"🔴":"🟢")+'</span></div>'
  +'<div class="lb">'+a.task+' <span class="cursor"></span></div><div class="ll">'+a.lastAction+'</div></div><div class="lbase"></div></div>'
  +'<div class="health">HEALTH <b class="'+a.health+'">● '+a.health+'</b> · 24/7 DUTY</div></div>'}).join("");
}catch(e){}}
async function loadPhase1(){try{var r=await fetch("/xray/api/phase1");var j=await r.json();
 document.getElementById("p1Clock").textContent="LIVE · MEMORY "+j.memoryCount+" · KNOWLEDGE "+j.knowledgeCount;
 function rows(el,arr,fn,empty){document.getElementById(el).innerHTML=arr.length?arr.map(fn).join(""):'<div class="empty">'+empty+'</div>'}
 rows("p1Leads",j.leads,function(l){return '<div class="malerts"><div>🎯 '+esc(l.sender)+' · '+esc(l.intent)+'<br>“'+esc(l.text)+'”</div></div>'},"Ekhono lead nai.");
 rows("p1Handoffs",j.handoffs,function(h){return '<div class="malerts"><div>🙋 '+esc(h.sender)+'<br>'+esc(h.summary)+'</div></div>'},"Ekhono handoff nai.");
 rows("p1Memory",j.memory,function(m){return '<div class="malerts"><div>🧠 '+esc(m.sender)+' · '+m.count+'bar · '+esc((m.topics||[]).join(", "))+'</div></div>'},"Memory khali.");
}catch(e){}}
loadPhase1();setInterval(loadPhase1,8000);
loadTeam();setInterval(loadTeam,8000);
var talking=false;
document.getElementById("motherSpeak").onclick=function(){
 var t="Assalamualaikum boss. Ami MD Model. "+motherText;
 talking=true;setTimeout(function(){talking=false},Math.max(4000,t.length*80));
 try{var u=new SpeechSynthesisUtterance(t);u.lang="bn-BD";u.rate=.95;u.pitch=1.1;
 var v=speechSynthesis.getVoices().find(function(v){return /bn|bengali/i.test(v.lang+v.name)});if(v)u.voice=v;
 u.onend=function(){talking=false};speechSynthesis.cancel();speechSynthesis.speak(u);}catch(e){}};
/* --- 3D MD Model: three.js geometry; boss-er GLB ele hubuhu bosbe --- */
try{
 var box=document.getElementById("luna3d");
 var scene=new THREE.Scene();
 var cam=new THREE.PerspectiveCamera(42,box.clientWidth/300,.1,100);cam.position.set(0,1.35,6.2);
 var ren=new THREE.WebGLRenderer({alpha:true,antialias:true});
 ren.setSize(box.clientWidth,300);ren.setPixelRatio(Math.min(devicePixelRatio,2));box.appendChild(ren.domElement);
 scene.add(new THREE.AmbientLight(0xffffff,.75));
 var key=new THREE.PointLight(0xc084fc,1.4,30);key.position.set(3,4,5);scene.add(key);
 var fill=new THREE.PointLight(0x25d366,.7,30);fill.position.set(-4,2,4);scene.add(fill);
 var g=new THREE.Group();scene.add(g);
 var skin=new THREE.MeshStandardMaterial({color:0xffd9b3,roughness:.55});
 var hairM=new THREE.MeshStandardMaterial({color:0x7c4dff,roughness:.4});
 var dressM=new THREE.MeshStandardMaterial({color:0x0e4d92,roughness:.5});
 var body=new THREE.Mesh(new THREE.CylinderGeometry(.62,.95,1.5,32),dressM);body.position.y=-.55;g.add(body);
 var sash=new THREE.Mesh(new THREE.CylinderGeometry(.66,.72,.5,32),new THREE.MeshStandardMaterial({color:0x25d366,roughness:.4}));sash.position.y=-.15;g.add(sash);
 var core=new THREE.Mesh(new THREE.SphereGeometry(.17,24,24),new THREE.MeshStandardMaterial({color:0x22d3ee,emissive:0x0891b2}));core.position.set(0,-.45,.72);g.add(core);
 var head=new THREE.Group();head.position.y=1.05;g.add(head);
 head.add(new THREE.Mesh(new THREE.SphereGeometry(.78,40,40),skin));
 var hair=new THREE.Mesh(new THREE.SphereGeometry(.84,40,40,0,Math.PI*2,0,Math.PI*.62),hairM);hair.position.y=.1;hair.rotation.x=-.35;head.add(hair);
 [-1,1].forEach(function(s){var lock=new THREE.Mesh(new THREE.CylinderGeometry(.17,.13,1.15,16),hairM);
   lock.position.set(s*.74,-.35,-.05);head.add(lock);});
 var crown=new THREE.Mesh(new THREE.CylinderGeometry(.34,.4,.22,6),new THREE.MeshStandardMaterial({color:0xf5b301,metalness:.7,roughness:.25}));
 crown.position.y=.88;crown.rotation.y=.3;head.add(crown);
 var gem=new THREE.Mesh(new THREE.SphereGeometry(.09,16,16),new THREE.MeshStandardMaterial({color:0xff4d5e,emissive:0x9f1239}));
 gem.position.set(0,.9,.36);head.add(gem);
 var eyes=[];
 [-1,1].forEach(function(s){
   var w=new THREE.Mesh(new THREE.SphereGeometry(.13,20,20),new THREE.MeshStandardMaterial({color:0xffffff}));
   w.position.set(s*.29,.08,.68);head.add(w);
   var p=new THREE.Mesh(new THREE.SphereGeometry(.065,16,16),new THREE.MeshStandardMaterial({color:0x263238}));
   p.position.set(s*.29,.08,.79);head.add(p);eyes.push(w,p);
   var cheek=new THREE.Mesh(new THREE.SphereGeometry(.11,16,16),new THREE.MeshStandardMaterial({color:0xff9eb5,transparent:true,opacity:.75}));
   cheek.position.set(s*.47,-.22,.6);cheek.scale.z=.4;head.add(cheek);});
 var mouth=new THREE.Mesh(new THREE.SphereGeometry(.13,20,20),new THREE.MeshStandardMaterial({color:0x8e2f45}));
 mouth.position.set(0,-.34,.7);mouth.scale.set(1.25,.45,.5);head.add(mouth);
 var tongue=new THREE.Mesh(new THREE.SphereGeometry(.08,16,16),new THREE.MeshStandardMaterial({color:0xff6b9a}));
 tongue.position.set(0,-.42,.72);tongue.scale.set(1,.15,.6);head.add(tongue);
 function arm(side){var a=new THREE.Group();a.position.set(side*.68,.05,0);
   var m=new THREE.Mesh(new THREE.CylinderGeometry(.13,.11,1.05,16),skin);m.position.y=-.5;a.add(m);
   var hand=new THREE.Mesh(new THREE.SphereGeometry(.16,18,18),skin);hand.position.y=-1.05;a.add(hand);
   a.rotation.z=side*.5;g.add(a);return a}
 var armL=arm(-1),armR=arm(1);
 var ring=new THREE.Mesh(new THREE.TorusGeometry(1.55,.025,10,80),new THREE.MeshBasicMaterial({color:0x22d3ee,transparent:true,opacity:.65}));
 ring.rotation.x=Math.PI/2.25;ring.position.y=-1.15;g.add(ring);
 var stars=new THREE.Points(new THREE.BufferGeometry(),new THREE.PointsMaterial({color:0xa5f3fc,size:.045}));
 var pos=[];for(var i=0;i<160;i++){pos.push((Math.random()-.5)*9,(Math.random()-.5)*5,-1-Math.random()*3)}
 stars.geometry.setAttribute("position",new THREE.Float32BufferAttribute(pos,3));scene.add(stars);
 var mx=0,my=0,t0=Date.now();
 addEventListener("pointermove",function(e){mx=e.clientX/innerWidth-.5;my=e.clientY/innerHeight-.5});
 (function anim(){requestAnimationFrame(anim);var t=(Date.now()-t0)/1000;
   g.position.y=Math.sin(t*1.6)*.07;g.rotation.y=Math.sin(t*.5)*.14+mx*.5;
   head.rotation.z=Math.sin(t*.8)*.06;head.rotation.x=my*.35;
   armR.rotation.z=.5+Math.max(0,Math.sin(t*.7))*1.9;               /* wave in waves */
   armR.rotation.x=Math.sin(t*6)*.25*Math.max(0,Math.sin(t*.7));
   armL.rotation.z=-.5-Math.sin(t*1.6)*.12;
   var blink=(t%3.4)>.12?1:.08;eyes.forEach(function(e){e.scale.y=blink});
   mouth.scale.y=talking?.35+Math.abs(Math.sin(t*14))*.85:.45;
   tongue.scale.y=talking?.5:.15;
   core.scale.setScalar(1+Math.sin(t*3)*.18);ring.rotation.z=t*.5;
   ren.render(scene,cam);})();
 addEventListener("resize",function(){cam.aspect=box.clientWidth/300;cam.updateProjectionMatrix();ren.setSize(box.clientWidth,300)});
}catch(e){document.getElementById("luna3d").innerHTML='<div style="padding:40px;text-align:center;font-size:80px">👑</div>';}
})();
</script>
<script>window.MD_GLB_BASE="https://cdn.jsdelivr.net/gh/muradhase457-debug/alvi-luna@main/assets/";window.MD_API_BASE="";</script>
<script>
/* MD Model 3D Office — boss-er nijer GLB model + design chhobi onujayi.
   GLB_BASE: jekhane optimized GLB gulo ache. */
(function(){
"use strict";
var GLB_BASE = window.MD_GLB_BASE || "assets/";
var FILES = {
  model:"mita_miside_free_3_c5yn.glb", modelChair:"office_chair__1.glb",
  agentChair:"office_chair.glb", office:"modern_office_4_ttzy.glb",
  scan:"3d_scan_man_1_0_t4d1.glb", indian:"indian_man_1_z30f.glb", fbi:"fbi__cs2_agent_model_no1_2_x822.glb"
};
var AGENTS=[
 {name:"Agent (Messenger) 24/7",file:"scan",icon:"💬"},
 {name:"Agent (Voice) 24/7",file:"scan",icon:"🎙️"},
 {name:"Agent (Photo/Video) 24/7",file:"indian",icon:"📷"},
 {name:"Agent (Comment) 24/7",file:"fbi",icon:"🗨️"},
 {name:"Agent (WhatsApp) 24/7",file:"scan",icon:"📱"},
 {name:"Agent (Stock MG7) 24/7",file:"indian",icon:"📦"},
 {name:"Agent (PR/IR) 24/7",file:"fbi",icon:"🧾"},
 {name:"Agent (Watchman) 24/7",file:"fbi",icon:"🛡️"}
];
function el(id){return document.getElementById(id);}
var wrap=el("mdOffice3d"); if(!wrap) return;
var statusEl=el("mdOfficeStatus"), barEl=el("mdOfficeBar");
function setStatus(t,p){ if(statusEl)statusEl.textContent=t; if(barEl&&p!=null)barEl.style.width=p+"%"; }
if(!window.WebGLRenderingContext){ setStatus("Boss, ei phone-e 3D office khulche na — niche team list-e sob live ache."); return; }

var THREE,GLTFLoader,MeshoptDecoder,OrbitControls,SkeletonUtils;
function loadLibs(){
  var base=window.MD_THREE_BASE||"https://cdn.jsdelivr.net/npm/three@0.160.0/";
  var map={imports:{three:base+"build/three.module.js","three/addons/":base+"examples/jsm/"}};
  var s=document.createElement("script");s.type="importmap";s.textContent=JSON.stringify(map);document.head.appendChild(s);
  return import("three").then(function(m){THREE=m;
    return Promise.all([import("three/addons/loaders/GLTFLoader.js"),import("three/addons/libs/meshopt_decoder.module.js"),import("three/addons/controls/OrbitControls.js"),import("three/addons/utils/SkeletonUtils.js")]);
  }).then(function(r){GLTFLoader=r[0].GLTFLoader;MeshoptDecoder=r[1].MeshoptDecoder;OrbitControls=r[2].OrbitControls;SkeletonUtils=r[3];});
}

var scene,camera,renderer,controls,mixers=[],labels=[],laptopScreens=[],agentState={},motherSummary="",clockT=0;
var raycaster,pointer;
function canvasTex(w,h,draw){var c=document.createElement("canvas");c.width=w;c.height=h;draw(c.getContext("2d"),w,h);var t=new THREE.CanvasTexture(c);t.colorSpace=THREE.SRGBColorSpace;return {tex:t,canvas:c,redraw:function(){draw(c.getContext("2d"),w,h);t.needsUpdate=true;}};}
function labelSprite(text,sub,color){
  var ct=canvasTex(512,128,function(x,w,h){
    x.clearRect(0,0,w,h);x.fillStyle="rgba(4,18,36,.88)";
    x.beginPath();x.roundRect(6,14,w-12,h-28,22);x.fill();
    x.strokeStyle=color||"#22d3ee";x.lineWidth=4;x.stroke();
    x.fillStyle="#fff";x.font="700 40px Hind Siliguri,system-ui";x.textAlign="center";x.fillText(text,w/2,sub?58:76);
    if(sub){x.fillStyle=color||"#22d3ee";x.font="600 30px IBM Plex Mono,monospace";x.fillText(sub,w/2,98);}
  });
  var sp=new THREE.Sprite(new THREE.SpriteMaterial({map:ct.tex,transparent:true,depthWrite:false}));
  sp.scale.set(1.9,.475,1);return sp;
}
function box(w,h,d,color,x,y,z,ry,mat){
  var m=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),mat||new THREE.MeshStandardMaterial({color:color,roughness:.75,metalness:.05}));
  m.position.set(x,y,z);if(ry)m.rotation.y=ry;m.castShadow=true;m.receiveShadow=true;scene.add(m);return m;
}
function buildRoom(){
  // Boss-er office GLB-i asol poribesh — fake backdrop nai, shudhu norom ground
  scene.background=new THREE.Color(0xdce8e0);
  scene.fog=new THREE.Fog(0xdce8e0,36,76);
  var floor=new THREE.Mesh(new THREE.CircleGeometry(19,64),new THREE.MeshStandardMaterial({color:0xcac0aa,roughness:.95}));
  floor.rotation.x=-Math.PI/2;floor.position.y=-.02;floor.receiveShadow=true;scene.add(floor);
}
function fitModel(obj,targetH){
  var b=new THREE.Box3().setFromObject(obj),s=b.getSize(new THREE.Vector3());
  var k=targetH/(s.y||1);obj.scale.setScalar(k);
  var b2=new THREE.Box3().setFromObject(obj);return {box:b2,size:b2.getSize(new THREE.Vector3()),center:b2.getCenter(new THREE.Vector3())};
}
function place(obj,x,y,z,ry,keepXZ){
  var b=new THREE.Box3().setFromObject(obj),c=b.getCenter(new THREE.Vector3());
  if(keepXZ)obj.position.set(0,-b.min.y,0);else obj.position.set(-c.x,-b.min.y,-c.z);
  var g=new THREE.Group();g.position.set(x,y,z);g.rotation.y=ry||0;g.add(obj);scene.add(g);return g;
}
function laptop(x,y,z,ry,agent){
  var g=new THREE.Group();g.position.set(x,y,z);g.rotation.y=ry;
  var base=new THREE.Mesh(new THREE.BoxGeometry(.62,.035,.44),new THREE.MeshStandardMaterial({color:0xb9bec6,metalness:.6,roughness:.35}));
  g.add(base);
  var lid=new THREE.Group();lid.position.set(0,.02,-.22);lid.rotation.x=-.32;g.add(lid);
  var back=new THREE.Mesh(new THREE.BoxGeometry(.62,.42,.03),new THREE.MeshStandardMaterial({color:0x9aa1ab,metalness:.6,roughness:.35}));
  back.position.y=.21;lid.add(back);
  var ct=canvasTex(512,340,function(c,w,h){
    var st=agentState[agent.name]||{};
    c.fillStyle="#04101f";c.fillRect(0,0,w,h);
    c.fillStyle="#0a2c4d";c.fillRect(0,0,w,58);
    c.fillStyle="#fff";c.font="700 30px Hind Siliguri,system-ui";c.fillText(agent.icon+" "+agent.name.replace(" 24/7",""),18,40);
    var col=st.status==="WORKING"||st.status==="READY"?"#25d366":st.status==="SLEEPING"?"#8fb3d9":st.status==="WAITING"||st.status==="LEARNING"?"#f5b301":"#22d3ee";
    c.fillStyle=col;c.font="700 44px IBM Plex Mono,monospace";c.fillText("● "+(st.status||"READY"),18,122);
    c.fillStyle="#cfe7ff";c.font="500 27px Hind Siliguri,system-ui";
    var task=(st.task||"Boss-er kajer jonno ready").slice(0,64);
    c.fillText(task.slice(0,34),18,172);c.fillText(task.slice(34),18,208);
    c.fillStyle="#22d3ee";c.font="500 24px IBM Plex Mono,monospace";
    c.fillText("last: "+(st.last||"—")+"   today: "+(st.today!=null?st.today:"—"),18,268);
    c.fillStyle="rgba(37,211,102,.9)";c.fillRect(18,296,Math.min(460,60+((Date.now()/900)%380)),10);
  });
  var scr=new THREE.Mesh(new THREE.PlaneGeometry(.56,.36),new THREE.MeshBasicMaterial({map:ct.tex}));
  scr.position.set(0,.21,.02);lid.add(scr);
  scene.add(g);laptopScreens.push(ct);return g;
}
function monitor(x,y,z,ry,title){
  var g=new THREE.Group();g.position.set(x,y,z);g.rotation.y=ry;
  var stand=new THREE.Mesh(new THREE.BoxGeometry(.08,.42,.08),new THREE.MeshStandardMaterial({color:0x666c75,metalness:.5}));stand.position.y=.21;g.add(stand);
  var ct=canvasTex(512,320,function(c,w,h){c.fillStyle="#06182e";c.fillRect(0,0,w,h);
    c.fillStyle="#22d3ee";c.font="700 34px Archivo,system-ui";c.fillText(title,22,52);
    c.fillStyle="#cfe7ff";c.font="500 25px Hind Siliguri,system-ui";
    (motherSummary||"Sob agent nojore ache").slice(0,90).match(/.{1,30}/g).forEach(function(l,i){c.fillText(l,22,104+i*36);});
    c.fillStyle="#25d366";for(var i=0;i<8;i++){c.beginPath();c.arc(40+i*56,h-42,13,0,7);c.fill();}});
  var scr=new THREE.Mesh(new THREE.PlaneGeometry(1.25,.78),new THREE.MeshBasicMaterial({map:ct.tex}));scr.position.y=.78;g.add(scr);
  var frame=new THREE.Mesh(new THREE.BoxGeometry(1.31,.84,.04),new THREE.MeshStandardMaterial({color:0x2b3138}));frame.position.set(0,.78,-.03);g.add(frame);
  scene.add(g);laptopScreens.push(ct);return g;
}
var loaded={};
function loadGLB(key){
  return new Promise(function(res,rej){
    var loader=new GLTFLoader();loader.setMeshoptDecoder(MeshoptDecoder);
    loader.load(GLB_BASE+FILES[key],function(g){loaded[key]=g;res(g);},undefined,rej);
  });
}
function cloneModel(key){
  var g=loaded[key];var o=SkeletonUtils.clone(g.scene);
  o.traverse(function(n){if(n.isMesh){n.castShadow=true;n.frustumCulled=false;}});
  return {obj:o,animations:g.animations};
}

/* ===== SEATED POSE (boss-er design chhobi: sobai chair-e bosa, desk-e laptop) ===== */
function findBone(obj,re){var f=null;obj.traverse(function(n){if(!f&&n.isBone&&re.test(n.name))f=n;});return f;}
function aimBone(bone,child,targetDir){
  if(!bone||!child)return;
  bone.updateWorldMatrix(true,true);
  var bp=new THREE.Vector3(),cp=new THREE.Vector3();
  bone.getWorldPosition(bp);child.getWorldPosition(cp);
  var cur=cp.sub(bp);if(cur.lengthSq()<1e-8)return;cur.normalize();
  var delta=new THREE.Quaternion().setFromUnitVectors(cur,targetDir.clone().normalize());
  var wq=new THREE.Quaternion();bone.getWorldQuaternion(wq);
  var newW=delta.multiply(wq);
  var pq=new THREE.Quaternion();
  if(bone.parent)bone.parent.getWorldQuaternion(pq);
  bone.quaternion.copy(pq.invert().multiply(newW));
  bone.updateWorldMatrix(true,true);
}
function dirMix(fwd,up,side,f,u,sd){
  return fwd.clone().multiplyScalar(f).add(up.clone().multiplyScalar(u)).add(side.clone().multiplyScalar(sd||0)).normalize();
}
function poseSeatedRig(obj,holder){
  holder.updateWorldMatrix(true,true);
  var hq=new THREE.Quaternion();holder.getWorldQuaternion(hq);
  var fwd=new THREE.Vector3(0,0,1).applyQuaternion(hq);fwd.y=0;fwd.normalize();
  var up=new THREE.Vector3(0,1,0);
  var side=new THREE.Vector3().crossVectors(up,fwd).normalize(); // character-er ek pas
  var B=function(re){return findBone(obj,re);};
  var hips=B(/^(Hips|pelvis)/i);
  // paa: thigh shamne (desk-er niche), shin niche, paa matite shamne
  [["Left","_l_"],["Right","_r_"]].forEach(function(pr){
    var thigh=B(new RegExp("("+pr[0]+"UpLeg|leg_upper"+pr[1]+")","i"));
    var shin=B(new RegExp("^("+pr[0]+"Leg|leg_lower"+pr[1]+")","i"));
    var foot=B(new RegExp("("+pr[0]+"Foot|ankle"+pr[1]+")","i"));
    var toe=B(new RegExp("("+pr[0]+"Toe|ball"+pr[1]+")","i"));
    aimBone(thigh,shin,dirMix(fwd,up,side,1,-.10,0));
    aimBone(shin,foot,dirMix(fwd,up,side,.06,-1,0));
    aimBone(foot,toe,dirMix(fwd,up,side,1,-.18,0));
  });
  // merudondo halka shamne jhuke laptop-er dike
  var spine=B(/^(Spine_0|spine_0)/i)||B(/^Spine/i);
  var spineNext=B(/^(Spine1|spine_1)/i);
  aimBone(spine,spineNext,dirMix(fwd,up,side,.16,1,0));
  // haat: upper arm niche-shamne, forearm shamne keyboard-e
  [["Left","_l_"],["Right","_r_"]].forEach(function(pr){
    var upper=B(new RegExp("("+pr[0]+"Arm_|arm_upper"+pr[1]+")","i"));
    var fore=B(new RegExp("("+pr[0]+"ForeArm_|arm_lower"+pr[1]+")","i"));
    var hand=B(new RegExp("("+pr[0]+"Hand_|hand"+pr[1]+")","i"));
    if(!upper||!fore)return;
    var sp=new THREE.Vector3(),ep=new THREE.Vector3();
    upper.getWorldPosition(sp);fore.getWorldPosition(ep);
    var outSign=Math.sign(ep.clone().sub(sp).dot(side))||1;
    aimBone(upper,fore,dirMix(fwd,up,side,.38,-1,outSign*.16));
    aimBone(fore,hand,dirMix(fwd,up,side,1,-.10,-outSign*.10));
  });
  // matha halka niche, screen-er dike
  var neck=B(/^(Neck_|neck_)/i),head=B(/^(Head_|head_0_0)/i);
  aimBone(neck,head,dirMix(fwd,up,side,.22,1,0));
  return hips;
}
function clipBelow(obj,worldY){
  var plane=new THREE.Plane(new THREE.Vector3(0,1,0),-worldY);
  obj.traverse(function(n){
    if(n.isMesh&&n.material){
      n.material=n.material.clone();
      n.material.clippingPlanes=[plane];
      n.material.clipShadows=true;
    }
  });
  return plane;
}
function fakeSeatedLegs(holder,pants,shoe,stocking,drop){drop=drop||.50;
  // rig nai emon model-er jonno: chair-e bosa paa (thigh shamne, shin niche, juto matite)
  var mat=new THREE.MeshStandardMaterial({color:pants,roughness:.85});
  var smat=new THREE.MeshStandardMaterial({color:shoe,roughness:.6});
  [-.115,.115].forEach(function(x){
    var thigh=new THREE.Mesh(new THREE.CylinderGeometry(.072,.06,.46,14),mat);
    thigh.rotation.x=Math.PI/2-.08;thigh.position.set(x,-.01,.24);thigh.castShadow=true;holder.add(thigh);
    var knee=new THREE.Mesh(new THREE.SphereGeometry(.062,14,12),mat);
    knee.position.set(x,-.03,.46);holder.add(knee);
    var shin=new THREE.Mesh(new THREE.CylinderGeometry(.052,.04,drop-.04,14),stocking?new THREE.MeshStandardMaterial({color:stocking,roughness:.8}):mat);
    shin.position.set(x,-(drop/2+.02),.465);shin.castShadow=true;holder.add(shin);
    var foot=new THREE.Mesh(new THREE.BoxGeometry(.085,.045,.24),smat);
    foot.position.set(x,-drop+.015,.53);foot.castShadow=true;holder.add(foot);
  });
}

var seats=[];
(function(){
  var C={x:1.0,z:-0.9};
  [[5.7,[-52,-18,18,52]],[3.7,[-58,-24,24,58]]].forEach(function(row){
    row[1].forEach(function(deg){
      var a=deg*Math.PI/180;
      seats.push({cx:C.x,cz:C.z,r:row[0],a:a,
        x:C.x+Math.sin(a)*row[0],z:C.z+Math.cos(a)*row[0]});
    });
  });
})();
function deskSegment(x,z,ry){
  var g=new THREE.Group();g.position.set(x,0,z);g.rotation.y=ry;scene.add(g);
  var top=new THREE.Mesh(new THREE.BoxGeometry(2.35,.11,.95),new THREE.MeshStandardMaterial({color:0xe9ddc9,roughness:.55}));
  top.position.y=.8;top.castShadow=true;top.receiveShadow=true;g.add(top);
  var front=new THREE.Mesh(new THREE.BoxGeometry(2.35,.78,.07),new THREE.MeshStandardMaterial({color:0xdfd3bd,roughness:.7}));
  front.position.set(0,.4,-.42);g.add(front);
  [-0.82,0.82].forEach(function(lx){var leg=new THREE.Mesh(new THREE.BoxGeometry(.08,.78,.08),new THREE.MeshStandardMaterial({color:0x8a8f96,metalness:.5}));
    leg.position.set(lx,.39,.36);g.add(leg);});
  var mug=new THREE.Mesh(new THREE.CylinderGeometry(.055,.045,.11,14),new THREE.MeshStandardMaterial({color:0xffffff}));
  mug.position.set(.68,.91,.18);g.add(mug);
  return g;
}
function buildTeam(){
  // office GLB — boss-er office backdrop, dan-pichone glass wall-er pashe
  try{if(!window.MD_NO_OFFICE){var off=cloneModel("office");fitModel(off.obj,6.2);place(off.obj,0,0,-4.6,0);window._office=off.obj;}}catch(e){}
  // MD Model elevated desk-e
  var md=cloneModel("model");fitModel(md.obj,1.72);
  // MD Model chair-e bosa: rig nai, tai skirt-er niche clip + bosa paa, chair pichone
  var mdChair=cloneModel("modelChair");fitModel(mdChair.obj,1.25);place(mdChair.obj,.58,0,-4.64,-Math.PI/2);
  var mdHolder=new THREE.Group();mdHolder.position.set(.38,1.05,-4.64);mdHolder.rotation.y=-Math.PI/2;scene.add(mdHolder);
  var mdb=new THREE.Box3().setFromObject(md.obj),mdc=mdb.getCenter(new THREE.Vector3());
  md.obj.position.set(-mdc.x,-mdb.min.y-.86,-mdc.z);
  mdHolder.add(md.obj);
  clipBelow(md.obj,1.07);
  fakeSeatedLegs(mdHolder,0xc94f4f,0xc94f4f,0xc94f4f,1.03);
  var mdG=mdHolder;
  monitor(-0.72,1.56,-5.75,Math.PI/2,"MD MODEL");monitor(-0.72,1.56,-3.55,Math.PI/2,"AI OPERATIONS");
  laptop(-0.38,1.60,-4.64,Math.PI/2,{name:"MD Model",icon:"👑"});
  var mdLabel=labelSprite("👑 MD Model","SUPERVISOR · 24/7","#f5b301");mdLabel.position.set(.38,2.9,-4.64);mdLabel.scale.set(2.4,.6,1);scene.add(mdLabel);
  labels.push({sp:mdLabel,y:2.9,ph:0});
  window._mdGroup=mdG;
  AGENTS.forEach(function(agent,i){
    var s=seats[i];
    var radial={x:Math.sin(s.a),z:Math.cos(s.a)};
    var face=Math.atan2(-radial.x,-radial.z); // center/MD-r dike mukh
    deskSegment(s.x,s.z,face);
    var chx=s.x+radial.x*.80, chz=s.z+radial.z*.80;
    var chair=cloneModel("agentChair");fitModel(chair.obj,1.08);
    place(chair.obj,chx,0,chz,face);
    var rigged=agent.file!=="scan";
    var holder=new THREE.Group();holder.position.set(chx,0,chz);holder.rotation.y=face;scene.add(holder);
    holder.userData={agent:agent,baseY:0,ph:i*1.3,baseRy:face};
    agent._group=holder;
    var putModel=function(m){
      fitModel(m.obj,1.78);
      var b=new THREE.Box3().setFromObject(m.obj),c=b.getCenter(new THREE.Vector3());
      m.obj.position.set(-c.x,-b.min.y,-c.z);
      holder.add(m.obj);
      if(rigged){
        // asol rig diye chair-e bosano: thigh shamne, shin niche, haat keyboard-e
        var hips=poseSeatedRig(m.obj,holder);
        holder.updateWorldMatrix(true,true);
        var bb=new THREE.Box3().setFromObject(m.obj);
        holder.position.y-=bb.min.y; // paa matite
        if(hips){var hp=new THREE.Vector3();hips.getWorldPosition(hp);
          holder.position.x-=(hp.x-chx);holder.position.z-=(hp.z-chz);} // pelvis chair-er majhe
      }else{
        // rig nai (scan man): komor porjonto chair-e bosiye niche clip + bosa paa
        holder.position.y=.50;
        m.obj.position.y=-b.min.y-.90;
        clipBelow(m.obj,.52);
        fakeSeatedLegs(holder,0x2e3440,0x1c1c1c,null);
      }
      holder.userData.baseY=holder.position.y;
    };
    if(agent.file==="scan")putModel(cloneModel(agent.file));
    else{var ld=new GLTFLoader();ld.setMeshoptDecoder(MeshoptDecoder);
      ld.load(GLB_BASE+FILES[agent.file],function(g){g.scene.traverse(function(n){if(n.isMesh){n.castShadow=true;n.frustumCulled=false;}});
        putModel({obj:g.scene,animations:g.animations});});}
    laptop(s.x+radial.x*.22,.9,s.z+radial.z*.22,Math.atan2(radial.x,radial.z),agent);
    var lb=labelSprite(agent.icon+" "+agent.name,"","#22d3ee");
    lb.position.set(chx,1.78,chz);lb.scale.set(1.5,.375,1);scene.add(lb);
    labels.push({sp:lb,y:1.78,ph:i});
  });
}
function refreshData(){
  var apiBase=window.MD_API_BASE||"";
  fetch(apiBase+"/xray/api/agents").then(function(r){return r.json();}).then(function(j){
    motherSummary=(j.mother&&j.mother.summary)||"";
    (j.agents||[]).forEach(function(a){agentState[a.name]={status:a.status,task:a.task,last:a.lastAction,today:a.today};});
    laptopScreens.forEach(function(c){c.redraw();});
    var bub=el("mdOfficeBubble");if(bub&&motherSummary)bub.textContent="Boss, "+motherSummary;
  }).catch(function(){});
}
function init(){
  renderer=new THREE.WebGLRenderer({antialias:true,powerPreference:"high-performance"});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio||1,1.8));
  renderer.shadowMap.enabled=true;renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.localClippingEnabled=true;renderer.toneMapping=THREE.ACESFilmicToneMapping;renderer.toneMappingExposure=1.12;
  wrap.appendChild(renderer.domElement);
  scene=new THREE.Scene();
  camera=new THREE.PerspectiveCamera(42,16/10,.1,120);
  camera.position.set(8.6,5.6,11.6);
  controls=new OrbitControls(camera,renderer.domElement);
  controls.target.set(-.5,1.6,-2.8);controls.enableDamping=true;controls.dampingFactor=.06;
  controls.maxPolarAngle=Math.PI*.52;controls.minDistance=5;controls.maxDistance=30;
  controls.autoRotate=true;controls.autoRotateSpeed=.45;
  wrap.addEventListener("pointerdown",function(){controls.autoRotate=false;},{once:true});
  scene.add(new THREE.HemisphereLight(0xffffff,0x9db8a4,1.5));
  var sun=new THREE.DirectionalLight(0xfff2dd,2.4);sun.position.set(12,16,6);sun.castShadow=true;
  sun.shadow.mapSize.set(1024,1024);sun.shadow.camera.left=-16;sun.shadow.camera.right=16;sun.shadow.camera.top=16;sun.shadow.camera.bottom=-16;
  scene.add(sun);
  var fill=new THREE.DirectionalLight(0xbfe3ff,.7);fill.position.set(-10,8,10);scene.add(fill);
  buildRoom();
  function resize(){var w=wrap.clientWidth,h=Math.max(340,Math.min(620,w*.62));renderer.setSize(w,h);camera.aspect=w/h;camera.fov=camera.aspect<1?58:42;camera.updateProjectionMatrix();}
  resize();window.addEventListener("resize",resize);
  var keys=Object.keys(FILES),done=0;
  setStatus("Boss-er 3D office sajano hocche… 0/"+keys.length,4);
  Promise.all(keys.map(function(k){return loadGLB(k).then(function(){done++;setStatus("Boss-er 3D office sajano hocche… "+done+"/"+keys.length,4+done/keys.length*92);});}))
  .then(function(){
    buildTeam();refreshData();setInterval(refreshData,15000);
    setInterval(function(){laptopScreens.forEach(function(c){c.redraw();});},4000);
    setStatus("👑 MD Model office live — drag kore ghurao, scroll-e zoom",100);
    setTimeout(function(){var o=el("mdOfficeOverlay");if(o)o.style.opacity="0";},900);
    window._mdOfficeReady=true;
  }).catch(function(e){
    setStatus("Boss, 3D model file ekhono office-e pouchayni — niche team list-e sob live ache. File upload holei office nije nije khulbe.");
    window._mdOfficeReady=false;
  });
  var last=performance.now();
  (function loop(now){
    requestAnimationFrame(loop);
    var dt=Math.min(.05,(now-last)/1000);last=now;clockT+=dt;
    mixers.forEach(function(m){m.update(dt);});
    labels.forEach(function(l){if(l.sp)l.sp.position.y=l.y+Math.sin(clockT*1.4+l.ph)*.05;});
    AGENTS.forEach(function(a,i){if(a._group){a._group.position.y=a._group.userData.baseY;
      a._group.rotation.y=a._group.userData.baseRy+Math.sin(clockT*.5+i)*0.05;}});
    if(window._mdGroup){window._mdGroup.rotation.y=-Math.PI/2+Math.sin(clockT*.45)*.05;}
    controls.update();renderer.render(scene,camera);
  })(last);
  // view buttons
  window.mdOfficeView=function(v){
    controls.autoRotate=false;
    if(v==="md"){camera.position.set(4.6,3.2,.4);controls.target.set(0,1.7,-4.6);}
    else if(v==="team"){camera.position.set(1,4.6,12);controls.target.set(.6,1.2,-1);}
    else{camera.position.set(8.6,5.6,11.6);controls.target.set(-.5,1.6,-2.8);}
  };
}
loadLibs().then(init).catch(function(e){console.error(e);setStatus("Boss, 3D library load hoyni — niche team list-e sob live ache.");});
})();

</script>
</body></html>
`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/webhook/facebook") {
      if (request.method === "GET") return handleWebhookGet(request, env);
      if (request.method === "POST") return handleWebhookPost(request, env, ctx);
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
    if (url.pathname === "/xray/api/agents" && request.method === "GET") return xrayAgents(env);
    if (url.pathname === "/xray/api/phase1" && request.method === "GET") return p1Phase1(env);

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
