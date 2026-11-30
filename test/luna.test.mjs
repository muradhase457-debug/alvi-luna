// Mocked end-to-end test for alvi-luna (worker.js).
// No real Facebook calls: global fetch is stubbed and records every Graph call.
// Run: npm test   (or: node test/luna.test.mjs)

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

// ---- stub fetch: record Graph API calls, return canned success ----
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({
    url: String(url),
    method: init.method || "GET",
    body: init.body ? JSON.parse(init.body) : undefined,
  });
  return new Response(JSON.stringify({ id: "mock-id" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

// Import the worker AFTER the fetch stub is in place.
const { default: worker } = await import("../worker.js");

// ---- test fixtures ----
const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";
const PAGE_TOKEN = "test-page-token";
const env = { APP_SECRET, VERIFY_TOKEN, PAGE_ACCESS_TOKEN: PAGE_TOKEN };
const ORIGIN = "https://alvi-luna.test";

const PUBLIC_REPLY = "ধন্যবাদ! ইনবক্স চেক করো ✅";
const DM_STEP1_TEXT =
  "ধন্যবাদ! 🙏 ৫০০ Prompts-এর PDF পেতে প্রথমে আমাদের Page-টি Follow করো, তারপর নিচের বাটনে ট্যাপ করো — সাথে সাথে PDF পেয়ে যাবে।";
const DM_PDF_TEXT = "নাও, তোমার ৫০০ Prompts! 📚";

function sign(body, secret = APP_SECRET) {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

async function getWebhook(query) {
  return worker.fetch(new Request(`${ORIGIN}/webhook/facebook${query}`, { method: "GET" }), env, {});
}

async function postWebhook(payload, { secret = APP_SECRET, useEnv = env } = {}) {
  const body = JSON.stringify(payload);
  const headers = { "Content-Type": "application/json" };
  if (secret !== null) headers["X-Hub-Signature-256"] = sign(body, secret);
  return worker.fetch(
    new Request(`${ORIGIN}/webhook/facebook`, { method: "POST", headers, body }),
    useEnv,
    {},
  );
}

function commentEvent(message, extra = {}) {
  return {
    object: "page",
    entry: [
      {
        id: "61597090920139",
        time: 1730000000,
        changes: [
          {
            field: "feed",
            value: {
              item: "comment",
              verb: "add",
              comment_id: "c123",
              post_id: "p1",
              sender_id: "u1",
              sender_name: "Test User",
              message,
              ...extra,
            },
          },
        ],
      },
    ],
  };
}

function postbackEvent(payload = "LUNA_FOLLOWED") {
  return {
    object: "page",
    entry: [
      {
        id: "61597090920139",
        time: 1730000000,
        messaging: [
          {
            sender: { id: "u1" },
            recipient: { id: "61597090920139" },
            timestamp: 1730000000,
            postback: { title: "Follow korechi ✅", payload },
          },
        ],
      },
    ],
  };
}

// ---- tests ----
const tests = [
  [
    "1. verify-token handshake: correct token returns the challenge",
    async () => {
      const res = await getWebhook("?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=CHALLENGE_123");
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "CHALLENGE_123");
    },
  ],
  [
    "1b. verify-token handshake: wrong token is rejected (403)",
    async () => {
      const res = await getWebhook("?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHALLENGE_123");
      assert.equal(res.status, 403);
    },
  ],
  [
    "2. 'Done' comment triggers public reply + private reply DM",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Done"));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "EVENT_RECEIVED");

      const pub = calls.find((c) => c.url.includes("/c123/comments"));
      assert.ok(pub, "expected a public reply call");
      assert.equal(pub.body.message, PUBLIC_REPLY);

      const priv = calls.find((c) => c.url.includes("/c123/private_replies"));
      assert.ok(priv, "expected a private reply call");
      const payload = priv.body.message.attachment.payload;
      assert.equal(payload.template_type, "button");
      assert.equal(payload.text, DM_STEP1_TEXT);
      assert.equal(payload.buttons.length, 1);
      assert.equal(payload.buttons[0].type, "postback");
      assert.equal(payload.buttons[0].title, "Follow korechi ✅");
      assert.equal(payload.buttons[0].payload, "LUNA_FOLLOWED");
    },
  ],
  [
    "2b. trigger is case-insensitive ('DONE ✅' also works)",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("DONE ✅"));
      assert.equal(res.status, 200);
      assert.equal(calls.filter((c) => c.url.includes("/comments")).length, 1);
      assert.equal(calls.filter((c) => c.url.includes("/private_replies")).length, 1);
    },
  ],
  [
    "3. postback tap triggers the PDF DM",
    async () => {
      calls.length = 0;
      const res = await postWebhook(postbackEvent());
      assert.equal(res.status, 200);
      const dm = calls.find((c) => c.url.includes("/me/messages"));
      assert.ok(dm, "expected a /me/messages call");
      assert.deepEqual(dm.body.recipient, { id: "u1" });
      assert.ok(dm.body.message.text.includes(DM_PDF_TEXT), "DM must contain the Bangla text");
      assert.ok(
        dm.body.message.text.includes("https://alvi-luna.test/500-prompts.pdf"),
        "DM must contain the public PDF URL",
      );
    },
  ],
  [
    "4. non-'Done' comments are ignored (no Graph calls)",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Nice video!"));
      assert.equal(res.status, 200);
      assert.equal(calls.length, 0);
    },
  ],
  [
    "4b. replies to other comments ('Done' with parent_id) are ignored",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Done", { parent_id: "c999" }));
      assert.equal(res.status, 200);
      assert.equal(calls.length, 0);
    },
  ],
  [
    "5. bad signature is rejected (401) and nothing is sent",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Done"), { secret: "wrong-secret" });
      assert.equal(res.status, 401);
      assert.equal(calls.length, 0);
    },
  ],
  [
    "5b. missing signature is rejected (401)",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Done"), { secret: null });
      assert.equal(res.status, 401);
      assert.equal(calls.length, 0);
    },
  ],
  [
    "6. missing PAGE_ACCESS_TOKEN: webhook still returns 200, never crashes",
    async () => {
      calls.length = 0;
      const res = await postWebhook(commentEvent("Done"), { useEnv: { APP_SECRET, VERIFY_TOKEN } });
      assert.equal(res.status, 200);
      assert.equal(calls.length, 0); // nothing sent, but the webhook survived
    },
  ],
  [
    "7. GET / returns a small status JSON",
    async () => {
      const res = await worker.fetch(new Request(`${ORIGIN}/`, { method: "GET" }), env, {});
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(json.service, "alvi-luna");
      assert.equal(json.pdf, "/500-prompts.pdf");
    },
  ],
];

let passed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
  }
}
console.log(`\n${passed}/${tests.length} tests passed`);
process.exit(passed === tests.length ? 0 : 1);
