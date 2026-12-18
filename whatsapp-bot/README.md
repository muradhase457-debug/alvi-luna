# Murad WhatsApp Automation — Baileys Server

Muse-er machine-e cholche. Docker nai, halka Node server.

## QR scan (Murad)
1. Phone-e WhatsApp kholo
2. Uporer 3 dot / Settings > **Linked devices** > **Link a device**
3. Muse je QR chhobi (qr.png) pathabe seta scan koro
4. QR kichukkhon por por bodlay — scan na hole notun QR chaibe, Muse abar pathabe

## Server
- Chalu: `node server.js` (background-e cholche, log: server.log)
- API: http://127.0.0.1:3210 — shudhu ei machine theke, header `x-api-key` (.env-e ache)
  - `GET /status`
  - `POST /send-text` {number, message}
  - `POST /send-voice` {number, audioBase64} — voice note (ptt)
- Incoming message: incoming.log-e joma hoy
- AI reply: .env-e `AI_REPLY=on` + Gemini/Groq key bosale chalu hobe (key chat-e na)

## Sotorkota
- Eta unofficial rasta — main number, tai niyom: shudhu reply-vittik, porichito manush,
  broadcast/bulk message na, kom volume.
- Session `auth/` folder-e thake — kauke dio na, git-e tulbe na.
- Phone-e WhatsApp ager motoi cholbe, eta linked device hishebe pashe thakbe.
