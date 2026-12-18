// Murad WhatsApp Automation — Baileys server (halka, Docker chara)
// QR scan: WhatsApp > Linked devices > Link a device > qr.png scan
//
// 2026-12-16 MEDIA UPGRADE (Messenger ALvi Go 51-r moto): voice note, chhobi
// ar video bujhe olpo kothay (2-4 line) reply; voice note ele ba manush
// voice chaile text-er pasapashi Sulafat Dreamy voice reply-o jabe.
// Baki sob (pairing, endpoints, 403-te auto-reconnect bondho, allowlist,
// 60s cooldown, 100/day cap) ager live server-er motoi — bodlano hoyni.
const fs = require('fs');
const path = require('path');
const express = require('express');
const QRCode = require('qrcode');
const pino = require('pino');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
  normalizeMessageContent,
} = require('@whiskeysockets/baileys');

// .env nije poro (halka, dotenv lagbe na)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const PORT = Number(process.env.PORT || 3210);
const API_KEY = process.env.API_KEY || '';
const GROQ_KEY = process.env.GROQ_API_KEY || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const AI_REPLY = (process.env.AI_REPLY || 'off').toLowerCase() === 'on';
// Nirapod AI reply: AI_ALLOWLIST-e number (comma diye) thakle shudhu tader-i reply;
// khali thakle shobaike, kintu cooldown + daily cap thakbei.
const AI_ALLOWLIST = (process.env.AI_ALLOWLIST || '').split(',').map(s => s.replace(/[^0-9]/g, '')).filter(Boolean);
const AI_DAILY_CAP = Number(process.env.AI_DAILY_CAP || 350); // 2026-12-18 Murad: 100 theke 350 (lite text 500/day, voice TTS 10+10, number nirapotta)
// NO-DROP QUEUE (2026-12-16): cooldown-e message fele deya hobe na.
// Porpor message ele 8s batch-e joma hoye ekshathe uttor jabe; processing
// cholle porer batch queue-te thakbe. Cap sesh holeo holding reply jabe.
const BATCH_MS = 1500, BATCH_MAX_MS = 4000;
const queues = new Map(); // jid -> {items:[], timer, firstAt, busy}
// PENDING QUEUE DISK-E (2026-12-17): disconnect/VM replace-e in-memory queue
// hariye message-er reply bondho hoto. Text/caption pending-queue.json-e save,
// reconnect-e restore kore reply jay (2 ghontar purono hole bad).
const PENDING_FILE = path.join(__dirname,'pending-queue.json');
function loadPending(){ try{ return JSON.parse(fs.readFileSync(PENDING_FILE,'utf8'))||[]; }catch{ return []; } }
function savePending(list){ try{ fs.writeFileSync(PENDING_FILE, JSON.stringify(list.slice(-50))); }catch(e){ console.log('Pending save fail:',e.message); } }
function pendingAdd(jid,item){
  const text = item.c.kind==='text' ? item.c.text : (item.c.caption||'');
  if(!text) return;
  const list=loadPending(); list.push({jid,text,name:item.name||'',at:item.at||Date.now()}); savePending(list);
}
function pendingClear(jid,beforeAt){
  savePending(loadPending().filter(x=>!(x.jid===jid && x.at<=beforeAt)));
}
let pendingRestored=false;
function restorePending(){
  if(pendingRestored) return; pendingRestored=true;
  const list=loadPending(); if(!list.length) return;
  savePending([]);
  let n=0;
  for(const x of list){
    if(Date.now()-x.at > 2*3600000) continue;
    if((presenceState.lastMuradMsgAt[x.jid]||0) > x.at) continue;
    enqueue(x.jid,{m:null,c:{kind:'text',text:x.text},name:x.name,at:x.at,restored:true}); n++;
  }
  if(n) console.log('Pending queue restore:',n,'ta message-er reply jabe');
}
const holdingSent = new Map(); // jid -> date string (din-e ekbar)
const IDENTITY_RE = /ke tumi|tumi ke|murad (vai )?koi\b|muradke dao|কে তুমি(?![\u0980-\u09FE])|তুমি কে(?![\u0980-\u09FE])|মুরাদ (ভাই )?কই|মুরাদকে দাও|who are you/i;
const IDENTITY_REPLY = 'আমি Murad-এর AI assistant, এই WhatsApp-এ Murad-এর হয়ে উত্তর দিচ্ছি। Murad এখন ব্যস্ত আছেন, আপনার কথাটা আমি ওনাকে জানিয়ে দিচ্ছি — পরে উনি নিজে reply দেবেন ইনশাআল্লাহ। ততক্ষণে বলুন, আমি কিভাবে সাহায্য করতে পারি? 🙂';
const HOLDING_REPLY = 'আসসালামু আলাইকুম, আপনার message পেয়েছি। আমি Murad-এর AI assistant — Murad এখন ব্যস্ত, আপনার কথাটা ওনাকে জানিয়ে দিচ্ছি, উনি নিজে দেখে reply দেবেন ইনশাআল্লাহ। 🙂';
function combineItems(items){
  const texts=items.filter(i=>i.c.kind==='text').map(i=>i.c.text.trim()).filter(Boolean);
  const media=items.filter(i=>['audio','image','video'].includes(i.c.kind));
  const docs=items.filter(i=>i.c.kind==='document');
  const images=items.filter(i=>i.c.kind==='image');
  const captions=items.map(i=>i.c.caption||'').filter(Boolean);
  return { texts, combinedText:[...texts,...captions].join('\n'),
    lastMedia: media.length?media[media.length-1]:null, docs, images,
    unsupported: items.some(i=>i.c.kind==='unsupported') };
}
let aiDay = new Date().toDateString(), aiCountToday = 0;
// Phase-1 parity (Messenger moto): local memory/lead/handoff store
const PHASE1_FILE = path.join(__dirname, 'phase1-store.json');
let phase1 = { memory:{}, leads:[], handoffs:[], log:[] };
try { phase1 = JSON.parse(fs.readFileSync(PHASE1_FILE,'utf8')); } catch {}
phase1.log = phase1.log || []; phase1.history = phase1.history || {}; phase1.lastImage = phase1.lastImage || {};
const CLOSING_RE = /^(accha\s*)?(thik ache|thik ase|ok|okay|oke|sob thik ache|hmm thik ache|আচ্ছা ঠিক আছে|ঠিক আছে|সব ঠিক আছে|ওকে|আচ্ছা|হুম ঠিক আছে)[\s.!।🙂😊]*$/i;
// 2026-12-18: currentFacts/currentHistory global bad — buildPrompt-e
// argument hisebe jay, jate parallel chat-e ekjoner tothyo onno jone na pay.
// LOCAL NOTE FILE (2026-12-16, Murad-er siddhanto): Google Sheet fetch
// puropuri bondho — approval spam ar deri hoto. Murad-er personal tothyo
// ekhon shudhu ei local note file theke ashe; file bodlale mtime dekhe
// nije nije reload hoy, restart lagbe na. Format: বিষয় | উত্তর | Yes
// Shudhu Yes line-i sobaike bola hobe.
const NOTE_FILE=path.join(__dirname,'knowledge-note.txt');
let noteRows=[], noteMtime=0;
function loadNoteFile(){
  try{
    const st=fs.statSync(NOTE_FILE);
    if(st.mtimeMs===noteMtime) return noteRows;
    noteMtime=st.mtimeMs;
    noteRows=fs.readFileSync(NOTE_FILE,'utf8').split(/\r?\n/)
      .map(l=>l.trim()).filter(l=>l&&!l.startsWith('#'))
      .map(l=>l.split('|').map(c=>c.trim()))
      .filter(c=>c.length>=3&&c[0]&&c[1]&&/^(public|yes|ha|হ্যাঁ|হা)$/i.test(c[2]));
    console.log('Note file pora holo:',noteRows.length,'ta Yes tothyo');
  }catch(e){ console.log('Note file pora fail:',e.message); }
  return noteRows;
}
async function kbSheetFacts(text,includeAll){
  const rows=loadNoteFile();
  const t=String(text||'').toLowerCase();
  let hits=(includeAll||!t)?rows.slice(0,20):rows.filter(c=>c[0].toLowerCase().split(/[\s/]+/).some(w=>w.length>2&&t.includes(w))).slice(0,3);
  // Murad niye proshno hole sob Yes tothyo dao, jate uttor miss na hoy
  if(!hits.length&&/murad|মুরাদ/.test(t)) hits=rows.slice(0,20);
  console.log('Note facts:',rows.length,'row, pathano',hits.length,'ta');
  const dhakaNow=new Date().toLocaleString('en-GB',{timeZone:'Asia/Dhaka',hour12:true});
  return hits.length?'Ekhon Bangladesh somoy: '+dhakaNow+'. Murad-er note file theke sothik tothyo (Murad niye proshner uttor ekhane thakle obosshoi ei tothyoi bolo, somoy-bhittik niyom thakle ekhonkar somoy onujayi thik uttortai bolo, er baire Murad niye baniye bolbe na): '+hits.map(c=>c[0]+': '+c[1]).join(' | '):'';
}
function savePhase1(){ try{ fs.writeFileSync(PHASE1_FILE, JSON.stringify(phase1,null,2)); }catch{} }
// 2026-12-18: history/lastImage-er key puro number (LID hole puro LID id),
// sesh 4 digit na — ek-i sesh-4 wala dujon manush ek hoye jeto.
function fullKey(jid){ return String(jid||'').split('@')[0].replace(/:\d+$/,''); }
// Sesh chhobi disk-e 15 minute (puro number diye): follow-up proshne
// sei chhobi abar Gemini-te pathano hoy, sudhu mone rakha tothyo na.
const LAST_IMAGE_DIR = path.join(__dirname, 'last-images');
const LAST_IMAGE_TTL_MS = 15 * 60 * 1000;
function saveLastImageFile(jid, buf, mime){
  try{
    fs.mkdirSync(LAST_IMAGE_DIR, { recursive:true });
    const key = fullKey(jid).replace(/[^0-9A-Za-z_-]/g,'_');
    fs.writeFileSync(path.join(LAST_IMAGE_DIR, key + '.img'), buf);
    fs.writeFileSync(path.join(LAST_IMAGE_DIR, key + '.json'),
      JSON.stringify({ at: Date.now(), mime: mime || 'image/jpeg' }));
    // purono (15 min+) file muche dao
    for (const f of fs.readdirSync(LAST_IMAGE_DIR)) {
      if (!f.endsWith('.json')) continue;
      try{ const meta = JSON.parse(fs.readFileSync(path.join(LAST_IMAGE_DIR,f),'utf8'));
        if (Date.now() - meta.at > LAST_IMAGE_TTL_MS) {
          fs.unlinkSync(path.join(LAST_IMAGE_DIR,f));
          try{ fs.unlinkSync(path.join(LAST_IMAGE_DIR, f.replace(/\.json$/,'.img'))); }catch{}
        } }catch{}
    }
  }catch(e){ console.log('Last image save fail:', e.message); }
}
function loadLastImageFile(jid){
  try{
    const key = fullKey(jid).replace(/[^0-9A-Za-z_-]/g,'_');
    const meta = JSON.parse(fs.readFileSync(path.join(LAST_IMAGE_DIR, key + '.json'),'utf8'));
    if (Date.now() - meta.at > LAST_IMAGE_TTL_MS) {
      try{ fs.unlinkSync(path.join(LAST_IMAGE_DIR, key + '.json')); }catch{}
      try{ fs.unlinkSync(path.join(LAST_IMAGE_DIR, key + '.img')); }catch{}
      return null;
    }
    const buf = fs.readFileSync(path.join(LAST_IMAGE_DIR, key + '.img'));
    return buf.length ? { buf, mime: meta.mime || 'image/jpeg', at: meta.at } : null;
  }catch{ return null; }
}
const IMAGE_FOLLOWUP_RE = /ছবি|chhobi|photo|image|picture|এটা|eta|ওটা|ota|ওই|oi\s|আগের|ager|উপরের|uporer|নিচের|nicher|দেখ|dekho|dekh/i;
function logConversation(jid, name, incoming, replyText, flags){
  phase1.log.unshift({ at:new Date().toISOString(), sender:'…'+jid.split('@')[0].slice(-4),
    name:name||'', incoming:String(incoming||'').slice(0,300), reply:String(replyText||'').slice(0,300),
    lead:!!(flags&&flags.lead), handoff:!!(flags&&flags.handoff) });
  phase1.log=phase1.log.slice(0,300);
  const hk=fullKey(jid); // 2026-12-18: puro number key, sesh 4 digit na
  phase1.history[hk]=(phase1.history[hk]||[]).concat([{u:String(incoming||'').slice(0,200),a:String(replyText||'').slice(0,200)}]).slice(-10);
  savePhase1();
}
function buildSummary(hours){
  const since=Date.now()-(hours||24)*3600*1000;
  const rows=(phase1.log||[]).filter(r=>new Date(r.at).getTime()>=since);
  if(!rows.length) return 'Boss, sesh '+(hours||24)+' ghontay WhatsApp-e AI karo sathe kotha boleni. Sob shanto ache.';
  const by={};
  for(const r of rows){ const k=r.name||r.sender; by[k]=by[k]||{n:0,last:r,lead:false,handoff:false}; by[k].n++; if(r.lead)by[k].lead=true; if(r.handoff)by[k].handoff=true; }
  let out='Boss, WhatsApp summary (sesh '+(hours||24)+' ghonta): mot '+rows.length+' ta kotha, '+Object.keys(by).length+' joner sathe.\n';
  for(const [k,v] of Object.entries(by)){
    out+='\n• '+k+' ('+v.n+' bar): sesh boleche: "'+(v.last.incoming||'(voice/photo)')+'" — AI uttor diyeche: "'+v.last.reply+'"';
    if(v.lead) out+=' [LEAD — dam/order niye agrohi]';
    if(v.handoff) out+=' [TOMAR REPLY LAGBE]';
  }
  const need=Object.entries(by).filter(([,v])=>v.handoff||v.lead);
  out+='\n\nEkhon tomar reply lagbe: '+(need.length?need.map(([k,v])=>k+(v.handoff?' (nije kotha bolte chaiche/rag)':' (lead, dam confirm koro)')).join(', '):'keu na, sob AI samleche.');
  out+='\nData na thakle AI dam/stock baniye boleni, tomar confirm-er kotha boleche.';
  return out;
}
async function sendSummaryToMurad(hours){
  if(status!=='connected'||!myNumber) return null;
  const note=buildSummary(hours);
  const jid=(ownJids().find(j=>j.endsWith('@lid'))||myNumber+'@s.whatsapp.net');
  sendBypass++; try{ await sock.sendMessage(jid,{text:'📋 '+note}); } finally { sendBypass--; }
  try{
    const speak=note.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}•\[\]]/gu,'').slice(0,900);
    const tts=await geminiHelper({ttsText:speak},60000);
    const ogg=tts&&tts.audioBase64?await wavToOggOpus(Buffer.from(tts.audioBase64,'base64')):null;
    if(ogg){ sendBypass++; try{ await sock.sendMessage(jid,{audio:ogg,mimetype:'audio/ogg; codecs=opus',ptt:true}); } finally { sendBypass--; } }
  }catch(e){ console.log('Summary voice fail:',e.message); }
  console.log('Summary Murad-ke pathano');
  return note;
}
const RUDE_RE=/\b(tui|toke|tor)\b|তুই|তোকে|তোর(?![\u0980-\u09FE])/i;
const SWEET_FALLBACK='আসসালামু আলাইকুম। আমি মুরাদ ভাইয়ের AI সহকারী, আপনার কথাটা মুরাদ ভাইকে জানিয়ে দিচ্ছি। তিনি নিজে উত্তর দেবেন ইনশাআল্লাহ।';
const REPORT_RE=/report\s*(dao|de|daw)|summary\s*(dao|de)|সারসংক্ষেপ|রিপোর্ট দাও/i;

// ---- PRESENCE PAUSE (2026-12-17, Murad-er niyom) ----
// Murad WhatsApp app-e thakle AI reply dibe na, Murad nije kotha bolbe.
// Murad offline/inactive holei AI reply dibe. Signal-gulo:
//  - Asol presence/lastSeen signal-i prodhan: available/composing ele
//    Murad online (AI pause), unavailable/lastSeen ele sathe sathe sob
//    pause clear + queue flush (fixed lomba timer na).
//  - Presence signal na ele fallback khub chhoto: nije message dile
//    global 90 sec/chat 3 min, message porle global 60 sec/chat 2 min.
//    (AI-r nijer composing presence-e jeno self-pause na hoy, guard ache)
// Manual command (nijer self-chat-e): "ai off" / "ai on" / "normal" /
// "ai normal" / "ai auto" / "ai status". Default normal=auto (last-seen).
// Pause thaka obosthay message queue-te opekkha kore; Murad oi chat-e nije
// reply diye dile AI-r uttor batil, na dile pause seshe AI-i uttor dey.
const PRESENCE_FILE = path.join(__dirname, 'presence-state.json');
let presenceState = { manualMode:'auto', globalPauseUntil:0, globalReason:'',
  chatPauseUntil:{}, lastMuradActivityAt:0, lastMuradActivityReason:'',
  lastMuradMsgAt:{}, skipped:[], muradOnline:false, muradPresence:'',
  muradPresenceAt:0, muradLastSeenAt:0 };
try { Object.assign(presenceState, JSON.parse(fs.readFileSync(PRESENCE_FILE,'utf8'))); } catch {}
presenceState.chatPauseUntil = presenceState.chatPauseUntil || {};
presenceState.lastMuradMsgAt = presenceState.lastMuradMsgAt || {};
presenceState.skipped = presenceState.skipped || [];
function savePresence(){ try{ fs.writeFileSync(PRESENCE_FILE, JSON.stringify(presenceState,null,2)); }catch{} }
const aiSentIds = new Map(); // AI-r pathano message id -> somoy (Murad-er message theke alada korte)
let lastAiSendAt = 0, lastAiPresenceAt = 0, sendBypass = 0;
const lastIncomingAt = new Map(); // jid -> sesh incoming somoy
function normalizeJid(jid){ return String(jid||'').replace(/:\d+@/,'@'); }
function ownJids(){
  const out=new Set();
  if (typeof myNumber!=='undefined' && myNumber) out.add(myNumber+'@s.whatsapp.net');
  try{
    if (sock && sock.user){
      if(sock.user.id) out.add(normalizeJid(sock.user.id));
      if(sock.user.lid) out.add(normalizeJid(sock.user.lid));
    }
  }catch{}
  try{
    const creds=JSON.parse(fs.readFileSync(path.join(__dirname,'auth','creds.json'),'utf8'));
    if(creds.me&&creds.me.id) out.add(normalizeJid(creds.me.id));
    if(creds.me&&creds.me.lid) out.add(normalizeJid(creds.me.lid));
  }catch{}
  return [...out];
}
function isSelfChatJid(jid){ return ownJids().includes(normalizeJid(jid)); }
function clearAllPauses(){
  presenceState.globalPauseUntil=0; presenceState.globalReason='';
  presenceState.chatPauseUntil={}; savePresence();
  console.log('Sob AI pause clear kora holo');
}
function muradKnownOnline(now){
  now = now || Date.now();
  // Available signal 3 min-er beshi purono hole stale dhora hoy: WhatsApp
  // unavailable na pathaleo AI atke thakbe na.
  return !!(presenceState.muradOnline && presenceState.muradPresenceAt &&
    now - presenceState.muradPresenceAt < 3*60000);
}
function handleOwnPresence(pres, lastSeen, participant){
  const now = Date.now();
  const lastSeenMs = lastSeen ? (Number(lastSeen) > 1e12 ? Number(lastSeen) : Number(lastSeen)*1000) : 0;
  console.log('Nijer presence:', pres, participant || '',
    lastSeenMs ? ('lastSeen=' + new Date(lastSeenMs).toISOString()) : '');
  presenceState.muradPresence = pres || '';
  presenceState.muradPresenceAt = now;
  if (lastSeenMs) presenceState.muradLastSeenAt = lastSeenMs;
  if (pres === 'unavailable') {
    presenceState.muradOnline = false;
    if (!presenceState.muradLastSeenAt) presenceState.muradLastSeenAt = now;
    savePresence();
    console.log('Murad offline/last seen — AI sathe sathe chalu');
    clearAllPauses(); flushQueues();
    return;
  }
  if (['available','composing','recording','paused'].includes(pres)) {
    // AI-r nijer composing chatstate jeno Murad online bole bhul na hoy.
    if ((pres==='composing'||pres==='recording') &&
        (now-lastAiPresenceAt < 30000 || now-lastAiSendAt < 30000)) {
      savePresence(); return;
    }
    presenceState.muradOnline = true;
    presenceState.lastMuradActivityAt = now;
    presenceState.lastMuradActivityReason = 'murad-online-presence';
    savePresence();
    console.log('Murad online presence — AI pause');
  }
}
function flushQueues(){
  for(const [jid,q] of queues){
    if(q.items.length && !q.busy){
      if(q.timer) clearTimeout(q.timer);
      // enqueue-r run abar trigger: chhoto timer diye notun item charai
      q.timer=setTimeout(()=>{ try{ enqueue(jid,{m:null,c:{kind:'__flush'},name:'',at:q.items[0].at,flushOnly:true}); }catch(e){console.log('Queue flush fail',jid,e.message);} },300);
      console.log('Queue flush trigger:',jid,q.items.length,'ta opekkha');
    }
  }
}
function noteMuradActivity(reason, jid, chatSeconds, globalSeconds){
  const now = Date.now();
  presenceState.lastMuradActivityAt = now;
  presenceState.lastMuradActivityReason = reason;
  if (globalSeconds) {
    presenceState.globalPauseUntil = Math.max(presenceState.globalPauseUntil||0, now + globalSeconds*1000);
    presenceState.globalReason = reason;
  }
  if (jid && chatSeconds) {
    presenceState.chatPauseUntil[jid] = Math.max(presenceState.chatPauseUntil[jid]||0, now + chatSeconds*1000);
  }
  savePresence();
  console.log('Murad active ('+reason+') — AI pause fallback: global '+(globalSeconds||0)+'sec'+(jid?', chat '+(chatSeconds||0)+'sec '+jid:''));
}
function aiPaused(jid){
  if (isSelfChatJid(jid)) return { paused:false, reason:'self-chat', until:0 };
  const now = Date.now();
  if (presenceState.manualMode === 'off') return { paused:true, reason:'manual-off', until:0 };
  if (presenceState.manualMode === 'on') return { paused:false, reason:'manual-on', until:0 };
  if (muradKnownOnline(now)) return { paused:true, reason:'murad-online-presence', until:presenceState.muradPresenceAt+3*60000 };
  const chatUntil = (jid && presenceState.chatPauseUntil[jid]) || 0;
  if (chatUntil > now) return { paused:true, reason:'murad-chat-active', until:chatUntil };
  if ((presenceState.globalPauseUntil||0) > now) return { paused:true, reason:presenceState.globalReason||'murad-active', until:presenceState.globalPauseUntil };
  return { paused:false, reason:'', until:0 };
}
function parseAiCommand(text){
  const t = String(text||'').trim().toLowerCase();
  if (/^(ai|এআই)\s*(off|bondho|বন্ধ|pause|tham|থাম)/.test(t)) return 'off';
  if (/^(normal|নরমাল)(\s+mode)?$/.test(t)) return 'auto';
  if (/^(ai|এআই)\s*(auto|অটো|normal|নরমাল)/.test(t)) return 'auto';
  if (/^(ai|এআই)\s*(on|chalu|চালু|start)/.test(t)) return 'on';
  if (/^(ai|এআই)\s*(status|অবস্থা)/.test(t)) return 'status';
  return null;
}
function aiStatusText(){
  const now = Date.now();
  const g = Math.max(0, Math.round(((presenceState.globalPauseUntil||0)-now)/60000));
  const chats = Object.entries(presenceState.chatPauseUntil).filter(([,u])=>u>now).length;
  const ls = presenceState.muradLastSeenAt ? new Date(presenceState.muradLastSeenAt)
    .toLocaleString('en-GB',{timeZone:'Asia/Dhaka',hour12:true}) : 'jana nai';
  return 'Boss, AI mode: '+presenceState.manualMode+
    (presenceState.manualMode==='auto' ? ' (tumi WhatsApp-e online thakle AI chup, last seen/offline hole sathe sathe reply)' : '')+
    '. Murad presence: '+(muradKnownOnline(now)?'online':'offline/ajana')+
    ' ('+(presenceState.muradPresence||'signal aseni')+'), last seen: '+ls+
    '. Global pause: '+(g?g+' min baki ('+presenceState.globalReason+')':'nai')+
    '. Chat pause: '+chats+' ta chat.'+
    ' Command: ai off / ai on / normal (ai normal/ai auto) / ai status';
}
async function handleAiCommand(cmd, replyJid){
  if (cmd === 'off' || cmd === 'on' || cmd === 'auto') {
    presenceState.manualMode = cmd; savePresence();
    console.log('AI manual mode:', cmd);
    if (cmd==='on' || (cmd==='auto' && !muradKnownOnline())) { clearAllPauses(); flushQueues(); }
  }
  const msg = cmd==='off' ? 'Boss, AI reply bondho kore dilam. Abar chalu korte self-chat-e likho: ai on (ba normal).'
    : cmd==='on' ? 'Boss, AI reply jor kore chalu kore dilam — tumi online thakleo reply jabe. Normal mode-e firte likho: normal'
    : cmd==='auto' ? 'Boss, AI normal mode-e ache — on-o na, off-o na. Tumi WhatsApp-e online/active thakle chup thakbe, last seen/offline hole reply dibe.'
    : aiStatusText();
  sendBypass++;
  try { await sock.sendMessage(replyJid || (myNumber+'@s.whatsapp.net'), { text:'🤖 '+msg }); }
  catch(e){ console.log('AI command reply fail:', e.message); }
  finally { sendBypass--; }
}

// ---- Reminder + help (2026-12-18): self-chat theke Murad-er nijer reminder ----
const REMINDERS_FILE = path.join(__dirname, 'reminders.json');
let reminders = [];
try { reminders = JSON.parse(fs.readFileSync(REMINDERS_FILE,'utf8')) || []; } catch {}
function saveReminders(){ try{ fs.writeFileSync(REMINDERS_FILE, JSON.stringify(reminders,null,2)); }catch{} }
const BN_DIGITS = {'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'};
function parseReminder(text){
  const t = String(text||'').replace(/[০-৯]/g, d=>BN_DIGITS[d]).trim();
  const m = t.match(/(?:remind(?:er)?\s*)?(\d+)\s*(minute|min|মিনিট|ghonta|hour|ঘণ্টা|ঘন্টা)\s*(?:por|পরে|পর)?\s*(?:mone\s*koriye\s*dio|মনে\s*করিয়ে\s*দিও|remind\s*(?:koro|korio|dio)?)?\s*[:\-]?\s*(.+)/i)
    || t.match(/(?:mone\s*koriye\s*dio|মনে\s*করিয়ে\s*দিও|remind\s*(?:koro|korio|dio)?)\s*[:\-]?\s*(.+?)\s+(\d+)\s*(minute|min|মিনিট|ghonta|hour|ঘণ্টা|ঘন্টা)\s*(?:por|পরে|পর)?$/i);
  if(!m) return null;
  let n, unit, what;
  if(/^\d+$/.test(m[1])){ n=+m[1]; unit=m[2]; what=m[3]; } else { what=m[1]; n=+m[2]; unit=m[3]; }
  if(!n || n>10080 || !what || what.trim().length<2) return null;
  const ms = /ghonta|hour|ঘণ্টা|ঘন্টা/i.test(unit) ? n*3600000 : n*60000;
  return { at: Date.now()+ms, text: what.trim().slice(0,300), label: n+' '+(/ghonta|hour|ঘণ্টা|ঘন্টা/i.test(unit)?'ghonta':'minute') };
}
async function sendSelf(text){
  const jid = (ownJids().find(j=>j.endsWith('@lid')) || (myNumber+'@s.whatsapp.net'));
  sendBypass++; try{ await sock.sendMessage(jid,{text}); } finally { sendBypass--; }
}
setInterval(async ()=>{
  if(status!=='connected' || !reminders.length) return;
  const due = reminders.filter(r=>r.at<=Date.now());
  if(!due.length) return;
  reminders = reminders.filter(r=>r.at>Date.now()); saveReminders();
  for(const r of due){ try{ await sendSelf('⏰ Boss, mone koriye dilam: '+r.text); console.log('Reminder pathano:', r.text); }catch(e){ console.log('Reminder fail:', e.message); } }
}, 15000).unref?.();
const HELP_TEXT = 'Boss, self-chat command list:\n• ai on — jor kore chalu (online thakleo reply)\n• ai off — puropuri bondho\n• normal — last seen onujayi (online=chup, offline=reply)\n• ai status — ekhonkar obostha\n• report dao — ke ki boleche summary + voice\n• kaj status — Muse queue-te koyta kaj baki\n• remind 10 minute por <kaj> — reminder (ghonta-o hobe)\n• reminder list / reminder cancel\n• Excel/PDF + chhobi dile boro kaj Muse nije kore file ferot dibe\n• help — ei list';
function pendingMuseJobs(){
  try{ return fs.readdirSync(path.join(__dirname,'muse-queue'))
    .filter(d=>fs.existsSync(path.join(__dirname,'muse-queue',d,'job.json')))
    .map(d=>{ try{return JSON.parse(fs.readFileSync(path.join(__dirname,'muse-queue',d,'job.json'),'utf8'));}catch{return null;} })
    .filter(j=>j&&j.status==='pending'); }catch{ return []; }
}
// Log rotation: server.log/incoming.log boro hole purono ghure jabe (disk bhore na)
setInterval(()=>{
  for(const f of ['server.log','incoming.log']){
    try{ const fp=path.join(__dirname,f);
      if(fs.statSync(fp).size>5*1024*1024){ fs.renameSync(fp, fp+'.old'); console.log('Log rotate:', f); }
    }catch{}
  }
}, 3600000).unref?.();
function recordSkipped(jid, text, reason){
  presenceState.skipped.unshift({ at:new Date().toISOString(), sender:'…'+String(jid).split('@')[0].slice(-4),
    text:String(text||'').slice(0,200), reason });
  presenceState.skipped = presenceState.skipped.slice(0,100); savePresence();
}
const LEAD_RE = /dam|price|order|kinbo|kinte|কিন|দাম|অর্ডার|cod|delivery charge/i;
const ANGRY_RE = /rag|complaint|refund|baje|kharap|manush.*kotha|রাগ|অভিযোগ|রিফান্ড|খারাপ/i;
function phase1Note(jid, text){
  const key=fullKey(jid);
  const m=phase1.memory[key]||{count:0,last:'',at:''};
  m.count++; m.last=String(text||'').slice(0,200); m.at=new Date().toISOString();
  phase1.memory[key]=m;
  if(LEAD_RE.test(text||'')) phase1.leads.unshift({sender:'…'+key.slice(-4),text:m.last,at:m.at});
  if(ANGRY_RE.test(text||'')) phase1.handoffs.unshift({sender:'…'+key.slice(-4),text:m.last,at:m.at,summary:'Rag/complaint — Murad nije dekho'});
  phase1.leads=phase1.leads.slice(0,100); phase1.handoffs=phase1.handoffs.slice(0,100);
  savePhase1(); return m;
}

// Media/TTS helper: deploy-r somoy gemini_media.py ei server.js-r pashei
// (baileys-server folder-e) copy hobe, tai default path __dirname.
// Onno jaygay rakhle .env-te GEMINI_MEDIA_HELPER=/puro/path/gemini_media.py dao.
const GEMINI_MEDIA_HELPER = process.env.GEMINI_MEDIA_HELPER
  || path.join(__dirname, 'gemini_media.py');
const FFMPEG = process.env.FFMPEG_PATH || '/usr/bin/ffmpeg';

// Messenger worker-er hুবহু sima: chhobi 8MB, video 12MB, voice 8MB.
const MEDIA_LIMITS = { image: 16 * 1024 * 1024, video: 32 * 1024 * 1024, audio: 16 * 1024 * 1024 }; // 8MB-r beshi hole helper Files API use kore
const IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const VIDEO_MIMES = ['video/mp4', 'video/mpeg', 'video/quicktime', 'video/avi',
  'video/x-flv', 'video/mpg', 'video/webm', 'video/wmv', 'video/3gpp'];
const AUDIO_MIMES = ['audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/wav',
  'audio/x-wav', 'audio/mp4', 'audio/m4a', 'audio/aac', 'audio/flac', 'audio/aiff'];
// Messenger worker-er hুবহু voice-chaowa chena
const WANTS_VOICE_RE = /voice|ভয়েস|audio|অডিও|কণ্ঠ|শুনিয়ে|শুনতে চাই|বলে শোনাও|শোনাও|মুখে বল|mukhe bolo|kotha bolo|কথা বল|record|রেকর্ড/i;

let sock = null;
let reconnectAttempts = 0;
const RECONNECT_DELAYS = [3000, 10000, 30000, 60000, 120000, 300000]; // 428: norom backoff, seshe 5min cap-e choltei thakbe; thambe shudhu 403/401-te
function healthLog(event){ try{ fs.writeFileSync(path.join(__dirname,'health.json'), JSON.stringify({at:new Date().toISOString(),event,status,number:myNumber,reconnectAttempts})+'\n'); }catch{} console.log('Health:',event,status,new Date().toISOString()); }
setInterval(()=>healthLog('heartbeat'),5*60*1000).unref?.();
let status = 'starting'; // starting | qr | connected | disconnected
let myNumber = null;


// Helper-ke stdin JSON diye dako; stdout JSON ferot. Key helper-er bhetore
// Secure Vault theke jay — ekhane kokhono key ashe na.
function geminiHelper(payload, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('python3', [GEMINI_MEDIA_HELPER], { timeout: timeoutMs || 90000 });
    let out = '', errOut = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { errOut += d; });
    child.on('error', (e) => { console.log('Gemini helper spawn fail:', e.message); resolve(null); });
    child.on('close', () => {
      if (errOut.trim()) console.log('Gemini helper log:', errOut.trim().slice(0, 1500));
      try {
        const r = JSON.parse(out);
        if (r && r.error) console.log('Gemini asol error:', String(r.error).slice(0, 600));
        if (r && r.model) console.log('Gemini model:', r.model, 'via:', r.via || '-', 'seconds:', (r.seconds ?? '-'));
        resolve(r);
      } catch { resolve(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

async function geminiViaVault(prompt) {
  const r = await geminiHelper({ prompt }, 30000);
  return (r && r.text) || null;
}

// ---- Media bujhe reply (Messenger worker-er niyom hুবহু) ----
// kind: 'text' | 'audio' | 'image' | 'video'; caption = chhobi/video-r sathe
// lekha (thakle); wantVoice hole reply JSON-e ashe {reply, speak} — speak
// Bangla horofe, emoji/link chara, mukhe bolar moto.
function buildPrompt(kind, text, caption, wantVoice, facts, history) {
  let p = 'Tumi Murad-er WhatsApp assistant. ' +
    'Bangla/Banglish-e chhoto, misti, bondhusulov reply dao. ' +
    'SOBAike somman kore apni kore bolo — kokhono tui/toke/tor/re bolbe na, ager kothay emon thakleo na. ' +
    'Dam, stock, delivery ba taka-poysar kotha nijer theke baniye bolo na — ' +
    'emon proshne bolo Murad nije confirm kore janabe. Nijeke manush bole dabi koro na. ' +
    'Knowledge: Murad-er assistant, order/dam Murad confirm korbe, voice/photo/video bujhte paro. ' +
    'Rag/complaint hole torko na kore shanto kore bolo Murad nije dekhbe. ' +
    'VOICE NIYOM: voice chaile ba voice note ele voice reply obosshoi jabe — kokhono bolbe na voice pathate pari na / text-e bolbo. ' +
    'TONE NIYOM: khub norom, misti, shanto sure bolo. Customer rag/rude holeo kokhono rag, birokti, dhamok ba uchu gola na. Bismoy chinho (!) pray use korbe na. ' +
    'Ager kotha mone rekhe prosongo bujhe uttor dao. Majhkhane notun kore salam/greeting ba \'bolun ki sahajjo korte pari\' bolbe na. Keu thik ache/accha/ok bolle prosongo bujhe manusher moto uttor dao — kokhono seta sommotir, kotha cholbe; kokhono biday-er, tokhon ushno closing; kokhonoi script-er moto ek-i uttor ba notun greeting na. '+
    'Sohoj hisab, jog-biyog, chhobir songkhya niye proshne kokhono Murad-ke janiye dichhi/confirm korbe bole eriye jabe na — nije hisab kore shoja uttor dao. ' +
    'SADHARON GYAN: Tumi ekjon purno khomotar AI assistant. Jekono proshno ba kaj — gona, hisab, lekha, onubad, poramorsho, sadharon gyan, chhobi/video/voice bujha, jekono bishoy — nijer gyan-buddhi diye nijei shoja sothik uttor/kaj kore dao. Egulor jonno note file ba Murad-er confirm lagbe na, kokhono eriye jabe na ba Murad-ke janiye dichhi bolbe na. Note file shudhu Murad-er byaktigoto tothyer jonno; dam/stock/delivery-r moto Murad-er business siddhanto shudhu Murad confirm korbe. ' +
    'Keu jiggesh korle tumi ke: porishkar bolo tumi Murad-er AI assistant. Kintu Murad koi/kothay ache jiggesh korle generic byasto bolbe NA — note file-er somoy-bhittik uttortai hubuhu bolo note-er uttor hubuhu, sob niyomer age, nijer theke kichu jog/bodol na. Kokhono chup theko na.\n';
  if (kind === 'audio') {
    p += 'Niche ekta voice message ache. Mon diye shune bujhe tar uttor dao. ' +
      'Voice-e ja bola hoyeche ta hubuhu tule dio na, sudhu sundor kore jobab dao.';
  } else if (kind === 'image' || kind === 'video') {
    const jinish = kind === 'image' ? 'chhobi' : 'video';
    p += 'Niche ekta ' + jinish + ' ache. ' + jinish + '-ta bhalo kore ' +
      (kind === 'video' ? 'dekhe-shune' : 'dekhe') + ' bujhe olpo kothay sothik uttor dao. ' +
      (caption && caption.trim()
        ? 'SOBCHEYE GURUTTOPURNO: Manush ' + jinish + '-r sathe likheche: "' + caption.slice(0, 1000) + '" — ' +
          'prothom line-ei ei proshner SHOJA, NIRDISTO uttor dao. Caption-e proshno thakle sadharon bornona (' +
          jinish + '-te ki ache, poribesh kemon, ki kaje lage) DIBE NA — sudhu proshner uttor, dorkar hole ek line byakhya. ' +
          'GONA PROSHNO (kotojon manush / koyta jinish / mot koyta): prottekjonke alada kore chinnito kore number diye talika banao ' +
          '(1. shamne-bame..., 2. ..., evabe) — shamner table/dol, majher dol, pichoner/durer dol, alada bosha keu, sob jayga check koro. ' +
          'Ekjonke duibar gonbe na, pichone/dure bosha kauke bad debe na, chair/laptop/protibimboke manush gonbe na. ' +
          'Uttore prothomei mot songkhya bolo, tarpor chhoto talikata dao; talikay jotogulo item, mot songkhya thik totoguloi hote hobe, ' +
          'na mille abar guno. "besh koyekjon / onekjon" emon osposhto kotha kokhono na — niridisto songkhya ditei hobe. ' +
          'Onno proshneo (ki lekha ache, rong ki, ki hocche) proshner shoja uttori prothome, bornona na.'
        : 'Manush kichu lekheni, tai ' + jinish + '-te ki ache setai 2-4 line-e sundor kore bolo.') +
      ' ' + jinish + ' bujhte na parle ba nischit na hole baniye bolbe na, sweekar korbe. ' +
      jinish + '-r manush ke seta chenar chesta korbe na. ' +
      'GURUTTO: chhobi tumi dekhte pachho — kokhono bolbe na chhobi dekhte parlam na / abar pathao, jodi na chhobi puropuri faka/kalo hoy. ' +
      'Chhobite haate lekha ba chhapa songkhya/lekha thakle prottekta mon diye pore nao. ' +
      'Jogfol chaile prottekta songkhya alada kore likhe tarpor jogfol dao, hisab nije check kore. ' +
      'Table/list thakle row dhore dhore poro. Ager kothar prosonge atke theko na — ekhonkar chhobi ar proshnoi asol. ' +
      'Kagojer opor kalo/garo kali diye lekha songkhyai asol — pichoner page theke ulto hoye dekha halka/abcha lekha (bleed-through) puropuri ignore koro, ogulo niye osposhto bolbe na. ' +
      'Garo lekha songkhya attobiswas niye poro. Sohoj hisab/jog/chhobi pora kokhono Murad-ke janiye dichhi bole eriye jabe na — nijei hisab kore uttor dao.';
  } else {
    p += 'Message: ' + String(text || '').slice(0, 1000);
  }
  if (facts) p += '\n' + facts;
  if (history) p += '\nAger kotha (prosongo):\n' + history;
  if (wantVoice) {
    p += '\nReply-ta voice message-eo bola hobe. Sudhu ei JSON dao, ar kichu na: ' +
      '{"reply":"likha reply","speak":"sei eki kotha Bangla horofe, emoji ba link chara, mukhe bolar moto kore"}';
  }
  return p;
}

// {text, speak} ba null. Media thakle helper diyei jete hobe; text-only
// hole helper fail korle ager aiReply() (Gemini key/Groq) fallback thake.
async function aiReplyRich(kind, text, caption, mediaBuf, mime, wantVoice, facts, history) {
  const prompt = buildPrompt(kind, text, caption, wantVoice, facts, history);
  const payload = { prompt, caption: caption || text || '', userFacingImage: kind === 'image' };
  if (mediaBuf) { payload.mediaBase64 = mediaBuf.toString('base64'); payload.mimeType = mime; }
  // Model order models.json theke helper-i thik kore (2026-12-18 Murad:
  // chhobite gemini-3-flash-preview prothome, 3.8-flash fallback;
  // video/PDF/voice-e 3.8-flash prothome). Ekhane model force kora hoy na.
  const r = await geminiHelper(payload, kind === 'text' ? 30000 : 120000);
  const raw = r && r.text ? String(r.text).trim().slice(0, 1500) : null;
  if (!raw) {
    if (kind === 'text' && !wantVoice) {
      const t = await aiReply(text);
      return t ? { text: t, speak: null } : null;
    }
    if (kind === 'text' && wantVoice) {
      const t = await aiReply(text);
      return t ? { text: t, speak: t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').slice(0, 350) } : null;
    }
    return null;
  }
  if (!wantVoice) return { text: raw, speak: null };
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(m ? m[0] : raw);
    if (parsed && parsed.reply) {
      return {
        text: String(parsed.reply).trim().slice(0, 1500),
        speak: String(parsed.speak || parsed.reply).trim().slice(0, 350),
      };
    }
  } catch {}
  return { text: raw, speak: raw.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').slice(0, 350) };
}

// WAV (TTS) -> OGG Opus (WhatsApp voice note / ptt). Temp file muche fele.
function wavToOggOpus(wavBuf) {
  return new Promise((resolve) => {
    const id = crypto.randomBytes(8).toString('hex');
    const inPath = path.join(os.tmpdir(), 'wa-tts-' + id + '.wav');
    const outPath = path.join(os.tmpdir(), 'wa-tts-' + id + '.ogg');
    const cleanup = () => { try { fs.unlinkSync(inPath); } catch {} try { fs.unlinkSync(outPath); } catch {} };
    try { fs.writeFileSync(inPath, wavBuf); } catch { cleanup(); return resolve(null); }
    execFile(FFMPEG, ['-y', '-i', inPath, '-vn', '-c:a', 'libopus', '-b:a', '32k',
      '-ar', '48000', '-ac', '1', outPath], { timeout: 30000 }, (err) => {
      let ogg = null;
      if (!err) { try { ogg = fs.readFileSync(outPath); } catch {} }
      cleanup();
      resolve(ogg && ogg.length ? ogg : null);
    });
  });
}

// Murad-er niyom: voice chaile/voice note ele SUDHU voice, text duplicate na.
// Voice banano fail hole tokhon-i text jabe, jate chup na thake.
async function sendReplyWithVoice(jid, reply) {
  if (!/MD ASS\s*$/.test(reply.text)) reply = { ...reply, text: reply.text + '\nMD ASS' };
  if (reply.speak && !/এম ডি অ্যাসিস্ট্যান্ট\s*$/.test(reply.speak)) reply = { ...reply, speak: reply.speak + ' এম ডি অ্যাসিস্ট্যান্ট' };
  if (!reply.speak) { await sock.sendMessage(jid, { text: reply.text }); return; }
  try {
    const tts = await geminiHelper({ ttsText: reply.speak }, 60000);
    const ogg = tts && tts.audioBase64 ? await wavToOggOpus(Buffer.from(tts.audioBase64, 'base64')) : null;
    if (!ogg) { console.log('Voice banano fail, fallback text gelo:', jid); await sock.sendMessage(jid, { text: reply.text }); return; }
    await sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true });
    console.log('Voice-only reply pathano:', jid);
  } catch (e) { console.log('Voice reply fail, fallback text:', e.message); await sock.sendMessage(jid, { text: reply.text }); }
}

// Message-er dhoron chena. Ephemeral/viewOnce khule ney.
// ferot: {kind:'text'|'audio'|'image'|'video'|'unsupported'|'ignore',
//         text, caption, mediaMsg, mime, declaredBytes}
function classifyMessage(m) {
  const content = normalizeMessageContent(m.message) || m.message || {};
  const ignore = { kind: 'ignore', text: '', caption: '' };
  if (content.protocolMessage || content.reactionMessage ||
      content.senderKeyDistributionMessage || content.messageContextInfo &&
      Object.keys(content).length === 1) return ignore;
  const text = content.conversation || content.extendedTextMessage?.text || '';
  if (text) return { kind: 'text', text, caption: '' };
  const pick = (kind, msg) => ({
    kind, text: '', caption: (msg && msg.caption) || '', mediaMsg: msg,
    mime: String((msg && msg.mimetype) || '').toLowerCase().split(';')[0].trim(),
    declaredBytes: Number((msg && msg.fileLength) || 0) || 0,
  });
  if (content.audioMessage) return pick('audio', content.audioMessage);
  if (content.imageMessage) return pick('image', content.imageMessage);
  if (content.videoMessage) return pick('video', content.videoMessage);
  if (content.documentMessage) {
    const d = content.documentMessage;
    return { kind:'document', text:'', caption:d.caption||'', mediaMsg:d,
      mime:String(d.mimetype||'').toLowerCase().split(';')[0].trim(),
      fileName:String(d.fileName||'file').slice(0,120),
      declaredBytes:Number(d.fileLength||0)||0 };
  }
  if (content.locationMessage || content.liveLocationMessage) {
    const l = content.locationMessage || content.liveLocationMessage;
    const lat = l.degreesLatitude, lng = l.degreesLongitude;
    const name = l.name || l.address || '';
    return { kind:'text', caption:'', text:'[Location pathiyeche'+(name?': '+name:'')+' https://maps.google.com/?q='+lat+','+lng+' — location peyechi bole sara dao, Murad-ke janiye dibe bolo]' };
  }
  if (content.contactMessage || content.contactsArrayMessage) {
    const c = content.contactMessage || (content.contactsArrayMessage.contacts||[])[0] || {};
    return { kind:'text', caption:'', text:'[Contact card pathiyeche: '+(c.displayName||'nam nai')+' — peyechi bole sara dao, Murad-ke janiye dibe bolo]' };
  }
  if (content.stickerMessage) return { kind:'text', caption:'', text:'[Sticker pathiyeche — moja kore chhoto misti sara dao]' };
  if (content.pollCreationMessage) {
    return { kind: 'unsupported', text: '', caption: '' };
  }
  return ignore;
}

const FALLBACK = {
  audioBig: 'Voice-ta ektu boro hoye geche, shunte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂',
  audioFail: 'Voice-ta thikmoto shunte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂',
  imageBig: 'Chhobita ektu boro hoye geche, dekhte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂',
  imageFail: 'Chhobita thikmoto dekhte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂',
  videoBig: 'Video-ta ektu boro hoye geche, dekhte parlam na. Chhoto kore abar pathao, ba likhe dao — ami achi. 🙂',
  videoFail: 'Video-ta thikmoto dekhte parlam na. Abar ekbar pathao, ba likhe dao — ami achi. 🙂',
  unsupported: 'Eta ekhono bujhte pari na. Likhe, voice-e, chhobi ba chhoto video pathale bujhe uttor dite parbo — ami achi. 🙂',
  textFail: 'Ekhon thikmoto uttor dite parlam na. Ektu pore abar likho, ba Murad nije dekhe janabe — ami achi. 🙂',
};

async function aiReply(text) {
  const prompt = 'Tumi Murad-er WhatsApp AI assistant. Keu ke tumi ba Murad koi jiggesh korle bolo tumi Murad-er AI assistant, Murad byasto, kothata janiye dichho, pore Murad nije reply debe. ' + ' Tumi purno khomotar AI: jekono proshno/kaj (gona, hisab, lekha, sadharon gyan) nijer gyan diye nijei shoja uttor dao, eriye jabe na. Note file shudhu Murad-er byaktigoto tothyer jonno. Je bhashay message esheche (Bangla/Banglish/English) sei bhashay chhoto, bondhusulov reply dao. Dam, stock, delivery ba taka-poysar kotha nijer theke baniye bolo na — emon proshne bolo Murad nije confirm kore janabe. Nijeke manush bole dabi koro na. Voice chaile kokhono bolbe na voice pathate pari na. Sobaike apni kore norom misti sure bolo, kokhono tui/toke/re na, rag korbe na.\nMessage: ' + text;
  if (GEMINI_KEY && !GEMINI_KEY.startsWith('PLACEHOLDER')) {
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=' + GEMINI_KEY, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      });
      const j = await r.json();
      const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (t) return t.trim();
    } catch (e) { console.log('Gemini fail:', e.message); }
  }
  const vaultReply = await geminiViaVault(prompt);
  if (vaultReply) return vaultReply.trim();
  if (GROQ_KEY && !GROQ_KEY.startsWith('PLACEHOLDER')) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GROQ_KEY },
        body: JSON.stringify({ model: 'openai/gpt-oss-20b', messages: [{ role: 'user', content: prompt }] }),
      });
      const j = await r.json();
      const t = j?.choices?.[0]?.message?.content;
      if (t) return t.trim();
    } catch (e) { console.log('Groq fail:', e.message); }
  }
  return null;
}


async function sendHoldingOnce(jid){
  // Gemini error/rate-limit/cap — kokhono chup na, prottek message-e holding reply
  holdingSent.set(jid,new Date().toDateString());
  try{ await sock.sendMessage(jid,{text:HOLDING_REPLY+'\nMD ASS'}); console.log('Holding reply pathano:',jid); }
  catch(e){ console.log('Holding reply fail:',jid,e.message); }
}

// ---- Document worker (2026-12-16): Excel/PDF/Docs + haate lekha chhobi ----
// Session: ekjon manush excel + physical qty-r chhobi pathale mone rakha hoy,
// instruction ele code miliye Physical Stock bosiye file ferot jay.
const WORK_DIR = path.join(__dirname, 'work');
try { fs.mkdirSync(WORK_DIR, { recursive: true }); } catch {}
const workSessions = new Map(); // jid -> {excel:{path,name}, photos:[path], docs:[{path,name,mime}], at}
const DOC_LIMIT = 32 * 1024 * 1024;
const WORK_RE = /physical|stock|excel|sheet|file|pdf|docs|document|edit|jog|যোগ|ফিজিক্যাল|স্টক|এক্সেল|ফাইল|এডিট|বসিয়ে|bosiye|miliye|মিলিয়ে|complete|কমপ্লিট/i;
const MUSE_QUEUE_DIR = path.join(__dirname, 'muse-queue');
// 2026-12-18 Murad: Muse queue + document work shudhu Murad-er number /
// allowlist-er jonno. Allowlist: .env-e WORK_ALLOWLIST (comma diye number)
// ba work-allowlist.txt file-e proti line-e ekta number. Onnora normal
// reply/holding pabe, queue-te kaj jabe na.
const WORK_ALLOWLIST_FILE = path.join(__dirname, 'work-allowlist.txt');
function workAllowlist(){
  const fromEnv = (process.env.WORK_ALLOWLIST || '').split(',');
  let fromFile = [];
  try{ fromFile = fs.readFileSync(WORK_ALLOWLIST_FILE,'utf8').split(/\r?\n/); }catch{}
  return [...fromEnv, ...fromFile].map(s => String(s).replace(/[^0-9]/g,'')).filter(Boolean);
}
function isWorkAllowed(jid){
  if (isSelfChatJid(jid)) return true;
  const num = fullKey(jid).replace(/[^0-9]/g,'');
  if (typeof myNumber !== 'undefined' && myNumber && num === String(myNumber).replace(/[^0-9]/g,'')) return true;
  return workAllowlist().includes(num);
}
function enqueueMuseJob(jid, kind, instruction, files, extra){
  if (!isWorkAllowed(jid)) { console.log('Muse queue blocked (allowlist-e nai):', '…'+fullKey(jid).slice(-4), kind); return null; }
  try{
    fs.mkdirSync(MUSE_QUEUE_DIR,{recursive:true});
    const id = Date.now()+'-'+Math.random().toString(36).slice(2,8);
    const dir = path.join(MUSE_QUEUE_DIR, id); fs.mkdirSync(dir,{recursive:true});
    const copied=[];
    for(const f of (files||[])){ if(f && fs.existsSync(f)){ const dest=path.join(dir, path.basename(f)); fs.copyFileSync(f,dest); copied.push(dest);} }
    const job={id, at:new Date().toISOString(), jid, number:jid.split('@')[0], kind, instruction:String(instruction||'').slice(0,2000), files:copied, extra:extra||{}, status:'pending'};
    fs.writeFileSync(path.join(dir,'job.json'), JSON.stringify(job,null,2));
    console.log('Muse queue job:', id, kind);
    return job;
  }catch(e){ console.log('Muse queue fail:', e.message); return null; }
}
function sessionOf(jid){
  let s = workSessions.get(jid);
  if (!s || Date.now() - s.at > 6*3600*1000) { s = { excel:null, photos:[], docs:[], at:Date.now() }; workSessions.set(jid, s); }
  s.at = Date.now(); return s;
}
function safeName(n){ return String(n||'file').replace(/[^\w.\- ]+/g,'_').slice(0,80) || 'file'; }
function docWorker(job, timeoutMs){
  return new Promise((resolve)=>{
    const child = spawn('python3', [path.join(__dirname,'doc_worker.py')], { timeout: timeoutMs||120000 });
    let out=''; child.stdout.on('data',d=>out+=d);
    child.on('error',()=>resolve(null));
    child.on('close',()=>{ try{ resolve(JSON.parse(out)); }catch{ resolve(null); } });
    child.stdin.on('error',()=>{}); child.stdin.end(JSON.stringify(job));
  });
}
async function downloadToFile(item, jid){
  const c = item.c;
  if (c.declaredBytes > DOC_LIMIT) return null;
  const buf = await downloadMediaMessage(item.m,'buffer',{},{logger:pino({level:'silent'}),reuploadRequest:sock.updateMediaMessage}).catch(e=>{console.log('Doc download fail:',e.message);return null;});
  if (!buf || !buf.length || buf.length > DOC_LIMIT) return null;
  const dir = path.join(WORK_DIR, jid.split('@')[0].slice(-6));
  fs.mkdirSync(dir,{recursive:true});
  const name = Date.now()+'-'+safeName(c.fileName || ('photo-'+Date.now()+'.jpg'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, buf);
  return { path:p, name:c.fileName||name, mime:c.mime, bytes:buf.length };
}
// Haate lekha chhobi theke {code(last5), qty} ber koro — Gemini vision, strict JSON
async function extractEntriesFromPhoto(photoPath){
  const buf = fs.readFileSync(photoPath);
  const prompt = 'Ei chhobite haate lekha item code ar physical quantity-r list ache. '+
    'KHUB GURUTTOPURNO SCOPE NIYOM: Sudhu sei code->qty jora-guloi nao jegulo sposhtobhabe '+
    'ekta "code" heading-er niche ar "PHY"/"physical"/"qty" heading-er niche lekha, '+
    'ba code theke qty-r dike teer-chinho (arrow) diye jukto. Heading-er niche-r sariguloi asol list. '+
    'Chhobir pichone/charpashe onno kagoj, chhapa table, purono lekha, mobile number, '+
    'room/rack number, tarikh, onno hisab — eshob BACKGROUND songkhya SOMPOORNO BAD DAO, '+
    'segulo code ba qty na. Heading/arrow diye jukto na hole kono songkhya-i entry hobe na. '+
    'Code hubehu ja lekha ache tai nao (shurur 0 shoho, jemon 00676); qty holo tar arrow/pasher PHY songkhya. '+
    'Sudhu ei JSON dao, ar kichu na: {"entries":[{"code":"00676","qty":500}]}. '+
    'Ja nischit pora jay na seta bad dao, baniye likho na. Chhobi dekhte pachho, tai "dekhte parlam na" bolbe na.';
  const r = await geminiHelper({ prompt, mediaBase64:buf.toString('base64'), mimeType:'image/jpeg' }, 240000);
  const raw = r && r.text ? String(r.text) : '';
  try { const m = raw.match(/\{[\s\S]*\}/); const j = JSON.parse(m?m[0]:raw);
    return Array.isArray(j.entries) ? j.entries.filter(e=>e&&e.code&&e.qty!==undefined).slice(0,500) : [];
  } catch { console.log('Entry extract parse fail:', raw.slice(0,200)); return []; }
}
// AI-driven column mapping: Gemini nije Excel-er header+sample row ar
// chhobi theke paoa code dekhe siddhanto ney konta item-code column,
// konta-te physical qty bosbe. Hard-coded rule shudhu fallback.
async function aiColumnMapping(excelPath, entries){
  const insp = await docWorker({ job:'excel_inspect', excelPath });
  if (!insp || !insp.rows) return null;
  const prompt =
    'Tumi ekjon buddhiman AI assistant. Ekta Excel stock file-e haate-lekha '+
    'physical quantity bosate hobe. Niche file-er prothom koyek row (header shoho) '+
    'ar chhobi theke paoa code+qty deya ache. Nijer buddhi diye bujhe siddhanto nao:\n'+
    '1) headerRow = kon row-te column-er naam ache (1 theke gona)\n'+
    '2) codeCol = kon column-er value-gulo chhobir code-er sathe mile (item identifier; '+
    'organization/branch code na — sample value code-er sathe miliye dekho, code sesh 5 digit-o hote pare)\n'+
    '3) qtyCol = kon column-e physical quantity bosbe (physical/PHY jatiyo khali column; '+
    'na thakle maxCol+1)\n'+
    'Sudhu ei JSON dao, ar kichu na: {"headerRow":1,"codeCol":3,"qtyCol":7,"karon":"chhoto karon"}\n'+
    'Excel rows (prothom row theke): '+JSON.stringify(insp.rows)+'\n'+
    'maxCol: '+insp.maxCol+'\n'+
    'Chhobir code+qty: '+JSON.stringify(entries.slice(0,50));
  const r = await geminiHelper({ prompt, model:'gemini-3.5-flash-lite' }, 60000);
  const raw = r && r.text ? String(r.text) : '';
  try { const mm = raw.match(/\{[\s\S]*\}/); const j = JSON.parse(mm?mm[0]:raw);
    if (j.codeCol && j.qtyCol) { console.log('AI column mapping:', JSON.stringify(j)); return j; }
  } catch { console.log('AI mapping parse fail:', raw.slice(0,200)); }
  return null;
}
async function doExcelPhysical(jid, sess){
  await sock.sendMessage(jid,{text:'কাজটা শুরু করলাম — ছবি থেকে code আর physical quantity পড়ে Excel-এ মিলিয়ে বসাচ্ছি, একটু সময় দিন। 🙂\nMD ASS'});
  let entries = [];
  for (const p of sess.photos) entries = entries.concat(await extractEntriesFromPhoto(p));
  if (!entries.length) {
    await sock.sendMessage(jid,{text:'ছবি থেকে code/quantity ঠিকমতো পড়তে পারলাম না। ছবিটা আরেকটু পরিষ্কার করে, আলোতে তুলে আবার পাঠান — আমি আছি। 🙂\nMD ASS'});
    return true;
  }
  const outName = 'Completed-'+safeName(sess.excel.name.replace(/\.(xlsx|xls)$/i,'')+'.xlsx');
  const outPath = path.join(path.dirname(sess.excel.path), Date.now()+'-'+outName);
  const mapping = await aiColumnMapping(sess.excel.path, entries).catch(()=>null);
  let res = await docWorker({ job:'excel_fill', excelPath:sess.excel.path, entries, outPath, mapping });
  if (res && !res.error && mapping && res.filled === 0) {
    // AI mapping-e kichu na mille rule-fallback diye abar chesta
    console.log('AI mapping-e filled 0, rule fallback chesta');
    const res2 = await docWorker({ job:'excel_fill', excelPath:sess.excel.path, entries, outPath });
    if (res2 && !res2.error && res2.filled > 0) res = res2;
  }
  console.log('Excel mapping source:', res && res.mappingSource, 'verified:', res && res.verified, '/', res && res.filled);
  if (!res || res.error) {
    console.log('Excel fill fail:', res && res.error);
    await sock.sendMessage(jid,{text:'Excel-টা নিয়ে কাজ করতে গিয়ে আটকে গেলাম। File-টা .xlsx করে আবার পাঠান, আমি আবার চেষ্টা করছি। 🙂\nMD ASS'});
    return true;
  }
  const note = 'হয়ে গেছে ✅ ছবি থেকে '+entries.length+'টা code পেয়েছি, তার মধ্যে '+res.filled+'টা Excel-এ মিলিয়ে Physical Stock বসিয়ে দিয়েছি (সবুজ mark)।' +
    ((res.unmatched.length||res.ambiguous.length) ? ' '+(res.unmatched.length+res.ambiguous.length)+'টা মেলেনি — সেগুলো লাল mark করে "Mileni (Check)" sheet-এ রেখে দিয়েছি, একটু check করে নেবেন।' : ' সবগুলোই মিলেছে।');
  if (res.filled < entries.length) enqueueMuseJob(jid,'excel-verify','Excel PHY fill verify/fix: filled '+res.filled+'/'+entries.length, [sess.excel.path, ...sess.photos], {entries, filled:res.filled});
  await sock.sendMessage(jid,{ document:fs.readFileSync(outPath), fileName:outName,
    mimetype:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', caption:note+'\nMD ASS' });
  console.log('Excel completed pathano:', jid, 'filled', res.filled, 'unmatched', res.unmatched.length);
  return true;
}
async function doDocEdit(jid, sess, instruction){
  const doc = sess.docs[sess.docs.length-1];
  if (!doc) return false;
  await sock.sendMessage(jid,{text:'File-টা পড়ে আপনার বলা মতো edit করছি, একটু সময় দিন। 🙂\nMD ASS'});
  let edited = null;
  if (/pdf/i.test(doc.mime) || /\.pdf$/i.test(doc.name)) {
    const buf = fs.readFileSync(doc.path);
    const r = await geminiHelper({ prompt:'Ei PDF-ta pore niche instruction onujayi edit kore puro notun lekha dao. Sudhu edited lekha dao, byakkha na.\nInstruction: '+instruction.slice(0,1000),
      mediaBase64:buf.toString('base64'), mimeType:'application/pdf', model:'gemini-3.8-flash' }, 240000);
    edited = r && r.text;
  } else {
    const t = await docWorker({ job:'docx_text', path:doc.path });
    if (t && t.text) {
      const r = await geminiHelper({ prompt:'Nicher lekha-ta instruction onujayi edit kore puro notun lekha dao. Sudhu edited lekha dao.\nInstruction: '+instruction.slice(0,1000)+'\n\nLekha:\n'+t.text.slice(0,20000) }, 90000);
      edited = r && r.text;
    }
  }
  if (!edited) {
    await sock.sendMessage(jid,{text:'File-টা ঠিকমতো পড়তে পারলাম না। আবার পাঠান, আমি আবার চেষ্টা করছি। 🙂\nMD ASS'});
    return true;
  }
  const base = safeName(doc.name.replace(/\.[^.]+$/,''));
  const outPath = path.join(path.dirname(doc.path), Date.now()+'-Edited-'+base+'.docx');
  const mk = await docWorker({ job:'make_docx', text:edited, outPath });
  if (!mk || mk.error) { await sock.sendMessage(jid,{text:'Edit করা file বানাতে আটকে গেলাম, আবার চেষ্টা করুন। 🙂\nMD ASS'}); return true; }
  await sock.sendMessage(jid,{ document:fs.readFileSync(outPath), fileName:'Edited-'+base+'.docx',
    mimetype:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    caption:'Edit হয়ে গেছে ✅ আপনার বলা মতো করে দিয়েছি, একটু দেখে নেবেন।\nMD ASS' });
  console.log('Doc edit pathano:', jid);
  return true;
}
// Batch-e document/photo/instruction ele kajer poth; true hole normal reply lagbe na
async function handleWork(jid, items, combinedText){
  if (!isWorkAllowed(jid)) {
    // Onno karo document/boro kaj: queue na — holding/normal reply.
    const hasDoc = items.some(it => it.c.kind === 'document');
    const wantsBigWork = /muse|মিউজ/i.test(combinedText||'') || WORK_RE.test(combinedText||'');
    const hasMedia = items.some(it => ['document','image'].includes(it.c.kind));
    if (hasDoc || (wantsBigWork && hasMedia)) {
      try{ await sock.sendMessage(jid,{text:HOLDING_REPLY+'\nMD ASS'}); }catch(e){ console.log('Work holding fail:', e.message); }
      console.log('Document work blocked (allowlist-e nai):', '…'+fullKey(jid).slice(-4));
      return true;
    }
    return false; // chhobi/text-er normal reply cholbe
  }
  const sess = sessionOf(jid);
  let gotDoc = false, gotPhoto = false;
  for (const it of items) {
    if (it.c.kind === 'document') {
      const f = await downloadToFile(it, jid);
      if (!f) { await sock.sendMessage(jid,{text:'File-টা নামাতে পারলাম না, হয়তো বড় হয়ে গেছে। ছোট করে আবার পাঠান। 🙂\nMD ASS'}); return true; }
      gotDoc = true;
      if (/spreadsheet|excel|\.xlsx?$/i.test(f.mime+' '+f.name)) sess.excel = f;
      else sess.docs.push(f);
      console.log('Document peyechi:', jid, f.name, f.bytes);
    }
    if (it.c.kind === 'image') {
      const f = await downloadToFile({ m:it.m, c:{...it.c, fileName:'photo-'+Date.now()+'.jpg'} }, jid);
      if (f) { sess.photos.push(f.path); sess.photos = sess.photos.slice(-20); gotPhoto = true; }
    }
  }
  const wantsWork = WORK_RE.test(combinedText||'');
  if (/muse|মিউজ/i.test(combinedText||'') && (sess.excel || sess.docs.length || sess.photos.length)) {
    const files=[sess.excel&&sess.excel.path, ...sess.docs.map(d=>d.path), ...sess.photos].filter(Boolean);
    const job=enqueueMuseJob(jid,'complex',combinedText,files,{});
    await sock.sendMessage(jid,{text:(job?'কাজটা MD Assistant-এর বড় কাজের লাইনে দিলাম ✅ একটু সময় দিন, check করে ঠিক file-টাই ফেরত পাঠাচ্ছি।':'কাজটা লাইনে দিতে আটকে গেলাম, আবার পাঠান।')+'\nMD ASS'});
    return true;
  }
  // Murad order 2026-12-17: Excel/PDF kaj Gemini korbe na — sudhu
  // chhobi+file Muse queue-te pathabe, Muse nije kaj kore ferot pathabe.
  if (sess.excel && sess.photos.length && wantsWork) {
    const files=[sess.excel.path, ...sess.photos];
    const job=enqueueMuseJob(jid,'excel-phy',combinedText,files,{excelName:sess.excel.name,photoCount:sess.photos.length});
    sess.excel=null; sess.photos=[];
    await sock.sendMessage(jid,{text:(job?'Excel আর ছবি MD Assistant-এর কাছে পৌঁছে দিলাম ✅ নিজে check করে completed file ফেরত পাঠাচ্ছি, একটু সময় দিন।':'কাজটা পৌঁছে দিতে আটকে গেলাম, আবার পাঠান।')+'\nMD ASS'});
    return true;
  }
  if (sess.docs.length && wantsWork) {
    const files=[...sess.docs.map(d=>d.path), ...sess.photos];
    const job=enqueueMuseJob(jid,'doc-edit',combinedText,files,{docNames:sess.docs.map(d=>d.name)});
    sess.docs=[]; sess.photos=[];
    await sock.sendMessage(jid,{text:(job?'File-টা MD Assistant-এর কাছে পৌঁছে দিলাম ✅ নিজে check করে ঠিক file-টাই ফেরত পাঠাচ্ছি, একটু সময় দিন।':'কাজটা পৌঁছে দিতে আটকে গেলাম, আবার পাঠান।')+'\nMD ASS'});
    return true;
  }
  if (sess.excel && wantsWork && !gotDoc) {
    const job=enqueueMuseJob(jid,'excel',combinedText,[sess.excel.path,...sess.photos],{excelName:sess.excel.name});
    sess.excel=null; sess.photos=[];
    await sock.sendMessage(jid,{text:(job?'Excel-টা MD Assistant-এর কাছে পৌঁছে দিলাম ✅ check করে ফেরত পাঠাচ্ছি।':'কাজটা পৌঁছে দিতে আটকে গেলাম, আবার পাঠান।')+'\nMD ASS'});
    return true;
  }
  if (gotDoc && !combinedText.trim()) {
    const what = sess.excel ? 'Excel file-টা পেয়েছি ✅ এখন physical quantity-র ছবিগুলো পাঠান, তারপর বলুন "physical stock বসিয়ে দাও" — আমি মিলিয়ে completed file ফেরত দেবো।'
      : 'File-টা পেয়েছি ✅ এখন বলুন এটায় কী করতে হবে — edit, summary, নাকি অন্য কিছু?';
    await sock.sendMessage(jid,{text:what+'\nMD ASS'});
    return true;
  }
  if (gotPhoto && sess.excel && !combinedText.trim()) {
    await sock.sendMessage(jid,{text:'ছবি পেয়েছি ✅ আর ছবি থাকলে পাঠান, শেষ হলে বলুন "physical stock বসিয়ে দাও"।\nMD ASS'});
    return true;
  }
  return false;
}


// ---- Last image context (2026-12-16): chhobir songkhya mone rakha ----
const SUM_RE = /jog|যোগ|sum|total|মোট|কতো হয়|কত হয়|koto hoy/i;
async function extractImageNumbers(buf, mime){
  const prompt='Ei chhobite kagojer opor garo kalo kali diye haate lekha songkhya ache. '+
    'Pichoner page theke ulto hoye dekha halka abcha lekha (bleed-through) puropuri ignore koro. '+
    'Prottek row-te baam diker code ar daan diker boro songkhya attobiswas niye poro. '+
    'Sudhu ei JSON dao, ar kichu na: {"rows":[{"left":"14811","right":847000}],"numbers":[847000]}. '+
    'rows-e prottek line, numbers-e daan diker sob songkhya. Garo lekha pora gele obosshoi dao, osposhto bolbe na.';
  const r=await geminiHelper({prompt,mediaBase64:buf.toString('base64'),mimeType:mime||'image/jpeg'},240000);
  const raw=r&&r.text?String(r.text):'';
  try{const m=raw.match(/\{[\s\S]*\}/);const j=JSON.parse(m?m[0]:raw);
    const rows=Array.isArray(j.rows)?j.rows.filter(x=>x&&x.right!==undefined).map(x=>({left:String(x.left||''),right:Number(String(x.right).replace(/[^0-9.]/g,''))})).filter(x=>isFinite(x.right)):[];
    let numbers=Array.isArray(j.numbers)?j.numbers.map(x=>Number(String(x).replace(/[^0-9.]/g,''))).filter(isFinite):[];
    if(!numbers.length&&rows.length)numbers=rows.map(x=>x.right);
    return {rows,numbers};
  }catch{console.log('Image number extract parse fail:',raw.slice(0,200));return {rows:[],numbers:[]};}
}
function sumReplyText(info){
  const nums=info.numbers||[]; const sum=nums.reduce((a,b)=>a+b,0);
  const lines=(info.rows&&info.rows.length)?info.rows.map(r=>(r.left?r.left+' — ':'')+r.right.toLocaleString('en-IN')).join('\n')+'\n':'';
  return 'ছবির ডান সাইডের সংখ্যাগুলো:\n'+lines+'যোগফল: '+nums.map(n=>n.toLocaleString('en-IN')).join(' + ')+' = '+sum.toLocaleString('en-IN')+' 🙂';
}
function rememberImage(jid, caption, info, analysis){
  const hk=fullKey(jid);
  phase1.lastImage[hk]={at:new Date().toISOString(),caption:String(caption||'').slice(0,300),
    rows:info.rows||[],numbers:info.numbers||[],analysis:String(analysis||'').slice(0,600)};
  savePhase1();
}
function lastImageContext(jid){
  const li=phase1.lastImage[fullKey(jid)];
  if(!li) return '';
  return '\nSesh chhobir tothyo (follow-up proshne eta use koro, chhobi abar chaibe na): caption: '+(li.caption||'')+
    '; rows: '+JSON.stringify(li.rows||[])+'; daan diker songkhya: '+JSON.stringify(li.numbers||[])+
    (li.analysis?'; analysis: '+li.analysis:'');
}

async function processBatch(jid, items){
  const senderName=(items.find(it=>it.name)||{}).name||'';
  const today=new Date().toDateString();
  if(today!==aiDay){aiDay=today;aiCountToday=0;}
  const {texts,combinedText,lastMedia,unsupported}=combineItems(items);
  const wantVoice = items.some(it=>it.c.kind==='audio') || WANTS_VOICE_RE.test(combinedText);
  const speakOf = (t)=> wantVoice ? t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu,'').slice(0,600) : null;
  for(const it of items) phase1Note(jid, it.c.kind==='text'?it.c.text:(it.c.caption||''));
  const facts=await kbSheetFacts(combinedText,!!lastMedia);
  const history=((phase1.history[fullKey(jid)]||[]).map(h=>'Customer: '+h.u+'\nAI: '+h.a).join('\n'))+lastImageContext(jid);
  // Document worker: file/photo/instruction ele kaj kore file ferot
  try { if (await handleWork(jid, items, combinedText)) { aiCountToday++; logConversation(jid,senderName,combinedText||'(file/photo)','(document work)',{}); return; } }
  catch(e){ console.log('Work handle fail:', e.message); }

  // Follow-up jog: sesh chhobir songkhya theke shoja hisab, defer na
  if(!lastMedia && SUM_RE.test(combinedText)){
    const li=phase1.lastImage[fullKey(jid)];
    if(li && li.numbers && li.numbers.length){
      aiCountToday++;
      const t=sumReplyText(li);
      await sock.sendPresenceUpdate('composing',jid).catch(()=>{});
      await sendReplyWithVoice(jid,{text:t,speak:speakOf(t)});
      logConversation(jid,senderName,combinedText,t,{});
      console.log('Follow-up sum reply (last image):',jid,li.numbers);
      return;
    }
  }
  // Identity proshne AI-r opekkha na — shora-shori porishkar uttor + handoff note
  if(IDENTITY_RE.test(combinedText)){
    phase1.handoffs.unshift({sender:'…'+jid.split('@')[0].slice(-4),text:combinedText.slice(0,200),at:new Date().toISOString(),summary:'Murad-ke chaiche — Murad nije reply dao'});
    phase1.handoffs=phase1.handoffs.slice(0,100); savePhase1();
    aiCountToday++;
    await sock.sendPresenceUpdate('composing',jid).catch(()=>{});
    await sendReplyWithVoice(jid,{text:IDENTITY_REPLY,speak:speakOf(IDENTITY_REPLY)});
    logConversation(jid,senderName,combinedText,IDENTITY_REPLY,{handoff:true});
    console.log('Identity reply pathano:',jid,'('+aiCountToday+'/'+AI_DAILY_CAP+')');
    return;
  }
  if(aiCountToday>=AI_DAILY_CAP){ await sendHoldingOnce(jid); return; }
  aiCountToday++;
  let reply=null;
  try{
    if(lastMedia){
      const c=lastMedia.c, m=lastMedia.m;
      const limit=MEDIA_LIMITS[c.kind];
      const mimes=c.kind==='image'?IMAGE_MIMES:c.kind==='video'?VIDEO_MIMES:AUDIO_MIMES;
      let mime=c.mime;
      if(mime==='image/jpg')mime='image/jpeg';
      if(mime==='video/mov')mime='video/quicktime';
      if(!mime)mime=c.kind==='image'?'image/jpeg':c.kind==='video'?'video/mp4':'audio/ogg';
      if(c.declaredBytes>limit) reply={text:FALLBACK[c.kind+'Big'],speak:speakOf(FALLBACK[c.kind+'Big'])};
      else if(!mimes.includes(mime)) reply={text:FALLBACK[c.kind+'Fail'],speak:speakOf(FALLBACK[c.kind+'Fail'])};
      else{
        const buf=await downloadMediaMessage(m,'buffer',{},{logger:pino({level:'silent'}),reuploadRequest:sock.updateMediaMessage}).catch(e=>{console.log('Media download fail:',c.kind,e.message);return null;});
        if(!buf||!buf.length) reply={text:FALLBACK[c.kind+'Fail'],speak:speakOf(FALLBACK[c.kind+'Fail'])};
        else if(buf.length>limit) reply={text:FALLBACK[c.kind+'Big'],speak:speakOf(FALLBACK[c.kind+'Big'])};
        else{
          if(c.kind==='image'){
            saveLastImageFile(jid, buf, mime); // 15 min disk-e, follow-up-er jonno
            // Prottek chhobite alada number-extract Gemini call
            // mane double deri. Shudhu jog/songkhya/code chailei extract.
            const needNumbers = SUM_RE.test(combinedText) || /সংখ্যা|songkhya|code|কোড|physical|quantity|হিসাব|hisab/i.test(combinedText);
            const info = needNumbers ? await extractImageNumbers(buf,mime) : {rows:[],numbers:[]};
            if(info.numbers.length) rememberImage(jid,combinedText,info,'');
            if(info.numbers.length && SUM_RE.test(combinedText)){
              const t=sumReplyText(info); reply={text:t,speak:speakOf(t)};
              rememberImage(jid,combinedText,info,t);
            } else {
              reply=await aiReplyRich(c.kind,'',combinedText,buf,mime,wantVoice,facts,history);
              rememberImage(jid,combinedText,info,reply?reply.text:'');
            }
          } else {
            reply=await aiReplyRich(c.kind,'',combinedText,buf,mime,wantVoice,facts,history);
          }
          if(!reply) reply={text:FALLBACK[c.kind+'Fail'],speak:speakOf(FALLBACK[c.kind+'Fail'])};
        }
      }
    } else if(texts.length){
      // Chhobi-somporkito follow-up: sesh chhobi (15 min-er modhye hole)
      // abar Gemini-te pathiye uttor — sudhu mone rakha tothyo na.
      const lastImg = IMAGE_FOLLOWUP_RE.test(combinedText) ? loadLastImageFile(jid) : null;
      if (lastImg) {
        console.log('Follow-up-e sesh chhobi abar Gemini-te gelo:', '…'+fullKey(jid).slice(-4));
        reply=await aiReplyRich('image','',combinedText,lastImg.buf,lastImg.mime,wantVoice,facts,history);
      } else {
        reply=await aiReplyRich('text',combinedText,'',null,null,wantVoice,facts,history);
      }
      if(!reply) reply={text:FALLBACK.textFail,speak:speakOf(FALLBACK.textFail)};
    } else if(unsupported){
      reply={text:FALLBACK.unsupported,speak:speakOf(FALLBACK.unsupported)};
    } else reply={text:FALLBACK.textFail,speak:speakOf(FALLBACK.textFail)};
  }catch(e){
    console.log('AI reply fail:',e.message);
    const fb=lastMedia?FALLBACK[lastMedia.c.kind+'Fail']:FALLBACK.textFail; reply={text:fb,speak:speakOf(fb)};
  }
  if(RUDE_RE.test(reply.text||'')){console.log('Rude tone dhora porlo, misti uttor gelo:',jid);reply={text:SWEET_FALLBACK,speak:speakOf(SWEET_FALLBACK)};}
  try{
    await sock.sendPresenceUpdate('composing',jid).catch(()=>{});
    await new Promise(r=>setTimeout(r,400));
    await sendReplyWithVoice(jid,reply);
    logConversation(jid,senderName,combinedText||'(voice/photo/video)',reply.text,{lead:LEAD_RE.test(combinedText||''),handoff:ANGRY_RE.test(combinedText||'')});
    console.log('AI reply pathano:',jid,'batch',items.length,'('+aiCountToday+'/'+AI_DAILY_CAP+' ajke)');
  }catch(e){ console.log('Reply pathano fail:',jid,e.message); }
}
function enqueue(jid,item){
  let q=queues.get(jid);
  if(!q){q={items:[],timer:null,firstAt:Date.now(),busy:false};queues.set(jid,q);}
  if(!q.items.length && !q.busy) q.firstAt=Date.now();
  item.at = item.at || Date.now();
  if(!item.flushOnly){ q.items.push(item); if(!item.restored) pendingAdd(jid,item); }
  const run=async()=>{
    q.timer=null;
    if(q.busy) return; // busy sesh hole abar schedule hobe
    // PRESENCE PAUSE: Murad active thakle opekkha; Murad nije oi chat-e
    // reply diye dile batil; pause seshe Murad na bolle AI-i uttor dibe.
    const pauseInfo = aiPaused(jid);
    if (pauseInfo.paused && q.items.length) {
      const firstAt = q.items[0].at || q.firstAt;
      const muradMsgAt = presenceState.lastMuradMsgAt[jid] || 0;
      if (muradMsgAt > firstAt) {
        const dropped = q.items.splice(0,q.items.length);
        recordSkipped(jid, (dropped[0].c.text||dropped[0].c.caption||''), 'murad-nije-reply-diyeche');
        console.log('AI reply batil — Murad nije reply diyeche:', jid);
        return;
      }
      if (Date.now() - firstAt > 45*60000) {
        const dropped = q.items.splice(0,q.items.length);
        recordSkipped(jid, (dropped[0].c.text||dropped[0].c.caption||''), 'pause-45min-'+pauseInfo.reason);
        console.log('AI reply batil — 45min pause ('+pauseInfo.reason+'):', jid);
        return;
      }
      console.log('AI pause ('+pauseInfo.reason+'), queue opekkha:', jid);
      q.timer=setTimeout(run, 2000);
      return;
    }
    const items=q.items.splice(0,q.items.length);
    if(!items.length) return;
    pendingClear(jid, Math.max(...items.map(i=>i.at||0)));
    q.busy=true;
    try{ await processBatch(jid,items); }
    catch(e){ console.log('Batch fail, holding:',jid,e.message); await sendHoldingOnce(jid); }
    q.busy=false;
    if(q.items.length){ q.firstAt=Date.now(); q.timer=setTimeout(run,BATCH_MS); }
  };
  if(q.timer) clearTimeout(q.timer);
  if(!q.busy){
    const waited=Date.now()-q.firstAt;
    q.timer=setTimeout(run, Math.max(500, Math.min(BATCH_MS, BATCH_MAX_MS-waited)));
  }
  console.log('Queue-te joma:',jid,'ekhon',q.items.length,'ta');
}

let ownPresenceTimer = null;
function subscribeOwnPresence(){
  if (!sock || status !== 'connected') return;
  for (const jid of ownJids()) {
    sock.presenceSubscribe(jid)
      .then(()=>console.log('Nijer presence subscribe:', jid))
      .catch(e=>console.log('Presence subscribe fail:', jid, e.message));
  }
  if (!ownPresenceTimer) {
    ownPresenceTimer = setInterval(()=>{ if (status==='connected') subscribeOwnPresence(); }, 60000);
    if (ownPresenceTimer.unref) ownPresenceTimer.unref();
  }
}
async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth'));
  console.log('Connect chesta shuru:', new Date().toISOString());
  const FALLBACK_VERSION = [2, 3000, 1058448691];
  const { version } = await Promise.race([
    fetchLatestBaileysVersion().catch(() => ({ version: FALLBACK_VERSION })),
    new Promise(r => setTimeout(() => r({ version: FALLBACK_VERSION }), 8000)),
  ]);
  let agent;
  const proxyUrl = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (proxyUrl) { try { agent = new (require('https-proxy-agent').HttpsProxyAgent)(proxyUrl); } catch {} }
  sock = makeWASocket({
    version,
    auth: state,
    agent,
    fetchAgent: agent,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    maxMsgRetryCount: 2,
    retryRequestDelayMs: 2000,
  });
  // AI-r pathano message chinnito rakho, jate Murad-er nijer message
  // theke alada kora jay. Pause thakle customer-ke AI send block hobe
  // (generation cholakale Murad active holeo reply jabe na).
  const origSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    const isSelf = isSelfChatJid(jid);
    if (!sendBypass && !isSelf) {
      const pi = aiPaused(jid);
      if (pi.paused) {
        console.log('AI send block (pause: '+pi.reason+'):', jid);
        const err = new Error('AI_PAUSED:'+pi.reason); err.code = 'AI_PAUSED'; throw err;
      }
    }
    const r = await origSendMessage(jid, content, options);
    lastAiSendAt = Date.now();
    if (r && r.key && r.key.id) {
      aiSentIds.set(r.key.id, Date.now());
      if (aiSentIds.size > 500) { const cut = Date.now()-3600000; for (const [k,v] of aiSentIds) if (v<cut) aiSentIds.delete(k); }
    }
    return r;
  };
  const origSendPresence = sock.sendPresenceUpdate.bind(sock);
  sock.sendPresenceUpdate = async (...args) => { lastAiPresenceAt = Date.now(); return origSendPresence(...args); };
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      status = 'qr';
      await QRCode.toFile(path.join(__dirname, 'qr.png'), qr, { width: 640, margin: 2 });
      console.log('QR ready: qr.png — Murad scan koro (WhatsApp > Linked devices > Link a device)');
    }
    if (connection === 'open') {
      status = 'connected'; reconnectAttempts = 0;
      myNumber = sock.user?.id?.split(':')[0] || null;
      console.log('Connected:', myNumber); healthLog('connected');
      // Nijer presence subscribe: phone + LID dui thikanai, jate
      // available/unavailable/lastSeen signal jekono pothe ele dhora pore.
      subscribeOwnPresence();
      setTimeout(()=>{ try{restorePending();}catch(e){console.log('Pending restore fail:',e.message);} },1500);
      try { fs.unlinkSync(path.join(__dirname, 'qr.png')); } catch {}
    }
    if (connection === 'close') {
      status = 'disconnected';
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('Disconnected, code:', code, 'karon:', lastDisconnect?.error?.message || '');
      try { sock.ev.removeAllListeners(); } catch {}
      if (code === DisconnectReason.loggedOut || code === 401 || code === 403) {
        console.log(code===403?'403 forbidden — auto-reconnect bondho, number-er nirapottar jonno. Pairing code diye abar link korte hobe.':'Logged out — pairing code diye abar link korte hobe.');
        process.exit(42); // supervisor-o thambe, spam reconnect hobe na
      }
      healthLog('disconnected-'+code);
      const delay = code === 515 ? 2000 : RECONNECT_DELAYS[Math.min(reconnectAttempts++, RECONNECT_DELAYS.length-1)];
      console.log('Reconnect chesta', reconnectAttempts, delay/1000, 'second pore');
      setTimeout(() => connect().catch(e => console.log('Reconnect fail:', e.message)), delay);
    }
  });
  // Murad-er nijer presence: phone-e online/composing hole global pause.
  // AI-r nijer composing presence-e self-pause rodhe 30s guard.
  sock.ev.on('presence.update', ({ id, presences }) => {
    try {
      const ownIds = ownJids();
      for (const [participant, data] of Object.entries(presences||{})) {
        const isOwn = ownIds.includes(normalizeJid(participant)) ||
          (ownIds.includes(normalizeJid(id)) && normalizeJid(participant) === normalizeJid(id));
        if (!isOwn) continue;
        handleOwnPresence(data && data.lastKnownPresence, data && data.lastSeen, participant);
      }
    } catch(e){ console.log('Presence handle fail:', e.message); }
  });
  // Murad message porle: read-self receipt / status READ -> oi chat pause
  sock.ev.on('message-receipt.update', (updates) => {
    try {
      for (const u of updates||[]) {
        const key = u.key||{}, receipt = u.receipt||{};
        if (!key.fromMe && key.remoteJid && (receipt.readTimestamp || receipt.playedTimestamp)) {
          noteMuradActivity('murad-message-poreche', key.remoteJid, 120, 60);
        }
      }
    } catch(e){ console.log('Receipt handle fail:', e.message); }
  });
  sock.ev.on('messages.update', (updates) => {
    try {
      for (const u of updates||[]) {
        const key = u.key||{}, statusVal = u.update && u.update.status;
        if (!key.fromMe && key.remoteJid && Number(statusVal) >= 4) {
          noteMuradActivity('murad-message-poreche', key.remoteJid, 120, 60);
        }
      }
    } catch(e){ console.log('Message update handle fail:', e.message); }
  });
  // Chat unread 0 hoye gele Murad khule poreche (AI reply-r porer ta bad)
  sock.ev.on('chats.update', (updates) => {
    try {
      for (const u of updates||[]) {
        if (u && u.id && u.unreadCount === 0 && !String(u.id).endsWith('@g.us')) {
          const incAt = lastIncomingAt.get(u.id) || 0;
          if (incAt && Date.now()-incAt < 10*60000 && Date.now()-lastAiSendAt > 60000) {
            noteMuradActivity('murad-chat-khuleche', u.id, 120, 60);
          }
        }
      }
    } catch(e){ console.log('Chat update handle fail:', e.message); }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    for (const m of messages) {
      if (!m.message) continue;
      const msgTs = Number(m.messageTimestamp || 0) * 1000;
      const isRecent = !msgTs || Date.now() - msgTs < 5*60000;
      if (m.key.fromMe) {
        if (aiSentIds.has(m.key.id)) continue; // AI-r nijer pathano
        const selfContent = normalizeMessageContent(m.message)||{};
        const selfText = selfContent.conversation || selfContent.extendedTextMessage?.text || selfContent.imageMessage?.caption || selfContent.videoMessage?.caption || selfContent.documentMessage?.caption || '';
        const isSelfChat = isSelfChatJid(m.key.remoteJid);
        if (isSelfChat) {
          console.log('Self-chat message peyechi:', m.key.remoteJid, selfText.slice(0,200));
          if (!isRecent) continue;
          if (REPORT_RE.test(selfText)) {
            console.log('Murad report chaiche, summary pathacchi');
            sendSummaryToMurad(24).catch(e=>console.log('Summary fail:',e.message));
            continue;
          }
          const cmd = parseAiCommand(selfText);
          if (cmd) { handleAiCommand(cmd, m.key.remoteJid).catch(e=>console.log('AI command fail:',e.message)); continue; }
          if (/^(help|menu|command|সাহায্য)$/i.test(selfText.trim())) { sendSelf('🤖 '+HELP_TEXT).catch(e=>console.log('Help fail:',e.message)); continue; }
          if (/^kaj\s*status$/i.test(selfText.trim())) {
            const jobs=pendingMuseJobs();
            sendSelf('🤖 Boss, Muse queue-te baki kaj: '+jobs.length+' ta'+(jobs.length?' ('+jobs.map(j=>j.kind).join(', ')+') — hoye gelei file/message chole asbe.':' — sob kaj sesh, queue khali. ✅')).catch(e=>console.log('Kaj status fail:',e.message));
            continue;
          }
          if (/^reminder\s*(list|dekhao)?$/i.test(selfText.trim())) {
            sendSelf('🤖 Boss, reminder: '+(reminders.length?reminders.map(r=>'• '+new Date(r.at).toLocaleString('en-GB',{timeZone:'Asia/Dhaka',hour12:true})+' — '+r.text).join('\n'):'ektao nai. Likho: remind 10 minute por <kaj>')).catch(e=>console.log('Reminder list fail:',e.message));
            continue;
          }
          if (/^reminder\s*cancel$/i.test(selfText.trim())) {
            const n=reminders.length; reminders=[]; saveReminders();
            sendSelf('🤖 Boss, '+n+' ta reminder cancel kore dilam.').catch(e=>console.log('Reminder cancel fail:',e.message));
            continue;
          }
          const rem = parseReminder(selfText);
          if (rem) {
            reminders.push(rem); saveReminders();
            sendSelf('🤖 Boss, thik ache — '+rem.label+' por mone koriye dibo: '+rem.text).catch(e=>console.log('Reminder set fail:',e.message));
            continue;
          }
          // Self-chat-e onno lekha/file/voice: Murad-er nirdesh hisebe AI uttor dibe
          const c = classifyMessage(m);
          if (c.kind !== 'ignore') enqueue(m.key.remoteJid, { m, c, name:'Murad' });
          continue;
        }
        // Murad nije kono chat-e message pathalo (AI-r pathano na hole):
        // fallback: oi chat 3min + sob chat 90sec pause; lastSeen ele sathe sathe clear.
        if (!isSelfChat && isRecent && m.key.remoteJid && !aiSentIds.has(m.key.id)) {
          presenceState.lastMuradMsgAt[m.key.remoteJid] = Date.now();
          noteMuradActivity('murad-nije-message', m.key.remoteJid, 180, 90);
        }
        continue;
      }
      if (type !== 'notify') continue;
      const jid = m.key.remoteJid;
      if (!jid || jid === 'status@broadcast' ||
          jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) continue;
      if (jid.endsWith('@g.us')) {
        // Group-e shudhu Murad-ke mention dilei AI reply dibe, emnite chup.
        const gc = normalizeMessageContent(m.message)||{};
        const ctx = (gc.extendedTextMessage&&gc.extendedTextMessage.contextInfo)||{};
        const mentioned = (ctx.mentionedJid||[]).map(normalizeJid);
        const gtext = gc.conversation || (gc.extendedTextMessage&&gc.extendedTextMessage.text) || '';
        const isMention = mentioned.some(x=>ownJids().includes(x)) || (myNumber && gtext.includes('@'+myNumber));
        if (!isMention || !AI_REPLY) continue;
        const c = classifyMessage(m);
        if (c.kind === 'ignore') continue;
        if (c.kind === 'text') c.text = c.text.replace(new RegExp('@'+myNumber,'g'),'').trim() || 'Assalamu alaikum';
        console.log('Group mention reply:', jid, (c.text||c.caption||'').slice(0,150));
        enqueue(jid, { m, c, name: m.pushName || '' });
        continue;
      }
      lastIncomingAt.set(jid, Date.now());
      const c = classifyMessage(m);
      if (c.kind === 'ignore') continue;
      const logText = c.kind === 'text' ? c.text : (c.caption || '');
      console.log('Incoming:', jid, '[' + c.kind + ']', logText.slice(0, 200));
      fs.appendFileSync(path.join(__dirname, 'incoming.log'),
        JSON.stringify({ at: new Date().toISOString(), jid, text: logText,
          voice: c.kind === 'audio', kind: c.kind }) + '\n');
      if (!AI_REPLY) continue;
      const sender = jid.split('@')[0];
      const allowed = !AI_ALLOWLIST.length || AI_ALLOWLIST.includes(sender);
      if (!allowed) { await sendHoldingOnce(jid); continue; }
      enqueue(jid, { m, c, name: m.pushName || '' });
    }
  });
}

const app = express();
app.use(express.json({ limit: '5mb' }));
function auth(req, res, next) {
  if (!API_KEY || API_KEY.startsWith('PLACEHOLDER')) return res.status(500).json({ error: '.env-e API_KEY bosao' });
  if (req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ error: 'API key vul' });
  next();
}
const jidOf = (n) => String(n).replace(/[^0-9]/g, '') + '@s.whatsapp.net';

app.post('/pairing-code', auth, async (req, res) => {
  const number = String((req.body||{}).number||'').replace(/[^0-9]/g,'');
  if (!number) return res.status(400).json({ error: 'number lagbe' });
  if (status === 'connected') return res.json({ ok:true, alreadyConnected:true });
  try { const code = await sock.requestPairingCode(number); res.json({ ok:true, code }); }
  catch(e){ res.status(500).json({ error: e.message }); }
});
app.get('/status', auth, (req, res) => res.json({ status, number: myNumber, aiReply: AI_REPLY,
  aiMode: presenceState.manualMode, globalPauseUntil: presenceState.globalPauseUntil,
  muradOnline: muradKnownOnline(), muradPresence: presenceState.muradPresence,
  muradPresenceAt: presenceState.muradPresenceAt, muradLastSeenAt: presenceState.muradLastSeenAt,
  lastMuradActivityAt: presenceState.lastMuradActivityAt, lastMuradActivityReason: presenceState.lastMuradActivityReason }));
app.get('/ai-mode', auth, (req, res) => res.json({ mode: presenceState.manualMode, text: aiStatusText() }));
app.post('/ai-mode', auth, async (req, res) => {
  const cmd = parseAiCommand('ai ' + String((req.body||{}).mode||''));
  if (!cmd || cmd==='status') return res.status(400).json({ error: 'mode: off|on|normal|auto' });
  presenceState.manualMode = cmd; savePresence();
  res.json({ ok:true, mode: cmd });
});
app.get('/summary', auth, (req, res) => res.json({ summary: buildSummary(Number(req.query.hours)||24), log:(phase1.log||[]).slice(0,50) }));
app.post('/summary', auth, async (req, res) => {
  const note = await sendSummaryToMurad(Number((req.body||{}).hours)||24);
  if (!note) return res.status(503).json({ error:'WhatsApp connected na' });
  res.json({ ok:true, summary:note });
});
app.post('/send-text', auth, async (req, res) => {
  if (status !== 'connected') return res.status(503).json({ error: 'WhatsApp connected na: ' + status });
  const { number, message } = req.body || {};
  if (!number || !message) return res.status(400).json({ error: 'number + message lagbe' });
  sendBypass++; try{ await sock.sendMessage(jidOf(number), { text: String(message) }); } finally { sendBypass--; }
  res.json({ ok: true });
});
app.post('/send-voice', auth, async (req, res) => {
  if (status !== 'connected') return res.status(503).json({ error: 'WhatsApp connected na: ' + status });
  const { number, audioBase64, audioPath } = req.body || {};
  if (!number || (!audioBase64 && !audioPath)) return res.status(400).json({ error: 'number + audioBase64/audioPath lagbe' });
  const audio = audioBase64 ? Buffer.from(audioBase64, 'base64') : fs.readFileSync(audioPath);
  sendBypass++; try{ await sock.sendMessage(jidOf(number), { audio, mimetype: 'audio/ogg; codecs=opus', ptt: true }); } finally { sendBypass--; }
  res.json({ ok: true });
});

app.post('/send-document', auth, async (req, res) => {
  if (status !== 'connected') return res.status(503).json({ error: 'WhatsApp connected na: ' + status });
  const { number, filePath, fileName, caption, mimetype } = req.body || {};
  if (!number || !filePath || !fs.existsSync(filePath)) return res.status(400).json({ error: 'number + existing filePath lagbe' });
  sendBypass++; try{ await sock.sendMessage(jidOf(number), { document: fs.readFileSync(filePath), fileName: fileName||path.basename(filePath), mimetype: mimetype||'application/octet-stream', caption: caption||'' }); } finally { sendBypass--; }
  res.json({ ok: true });
});
app.get('/muse-queue', auth, (req,res)=>{
  try{ const jobs=fs.readdirSync(MUSE_QUEUE_DIR).filter(d=>fs.existsSync(path.join(MUSE_QUEUE_DIR,d,'job.json'))).map(d=>JSON.parse(fs.readFileSync(path.join(MUSE_QUEUE_DIR,d,'job.json'),'utf8'))).filter(j=>j.status==='pending'); res.json({pending:jobs.length,jobs}); }
  catch(e){ res.json({pending:0,jobs:[]}); }
});

if (require.main === module) {
  loadNoteFile();
  app.listen(PORT, '127.0.0.1', () => console.log('API cholche: http://127.0.0.1:' + PORT));
  connect().catch(e => { console.error('Connect fail:', e.message); process.exit(1); });
}
module.exports = { classifyMessage, parseReminder, HELP_TEXT, pendingMuseJobs, buildPrompt, aiReplyRich, kbSheetFacts, RUDE_RE, wavToOggOpus, FALLBACK,
  fullKey, isWorkAllowed, workAllowlist, enqueueMuseJob, handleWork, saveLastImageFile, loadLastImageFile, IMAGE_FOLLOWUP_RE, rememberImage, lastImageContext, logConversation,
  MEDIA_LIMITS, WANTS_VOICE_RE, combineItems, IDENTITY_RE, IDENTITY_REPLY, HOLDING_REPLY, buildSummary, REPORT_RE,
  _presence: { aiPaused, noteMuradActivity, parseAiCommand, aiStatusText, presenceState, savePresence, ownJids, isSelfChatJid, clearAllPauses, handleOwnPresence, muradKnownOnline } };
