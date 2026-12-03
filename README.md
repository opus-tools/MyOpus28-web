# Hicore Opus28

Spend crypto at Touch 'n Go merchants. Hicore Opus28 is an **instruction-only bridge**: it never holds user crypto
or ringgit and keeps no balances. The user's funds stay in their own Hata account. The backend stores only an
encrypted authorisation, and uses it to send a sell order to that account and a payment instruction paid from it.

```
 Mobile (Expo)  ──HTTPS/JWT──▶  backend/server.js  ──user-authorised orders──▶  Hata (user's own account)
 App.js                         records of instructions  ──payment instruction─▶  Touch 'n Go / payout partner
                                (SQLite, no balances)  ◀──webhooks────────────  payout results
```

## Put the demo online with GitHub Pages (free)

`web-demo/` is a self-contained, **simulated** version of the app: one HTML file, no backend, no build step. It is safe to
host publicly because nothing in it moves real money. Do **not** host the real-money app on GitHub Pages: GitHub's terms
do not allow sites that run an online business or facilitate commercial transactions (use Cloudflare Pages or Netlify for
that, see the Go-Live guide).

1. Create a **public** repository on GitHub (Pages is free for public repositories). Do not tick "Add a README".
2. Push this project. Nothing secret is in it: `.env` files are git-ignored and only `.env.example` files are included.
   ```bash
   cd hicore-opus28
   git init -b main
   git add .
   git commit -m "Hicore Opus28: first commit"
   git remote add origin https://github.com/YOUR-USERNAME/hicore-opus28.git
   git push -u origin main
   ```
   (With the GitHub CLI: `gh repo create hicore-opus28 --public --source=. --push`.)
   Dragging files into the GitHub web page also works, but many file pickers hide the `.github` folder, and without it
   nothing deploys. The command line avoids that.
3. In the repository: **Settings > Pages > Build and deployment > Source: GitHub Actions**.
4. Open the **Actions** tab. *Deploy demo to GitHub Pages* runs on every push to `main`. Run it by hand the first time
   if it did not start. When it finishes, your demo is at `https://YOUR-USERNAME.github.io/hicore-opus28/`.
5. Android APK (optional): the app talks to a server, so first host the API (Go-Live guide) and set the repository
   variables `API_URL` (and `DEMO=1` for a mock server). Then **Actions > Build Android APK > Run workflow**, and push a
   tag such as `v1.0.0` to attach the file to a Release. The demo's `download.html` page links to that Release.

Add a `LICENSE` file before you make the repository public; without one, nobody has permission to reuse your code.

## The JIT loop (sell first, pay second)

| Step | Status | What happens |
|---|---|---|
| 1 | `QUOTED` | `POST /v1/quotes` prices the payment from the live Hata bid minus a safety margin and the exchange fee allowance (20 s TTL). Nothing is sent yet. |
| 2 | `SELLING` | `POST /v1/payments/:id/confirm`: with the user's approval, an IOC sell order goes to **their** Hata account at the quote floor price. Hata itself enforces that they hold the crypto. |
| 3 | `SOLD` | Fill confirmed and net proceeds cover the payment. Not filled: `FAILED`, and nothing moved. |
| 4 | `PAYOUT_PENDING` → `PAID` | The payment instruction pays the merchant, and our fee as a separate line, from the user's own account. The payment id is the idempotency key. |
| ✗ | `NOT_PAID` | Sold but not paid out (payout failed, or net proceeds fell short). The ringgit is still in the user's Hata account, so there is nothing for us to refund. |

Because the sale is confirmed before the payment is instructed, a failed sale can never leave a merchant payment
unfunded. A reconciler (every 30 s) resumes any payment stuck mid-flight; Hata orders are looked up by
`clientOrderId` before re-submitting, so a retry cannot double-sell.

**Exchange fee allowance.** Each sale is sized on the quote's floor price *after* Hata's taker fee
(`EXCHANGE_TAKER_FEE_BPS`, default 25; set it to your real tier), so proceeds net of the fee still cover the payment.

## Run it locally (mock mode, no credentials)

```bash
cd backend
npm test                 # 10 end-to-end tests: link gate, happy path, not-paid, pending+webhook, replay, fee allowance, no-custody checks
npm run dev              # http://localhost:8080  (Node >= 22.5, zero npm dependencies)
```

```bash
cd mobile
npm run setup            # installs Expo SDK 58 and matching dependencies (needs Node 22+). Commit package-lock.json afterwards.
cp .env.example .env     # set EXPO_PUBLIC_API_URL (Android emulator: http://10.0.2.2:8080)
npx expo start           # press a (Android), i (iOS) or w (web)
```
In mock mode: Hata tab -> enter any code to link, then "Add 100 test USDT", then Pay. Recipients starting `FAIL` force a
payout failure, `PEND` leave it pending until a signed `/v1/webhooks/tng` call. In production the authorisation code
comes from Hata's consent page (an OAuth-style redirect).

## Web version and Android APK (same code)

`mobile/App.js` runs on phones and in the browser. On the web it uses localStorage instead of the keychain, browser
dialogs instead of native alerts, and skips biometrics.

| Goal | Command or workflow |
|---|---|
| Web build | `cd mobile && npm run build:web` creates `dist/`: a static site plus an installable web app (manifest, service worker), `download.html` for the APK and `_headers`. Host it on any static host. |
| Test the web build locally | `npm run serve:web` |
| APK, free, no account | GitHub Actions: `.github/workflows/build-apk.yml` (Actions tab > Run workflow, or push a tag like `v1.0.0` to attach the APK to a Release) |
| APK via Expo's cloud | `npx eas build -p android --profile preview` (free plan has a monthly quota of low-priority builds) |
| APK from the live web app | PWABuilder (free) can wrap the deployed web app into an Android package |
| Deploy web automatically | `.github/workflows/deploy-web.yml` (Cloudflare Pages) |
| Deploy the API on a free VM | `deploy/docker-compose.yml` + `deploy/Caddyfile` (automatic HTTPS) |

The browser version calls your API directly, so set `CORS_ORIGINS` on the API to the web app's exact origin.
None of the build workflows could be run in the environment where this was written (no Android SDK or internet), so
treat the first run as a test. The full free-route walkthrough is in the Go-Live guide.

## API

| Method | Path | Auth |
|---|---|---|
| POST | `/v1/auth/register`, `/v1/auth/login` | – |
| POST | `/v1/hata/link` · `/v1/hata/unlink` | JWT |
| GET | `/v1/me` (live balances read from the user's Hata account) · `/v1/market/ticker?asset=` | JWT |
| POST | `/v1/quotes` · `/v1/payments/:id/confirm` | JWT |
| GET | `/v1/payments` · `/v1/payments/:id` | JWT |
| POST | `/v1/webhooks/tng` | HMAC (mock) / RSA signature (live) |
| POST | `/v1/dev/mock-fund` | JWT, mock mode only |

## Before you can go live

1. **Provider adapters are unverified.** I could not find a public Hata API spec, and the public Touch 'n Go
   documentation I found covers *accepting* TNG payments through PSPs (Adyen, Checkout.com, Nuvei, HitPay), not paying
   out to a TNG wallet. `liveProviders()` in `server.js` marks every `ADAPTER` point: auth scheme, paths, field names.
   Align them with the specs from your Hata and TNG Digital onboarding, then test in their sandboxes.
2. **The bridge model depends on partner capabilities that nobody has confirmed.** Hata (or a licensed payment partner)
   must let a user authorise us to trade and pay out from their own account, without giving us the right to withdraw to
   anyone else, and must take our service fee as a separate line of the same payment. If a partner cannot do this,
   do not go live: it would force us to hold funds.
3. **Licensing.** Whether an instruction-only bridge needs any licence is a question for Malaysian counsel (Securities
   Commission for digital assets, Bank Negara for payment activity). Get a written opinion before launch.
4. **Scale-out hardening** (deliberately out of scope): Postgres instead of SQLite for multiple instances, Redis-backed
   rate limiting, refresh tokens + MFA, KYC/AML screening, secrets manager/KMS for `GRANT_ENC_KEY`, metrics and paging
   on `MANUAL_REVIEW_REQUIRED` logs.

## Deploy

```bash
cd backend && docker build -t hicore-backend .
docker run -d -p 8080:8080 -v hicore-data:/data --env-file .env hicore-backend   # behind TLS (Caddy/nginx/ALB)
```
