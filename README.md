# alvi-luna — Luna-style agent for the "ALvi Go 51" Facebook Page

No ManyChat. A plain Cloudflare Worker that watches the Page's posts: whoever
comments **"Done"** gets a public Bangla reply, a private DM asking them to
Follow the Page, and — after they tap the **"Follow korechi ✅"** button — the
500 Prompts PDF in their inbox. Murad sends nothing manually.

**Honest limit:** Facebook does not expose whether someone follows a Page, so
there is NO follow-verification step anywhere. The confirm button is the
commenter's own confirmation, by design.

## Files

| File | What it is |
| --- | --- |
| `worker.js` | The whole Worker (webhook verify, signature check, comment + postback handling) |
| `wrangler.jsonc` | Worker name `alvi-luna`, serves `./public` as static assets |
| `public/500-prompts.pdf` | The free file, served at `https://<worker-domain>/500-prompts.pdf` |
| `test/luna.test.mjs` | Mocked end-to-end test (fake Graph API, no real Facebook calls) |

## Deploy

```sh
cd luna-worker
npx wrangler deploy
```

Then set the three secrets in the Cloudflare dashboard
(Workers & Pages → alvi-luna → Settings → Variables → Secrets), or with:

```sh
npx wrangler secret put VERIFY_TOKEN
npx wrangler secret put APP_SECRET
npx wrangler secret put PAGE_ACCESS_TOKEN
```

| Secret | What it is |
| --- | --- |
| `VERIFY_TOKEN` | A random string you invent (e.g. 32 random characters). Facebook sends it back during webhook verification. |
| `APP_SECRET` | Your Facebook App's **App Secret** (App Settings → Basic). Used to verify `X-Hub-Signature-256` on every webhook POST. |
| `PAGE_ACCESS_TOKEN` | Page access token for **ALvi Go 51** (Page ID `61597090920139`). Used for the public reply, the private reply, and the PDF DM. |

No secret lives in any file in this folder. Never put one in `wrangler.jsonc`
or in GitHub.

## Facebook App steps (still needed — one-time, in your browser)

1. Go to **developers.facebook.com** → **Create App** → type **Other** (or
   Business) → name it e.g. `Alvi Luna` → Create.
2. In the app, **Add Product → Messenger** (and **Webhooks** if it is listed
   separately).
3. **Messenger → Settings → Access Tokens** → generate a token for the Page
   **ALvi Go 51** (allow `pages_messaging`, `pages_read_engagement`,
   `pages_manage_posts`). Save it as the `PAGE_ACCESS_TOKEN` secret above.
   Also copy the **App Secret** from **Settings → Basic** → save it as
   `APP_SECRET`.
4. **Webhooks → Add a webhook**: Callback URL
   `https://alvi-luna.<your-subdomain>.workers.dev/webhook/facebook`,
   Verify Token = your `VERIFY_TOKEN` value → Verify and Save.
5. In the same Webhooks page, subscribe to these fields: **feed**,
   **messaging_postbacks**, **messages**. Then select the Page **ALvi Go 51**
   in the webhook's Page list → **Subscribe**.
6. Test: from another account, comment **"Done"** on the Page's reel
   (`https://www.facebook.com/reel/2195780024707987/`). You should see the
   public reply under the comment, a DM asking to Follow, and — after tapping
   **"Follow korechi ✅"** — a DM with the PDF link.

Notes:
- While the app is in Development mode it works for the Page its admin owns.
  If strangers' comments ever stop arriving, the app may need App Review for
  the `pages_messaging` / `pages_read_engagement` permissions.
- A private reply to a comment is allowed regardless of the 24-hour
  Messenger messaging window, so the first DM always goes through. The PDF DM
  after the button tap is a normal reply inside that window.
- The PDF link in the DM is built from the Worker's own domain
  (`https://<worker-domain>/500-prompts.pdf`); set `PDF_URL` as a plain
  variable if you ever want a different link.

## Tests

```sh
npm run check   # node --check worker.js
npm test        # mocked end-to-end test, no real Facebook calls
```
