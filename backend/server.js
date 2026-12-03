'use strict';
/**
 * Hicore Opus28: payments bridge
 *
 * Instruction-only bridge. This service never holds user crypto or ringgit and keeps no balances.
 * The user's funds stay in their own Hata account. We store only an encrypted authorisation that lets us send
 * (a) a sell order to that account and (b) a payment instruction paid from that same account.
 *
 *   QUOTED -> SELLING (order sent to the user's Hata account) -> SOLD (fill confirmed)
 *          -> PAYOUT_PENDING -> PAID
 *   Failure exits: FAILED (not sold, or partly sold: assets stay in the user's Hata account),
 *   NOT_PAID (sold but not paid out: the ringgit stays in the user's Hata account), EXPIRED (quote never confirmed).
 *
 * Zero runtime dependencies. Requires Node >= 22.5 (node:sqlite).
 * Provider adapters (Hata, Touch 'n Go) are isolated in section 5. Mock mode runs end to end.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { promisify } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const scrypt = promisify(crypto.scrypt);

/* ───────────────────────── 1. CONFIG ───────────────────────── */

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);

const CFG = {
  env: env.NODE_ENV || 'development',
  port: num('PORT', 8080),
  mode: env.PROVIDER_MODE === 'live' ? 'live' : 'mock',
  jwtSecret: env.JWT_SECRET || '',
  jwtTtlSec: num('JWT_TTL_SECONDS', 3600),
  dbPath: env.DB_PATH || './hicore.db',
  trustProxy: env.TRUST_PROXY === '1',
  cors: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  assets: ['USDT', 'USDC', 'BTC', 'ETH', 'SOL'],
  quoteTtlMs: num('QUOTE_TTL_SECONDS', 20) * 1000,
  feeBps: num('SERVICE_FEE_BPS', 80),
  bufferBps: num('PRICE_BUFFER_BPS', 40),
  exchangeFeeBps: num('EXCHANGE_TAKER_FEE_BPS', 25), // Hata taker fee allowance: each sale is sized so proceeds AFTER this fee still cover the payment
  minSen: Math.round(num('MIN_PAYMENT_MYR', 1) * 100),
  maxSen: Math.round(num('MAX_PAYMENT_MYR', 500) * 100),
  grantKey: env.GRANT_ENC_KEY || '', // 32 bytes (64 hex chars or base64): encrypts each user's Hata authorisation at rest
  hata: {
    baseUrl: env.HATA_BASE_URL,
    clientId: env.HATA_CLIENT_ID,
    clientSecret: env.HATA_CLIENT_SECRET,
    quoteAsset: env.HATA_QUOTE_ASSET || 'MYR',
  },
  tng: {
    baseUrl: env.TNG_BASE_URL,
    clientId: env.TNG_CLIENT_ID,
    privateKeyPath: env.TNG_PRIVATE_KEY_PATH,
    publicKeyPath: env.TNG_PUBLIC_KEY_PATH,
    payoutPath: env.TNG_PAYOUT_PATH || '/payouts',
    inquiryPath: env.TNG_INQUIRY_PATH || '/payouts/inquiry',
    mockWebhookSecret: env.TNG_WEBHOOK_SECRET, // mock mode only
  },
};

const log = (level, msg, extra = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

function assertConfig() {
  const problems = [];
  if (!CFG.jwtSecret) {
    if (CFG.env === 'production') problems.push('JWT_SECRET is required');
    else {
      CFG.jwtSecret = crypto.randomBytes(32).toString('hex');
      log('warn', 'JWT_SECRET not set: using an ephemeral secret (tokens die on restart)');
    }
  } else if (CFG.jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
  if (CFG.grantKey) {
    const k = /^[0-9a-f]{64}$/i.test(CFG.grantKey) ? Buffer.from(CFG.grantKey, 'hex') : Buffer.from(CFG.grantKey, 'base64');
    if (k.length !== 32) problems.push('GRANT_ENC_KEY must decode to 32 bytes (64 hex chars or base64)');
    else CFG.grantKeyBuf = k;
  } else if (CFG.env === 'production') problems.push('GRANT_ENC_KEY is required');
  else {
    CFG.grantKeyBuf = crypto.randomBytes(32);
    log('warn', 'GRANT_ENC_KEY not set: using an ephemeral key (stored Hata links become unreadable on restart)');
  }
  if (CFG.mode === 'mock' && CFG.env === 'production') problems.push('PROVIDER_MODE=mock is not allowed in production');
  if (CFG.mode === 'live') {
    const need = {
      HATA_BASE_URL: CFG.hata.baseUrl, HATA_CLIENT_ID: CFG.hata.clientId, HATA_CLIENT_SECRET: CFG.hata.clientSecret,
      TNG_BASE_URL: CFG.tng.baseUrl, TNG_CLIENT_ID: CFG.tng.clientId,
      TNG_PRIVATE_KEY_PATH: CFG.tng.privateKeyPath, TNG_PUBLIC_KEY_PATH: CFG.tng.publicKeyPath,
    };
    for (const [k, v] of Object.entries(need)) if (!v) problems.push(`${k} is required in live mode`);
  }
  if (!(CFG.bufferBps >= 0 && CFG.bufferBps < 2000)) problems.push('PRICE_BUFFER_BPS must be 0..1999');
  if (!(CFG.feeBps >= 0 && CFG.feeBps < 2000)) problems.push('SERVICE_FEE_BPS must be 0..1999');
  if (!(CFG.exchangeFeeBps >= 0 && CFG.exchangeFeeBps < 1000)) problems.push('EXCHANGE_TAKER_FEE_BPS must be 0..999');
  if (problems.length) {
    problems.forEach((p) => log('fatal', p));
    process.exit(1);
  }
}

/* ───────────────────────── 2. MONEY HELPERS (integers only) ─────────────────────────
 * crypto qty  : integer, 1e-8 units  ("e8")
 * MYR         : integer sen (1e-2)
 * price       : MYR per 1 coin, integer 1e-6 ("e6")
 * proceeds_sen = qty_e8 * price_e6 / 1e12
 */

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const parseDec = (s, dp) => {
  if (typeof s !== 'string' || !new RegExp(`^\\d{1,12}(\\.\\d{1,${dp}})?$`).test(s)) throw new HttpError(400, 'invalid_amount');
  const [i, f = ''] = s.split('.');
  return BigInt(i + f.padEnd(dp, '0'));
};
// Lenient variant for provider responses: truncates extra decimals (never rounds up).
const toScaled = (s, dp) => {
  const [i, f = ''] = String(s).split('.');
  return BigInt((i || '0') + f.padEnd(dp, '0').slice(0, dp));
};
const fmtDec = (v, dp) => {
  const b = BigInt(v);
  const abs = b < 0n ? -b : b;
  const s = abs.toString().padStart(dp + 1, '0');
  return `${b < 0n ? '-' : ''}${s.slice(0, -dp)}.${s.slice(-dp)}`;
};
const E12 = 10n ** 12n;

/* ───────────────────────── 3. DATABASE (records of instructions only: no balances, no ledger) ───────────────────────── */

let db;

function initDb() {
  db = new DatabaseSync(CFG.dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE,
      pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hata_grants (
      user_id INTEGER PRIMARY KEY, enc TEXT NOT NULL, account_ref TEXT, linked_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, status TEXT NOT NULL, asset TEXT NOT NULL,
      crypto_e8 INTEGER NOT NULL, myr_sen INTEGER NOT NULL, fee_sen INTEGER NOT NULL, price_e6 INTEGER NOT NULL,
      recipient TEXT NOT NULL, note TEXT, quote_expires_at INTEGER NOT NULL,
      hata_order_id TEXT, proceeds_sen INTEGER, tng_ref TEXT, fail_reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS payments_user ON payments(user_id, created_at);
    CREATE TABLE IF NOT EXISTS webhook_events (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, data TEXT);
  `);
}

const audit = (event, data) => db.prepare('INSERT INTO audit(ts,event,data) VALUES (?,?,?)').run(Date.now(), event, JSON.stringify(data));

function tx(fn) {
  db.exec('BEGIN IMMEDIATE'); // never await inside fn
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// The user's Hata authorisation is the only sensitive thing we store. Encrypted at rest with AES-256-GCM.
function sealGrant(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', CFG.grantKeyBuf, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['g1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('$');
}
function openGrant(sealed) {
  const [v, iv, tag, enc] = String(sealed).split('$');
  if (v !== 'g1') throw new Error('unknown grant format');
  const d = crypto.createDecipheriv('aes-256-gcm', CFG.grantKeyBuf, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}
const getGrant = (uid) => {
  const r = db.prepare('SELECT enc FROM hata_grants WHERE user_id=?').get(uid);
  return r ? openGrant(r.enc) : null;
};

const getPayment = (id) => db.prepare('SELECT * FROM payments WHERE id=?').get(id);
const PAYMENT_COLS = new Set(['hata_order_id', 'proceeds_sen', 'tng_ref', 'fail_reason']);
function transition(id, from, to, fields = {}) {
  const keys = Object.keys(fields);
  keys.forEach((k) => { if (!PAYMENT_COLS.has(k)) throw new Error(`bad column ${k}`); });
  const sets = ['status=?', 'updated_at=?', ...keys.map((k) => `${k}=?`)].join(',');
  const r = db.prepare(`UPDATE payments SET ${sets} WHERE id=? AND status=?`)
    .run(to, Date.now(), ...keys.map((k) => fields[k] ?? null), id, from);
  return r.changes === 1;
}
const pub = (p) => ({
  id: p.id, status: p.status, asset: p.asset, cryptoAmount: fmtDec(p.crypto_e8, 8),
  myrAmount: fmtDec(p.myr_sen, 2), feeMyr: fmtDec(p.fee_sen, 2), recipient: p.recipient, note: p.note,
  failReason: p.fail_reason, expiresAt: p.quote_expires_at, createdAt: p.created_at, updatedAt: p.updated_at,
});

/* ───────────────────────── 4. AUTH (scrypt + HS256 JWT) ───────────────────────── */

const safeEq = (a, b) => {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
};

async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return `s1$${salt.toString('base64')}$${h.toString('base64')}`;
}
async function verifyPw(pw, stored) {
  const [v, s, h] = String(stored).split('$');
  if (v !== 's1' || !s || !h) return false;
  const got = await scrypt(pw, Buffer.from(s, 'base64'), 64);
  return safeEq(got.toString('base64'), h);
}
const DUMMY_HASH = 's1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64'); // equalises login timing

function signJwt(claims) {
  const iat = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ ...claims, iat, exp: iat + CFG.jwtTtlSec })).toString('base64url');
  const s = crypto.createHmac('sha256', CFG.jwtSecret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
function verifyJwt(token) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expect = crypto.createHmac('sha256', CFG.jwtSecret).update(`${h}.${p}`).digest('base64url');
  if (!safeEq(expect, s)) return null;
  try {
    if (JSON.parse(Buffer.from(h, 'base64url')).alg !== 'HS256') return null;
    const c = JSON.parse(Buffer.from(p, 'base64url'));
    if (!Number.isInteger(c.sub) || !(c.exp * 1000 > Date.now())) return null;
    return c;
  } catch {
    return null;
  }
}
function authenticate(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const claims = m && verifyJwt(m[1]);
  if (!claims) throw new HttpError(401, 'unauthorized');
  return { id: claims.sub };
}

function verifyHmacWebhook(req, raw, secret) {
  if (!secret) throw new HttpError(503, 'webhook_not_configured');
  const ts = Number(req.headers['x-timestamp']);
  const sig = req.headers['x-signature'];
  if (!Number.isFinite(ts) || !sig || Math.abs(Date.now() - ts) > 5 * 60_000) throw new HttpError(401, 'bad_signature');
  const expect = crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex');
  if (!safeEq(expect, sig)) throw new HttpError(401, 'bad_signature');
}

/* ───────────────────────── 5. PROVIDER ADAPTERS ─────────────────────────
 * Every call that touches money acts on the USER'S OWN account, using the user's authorisation (`grant`).
 * Nothing here credits an account that we control, except our own service fee as revenue.
 *
 *   hata.ticker(asset)                         -> { bidE6, askE6 }
 *   hata.exchangeGrant(code)                   -> { grant, accountRef }   (user authorises us; scoped: trade + pay-out)
 *   hata.revokeGrant(grant)
 *   hata.balances(grant)                       -> { MYR: sen, USDT: e8, ... }   (live read, never stored)
 *   hata.marketSell({grant,asset,qtyE8,clientOrderId,minPriceE6}) -> { orderId, status, filledQtyE8, proceedsSen, reason? }
 *   hata.getOrder(grant, clientOrderId)        -> same | null      (idempotent by clientOrderId)
 *   tng.payout({ref,grant,recipient,amountSen,feeSen,note}) -> { tngRef, status: SUCCESS|PENDING|FAILED, reason }
 *        paid FROM the user's own account: `amountSen` to the merchant, `feeSen` to our fee account
 *   tng.getPayout(ref)                         -> same                 (ref is the idempotency key)
 *   tng.verifyWebhook(req, raw)                -> boolean
 */

let hata, tng;

const MOCK_MID_MYR = { USDT: 4.2, USDC: 4.2, BTC: 480000, ETH: 14000, SOL: 600 }; // fixtures, not market data

function mockProviders() {
  const orders = new Map();
  const payouts = new Map();
  const accounts = new Map(); // grant -> balances: stands in for the user's own Hata account
  const acct = (g) => {
    if (!accounts.has(g)) accounts.set(g, Object.fromEntries(['MYR', ...CFG.assets].map((a) => [a, 0n])));
    return accounts.get(g);
  };
  const mid = (a) => MOCK_MID_MYR[a] * (1 + (Math.random() - 0.5) * 0.002);
  const e6 = (x) => BigInt(Math.round(x * 1e6));
  const feeBps = BigInt(num('MOCK_TAKER_FEE_BPS', CFG.exchangeFeeBps)); // lets tests simulate a fee above the allowance
  return {
    hata: {
      async ticker(asset) { const m = mid(asset); return { bidE6: e6(m * 0.9995), askE6: e6(m * 1.0005) }; },
      async exchangeGrant(code) {
        if (!code) throw new HttpError(400, 'invalid_code');
        const grant = `mock-grant-${crypto.randomBytes(12).toString('hex')}`;
        acct(grant);
        return { grant, accountRef: `mock-acct-${crypto.randomBytes(3).toString('hex')}` };
      },
      async revokeGrant() {},
      async balances(grant) { return { ...acct(grant) }; },
      async marketSell({ grant, asset, qtyE8, clientOrderId, minPriceE6 }) {
        if (orders.has(clientOrderId)) return orders.get(clientOrderId);
        const a = acct(grant), id = `mock-${clientOrderId}`, px = e6(mid(asset) * 0.9995 * 0.9997);
        let o;
        if (a[asset] < qtyE8) o = { orderId: id, status: 'REJECTED', reason: 'INSUFFICIENT_BALANCE', filledQtyE8: 0n, proceedsSen: 0n };
        else if (px < minPriceE6) o = { orderId: id, status: 'REJECTED', reason: 'PRICE_MOVED', filledQtyE8: 0n, proceedsSen: 0n };
        else {
          const gross = (qtyE8 * px) / E12;
          const fee = (gross * feeBps + 9999n) / 10000n; // exchange fee rounds up, as a real one would
          a[asset] -= qtyE8; a.MYR += gross - fee;       // the sale happens inside the user's own account
          o = { orderId: id, status: 'FILLED', filledQtyE8: qtyE8, proceedsSen: gross - fee };
        }
        orders.set(clientOrderId, o);
        return o;
      },
      async getOrder(grant, cid) { return orders.get(cid) || null; },
      mockFund(grant, asset, amountE8) { acct(grant)[asset] += amountE8; }, // dev only: tops up the mock exchange account
    },
    tng: {
      // Magic recipients exercise every branch: FAIL* is rejected, PEND* stays pending until a signed webhook.
      async payout({ ref, grant, recipient, amountSen, feeSen }) {
        if (payouts.has(ref)) return payouts.get(ref); // idempotent by ref: a retry can never double-pay
        const a = acct(grant), total = BigInt(amountSen) + BigInt(feeSen), tngRef = `mock-${ref}`;
        let r;
        if (recipient.startsWith('FAIL')) r = { tngRef, status: 'FAILED', reason: 'RECIPIENT_REJECTED' };
        else if (a.MYR < total) r = { tngRef, status: 'FAILED', reason: 'INSUFFICIENT_FUNDS' };
        else {
          a.MYR -= total; // the partner debits the user's own account; nothing passes through an account we hold
          r = { tngRef, status: recipient.startsWith('PEND') ? 'PENDING' : 'SUCCESS' };
        }
        payouts.set(ref, r);
        return r;
      },
      async getPayout(ref) { return payouts.get(ref) || { tngRef: `mock-${ref}`, status: 'PENDING' }; },
      verifyWebhook(req, raw) {
        try { verifyHmacWebhook(req, raw, CFG.tng.mockWebhookSecret); return true; } catch { return false; }
      },
    },
  };
}

/* LIVE ADAPTERS ─ every ADAPTER marker is a place to align with the partner specs you receive.
 * Hata and Touch 'n Go do not publish a public spec I could verify; the auth scheme, paths and field names below
 * follow common exchange / Alipay+-style conventions and are assumptions until confirmed.
 * Hard requirement for any partner route: funds move from the user's own account to the merchant (and to our fee
 * account) without passing through an account we control. If a partner cannot do that, do not go live. */
function liveProviders() {
  const H = CFG.hata, T = CFG.tng;
  const privateKey = fs.readFileSync(T.privateKeyPath, 'utf8');
  const publicKey = fs.readFileSync(T.publicKeyPath, 'utf8');
  const pair = (a) => `${a}${H.quoteAsset}`;

  async function call(url, init) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    if (res.status === 404) return { notFound: true };
    if (!res.ok) throw new Error(`upstream ${res.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { throw new Error('upstream returned non-JSON'); }
  }

  // ADAPTER(Hata): app credentials + per-user bearer grant, paths, field names
  const hataReq = (method, path, body, grant) => {
    const ts = String(Date.now());
    const payload = body ? JSON.stringify(body) : '';
    const sig = crypto.createHmac('sha256', H.clientSecret).update(ts + method + path + payload).digest('hex');
    return call(H.baseUrl + path, {
      method, body: payload || undefined,
      headers: {
        'content-type': 'application/json', 'X-CLIENT-ID': H.clientId, 'X-TIMESTAMP': ts, 'X-SIGNATURE': sig,
        ...(grant ? { Authorization: `Bearer ${grant}` } : {}),
      },
    });
  };
  // proceedsSen MUST be net of the exchange fee. ADAPTER(Hata): assumes cumQuote is gross and the fee is reported
  // in MYR as `commission`. If the fee is charged in the base asset, or cumQuote is already net, change this mapping.
  const mapOrder = (j) => {
    const gross = toScaled(j.cumQuote ?? '0', 2), fee = toScaled(j.commission ?? '0', 2);
    return {
      orderId: String(j.orderId), status: String(j.status).toUpperCase(), reason: j.rejectReason,
      filledQtyE8: toScaled(j.executedQty ?? '0', 8), proceedsSen: gross > fee ? gross - fee : 0n,
    };
  };

  // ADAPTER(TNG): Alipay+-style RSA256 signing, payout path, result mapping, user-funded payout shape
  const tngReq = (method, path, body) => {
    const reqTime = new Date().toISOString();
    const payload = body ? JSON.stringify(body) : '';
    const content = `${method} ${path}\n${T.clientId}.${reqTime}.${payload}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(content), privateKey).toString('base64');
    return call(T.baseUrl + path, {
      method, body: payload || undefined,
      headers: {
        'content-type': 'application/json', 'Client-Id': T.clientId, 'Request-Time': reqTime,
        Signature: `algorithm=RSA256,keyVersion=1,signature=${encodeURIComponent(signature)}`,
      },
    });
  };
  // Unknown result => PENDING (never mark failed on ambiguity; the reconciler polls instead)
  const mapPayout = (j) => ({
    tngRef: j.paymentId ? String(j.paymentId) : null,
    status: { S: 'SUCCESS', F: 'FAILED', U: 'PENDING' }[j.result?.resultStatus] || 'PENDING',
    reason: j.result?.resultCode,
  });

  return {
    hata: {
      async ticker(asset) {
        const j = await hataReq('GET', `/api/v1/ticker?symbol=${pair(asset)}`);
        return { bidE6: toScaled(j.bid, 6), askE6: toScaled(j.ask, 6) };
      },
      async exchangeGrant(code) {
        const j = await hataReq('POST', '/oauth/token', { grant_type: 'authorization_code', code });
        return { grant: String(j.access_token), accountRef: String(j.account_id || '') };
      },
      async revokeGrant(grant) { await hataReq('POST', '/oauth/revoke', { token: grant }); },
      async balances(grant) {
        const j = await hataReq('GET', '/api/v1/balances', null, grant);
        const out = Object.fromEntries(['MYR', ...CFG.assets].map((a) => [a, 0n]));
        for (const b of j.balances || []) {
          if (b.asset === 'MYR') out.MYR = toScaled(b.free, 2);
          else if (b.asset in out) out[b.asset] = toScaled(b.free, 8);
        }
        return out;
      },
      async marketSell({ grant, asset, qtyE8, clientOrderId, minPriceE6 }) {
        // IOC limit at the quote floor: fills now at >= floor or not at all
        const j = await hataReq('POST', '/api/v1/orders', {
          symbol: pair(asset), side: 'SELL', type: 'LIMIT', timeInForce: 'IOC',
          quantity: fmtDec(qtyE8, 8), price: fmtDec(minPriceE6, 6), clientOrderId,
        }, grant);
        return mapOrder(j);
      },
      async getOrder(grant, cid) {
        const j = await hataReq('GET', `/api/v1/orders?clientOrderId=${encodeURIComponent(cid)}`, null, grant);
        return j.notFound ? null : mapOrder(j);
      },
    },
    tng: {
      async payout({ ref, grant, recipient, amountSen, feeSen, note }) {
        return mapPayout(await tngReq('POST', T.payoutPath, {
          paymentRequestId: ref, recipient, remark: note || undefined,
          amount: { currency: 'MYR', value: String(amountSen) },
          fee: { currency: 'MYR', value: String(feeSen) },        // our service fee, a separate line of the same payment
          funding: { source: 'USER_AUTHORISED_ACCOUNT', grant },   // ADAPTER: how the partner is told to debit the user's own funds
        }));
      },
      async getPayout(ref) { return mapPayout(await tngReq('POST', T.inquiryPath, { paymentRequestId: ref })); },
      verifyWebhook(req, raw) {
        const sig = /signature=([^,]+)/.exec(req.headers.signature || '');
        const time = req.headers['request-time'];
        if (!sig || !time) return false;
        const skew = Math.abs(Date.now() - Date.parse(time));
        if (!(skew < 5 * 60_000)) return false;
        const path = new URL(req.url, 'http://x').pathname;
        const content = `POST ${path}\n${T.clientId}.${time}.${raw.toString('utf8')}`;
        try {
          return crypto.verify('RSA-SHA256', Buffer.from(content), publicKey, Buffer.from(decodeURIComponent(sig[1]), 'base64'));
        } catch { return false; }
      },
    },
  };
}

/* ───────────────────────── 6. PAYMENT PIPELINE (idempotent, resumable; moves instructions, never funds) ───────────────────────── */

const running = new Set();

async function advance(id) {
  if (running.has(id)) return;
  running.add(id);
  try {
    let p = getPayment(id);
    if (p?.status === 'SELLING') p = await doSell(p);
    if (p?.status === 'SOLD') await doPayout(p);
  } catch (e) {
    log('error', 'advance failed (will retry)', { id, err: e.message });
  } finally {
    running.delete(id);
  }
}

async function doSell(p) {
  const grant = getGrant(p.user_id);
  if (!grant) {
    transition(p.id, 'SELLING', 'FAILED', { fail_reason: 'HATA_UNLINKED' });
    return getPayment(p.id);
  }
  const required = BigInt(p.myr_sen + p.fee_sen);
  // Check first: a timed-out earlier attempt may already have filled. clientOrderId = payment id.
  let o = await hata.getOrder(grant, p.id);
  if (!o) {
    o = await hata.marketSell({
      grant, asset: p.asset, qtyE8: BigInt(p.crypto_e8), clientOrderId: p.id, minPriceE6: BigInt(p.price_e6),
    });
  }
  if (!['FILLED', 'PARTIAL', 'REJECTED', 'CANCELED'].includes(o.status)) return p; // still working: retry later

  if (o.status === 'FILLED' && o.proceedsSen >= required) {
    transition(p.id, 'SELLING', 'SOLD', { hata_order_id: o.orderId, proceeds_sen: Number(o.proceedsSen) });
    audit('payment.sold', { id: p.id, order: o.orderId, proceedsSen: String(o.proceedsSen) });
  } else {
    // Nothing to restore: the crypto and any ringgit are still in the user's own Hata account.
    // FILLED but net proceeds short of the payment (exchange fee above the allowance) => sold, not paid.
    const soldShort = o.status === 'FILLED';
    transition(p.id, 'SELLING', soldShort ? 'NOT_PAID' : 'FAILED', {
      fail_reason: soldShort ? 'PROCEEDS_SHORT' : (o.reason || 'PRICE_MOVED'),
      hata_order_id: o.orderId, proceeds_sen: Number(o.proceedsSen),
    });
    audit('payment.sell_failed', { id: p.id, status: o.status, soldShort });
  }
  return getPayment(p.id);
}

async function doPayout(p) {
  const grant = getGrant(p.user_id);
  if (!grant) {
    transition(p.id, 'SOLD', 'NOT_PAID', { fail_reason: 'HATA_UNLINKED' });
    return getPayment(p.id);
  }
  // ref = payment id: the provider must treat it as an idempotency key so retries cannot double-pay.
  const r = await tng.payout({ ref: p.id, grant, recipient: p.recipient, amountSen: p.myr_sen, feeSen: p.fee_sen, note: p.note });
  return applyPayoutResult(p.id, r);
}

function applyPayoutResult(id, r) {
  const p = getPayment(id);
  if (!p || !['SOLD', 'PAYOUT_PENDING'].includes(p.status)) return p;
  if (r.status === 'SUCCESS') {
    transition(id, p.status, 'PAID', { tng_ref: r.tngRef });
    audit('payment.paid', { id });
  } else if (r.status === 'PENDING') {
    if (p.status === 'SOLD') transition(id, 'SOLD', 'PAYOUT_PENDING', { tng_ref: r.tngRef });
  } else {
    // Payout failed: the ringgit never left the user's Hata account, so there is nothing for us to refund.
    transition(id, p.status, 'NOT_PAID', { fail_reason: r.reason || 'PAYOUT_FAILED', tng_ref: r.tngRef });
    audit('payment.not_paid', { id, reason: r.reason });
  }
  return getPayment(id);
}

/** Crash/timeout recovery. Run on an interval. */
async function reconcile() {
  const now = Date.now();
  db.prepare("UPDATE payments SET status='EXPIRED', updated_at=? WHERE status='QUOTED' AND quote_expires_at < ?").run(now, now);
  const live = "status IN ('SELLING','SOLD','PAYOUT_PENDING')";
  const stuck = db.prepare(`SELECT id, status FROM payments WHERE ${live} AND updated_at < ? AND attempts < 10`).all(now - 30_000);
  for (const s of stuck) {
    db.prepare('UPDATE payments SET attempts = attempts + 1 WHERE id=?').run(s.id);
    try {
      if (s.status === 'PAYOUT_PENDING') applyPayoutResult(s.id, await tng.getPayout(s.id));
      else await advance(s.id);
    } catch (e) { log('error', 'reconcile item failed', { id: s.id, err: e.message }); }
  }
  db.prepare(`SELECT id, status FROM payments WHERE ${live} AND attempts >= 10`).all()
    .forEach((r) => log('critical', 'MANUAL_REVIEW_REQUIRED', r));
}

/* ───────────────────────── 7. HTTP LAYER ───────────────────────── */

const routes = [];
const route = (method, pattern, handler, opts = {}) =>
  routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler, auth: !!opts.auth, limit: opts.limit || 'api' });

const LIMITS = { auth: [num('RATE_LIMIT_AUTH', 10), 60_000], api: [120, 60_000], webhook: [300, 60_000] };
const buckets = new Map();
function rateLimit(ip, group) {
  const [max, windowMs] = LIMITS[group];
  const key = `${group}:${ip}`, now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.start >= windowMs) { b = { start: now, count: 0 }; buckets.set(key, b); }
  if (++b.count > max) throw new HttpError(429, 'rate_limited');
}

function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', (c) => { size += c.length; if (size > limit) tooBig = true; else chunks.push(c); });
    req.on('end', () => (tooBig ? reject(new HttpError(413, 'payload_too_large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

const clientIp = (req) =>
  (CFG.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function handle(req, res) {
  const rid = crypto.randomUUID(), started = Date.now();
  res.setHeader('X-Request-Id', rid);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const origin = req.headers.origin;
  if (origin && CFG.cors.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  let status = 500;
  try {
    if (req.method === 'OPTIONS') { status = 204; res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://x');
    let match = null;
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (m) { match = { route: r, params: { ...m.groups } }; break; }
    }
    if (!match) throw new HttpError(404, 'not_found');
    rateLimit(clientIp(req), match.route.limit);
    const raw = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0);
    let body = {};
    if (raw.length) {
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json');
    }
    const ctx = { req, raw, body, params: match.params, query: Object.fromEntries(url.searchParams), user: null };
    if (match.route.auth) ctx.user = authenticate(req);
    const [s, data] = await match.route.handler(ctx);
    status = s;
    send(res, s, data);
  } catch (e) {
    if (e instanceof HttpError) {
      status = e.status;
      if (!res.headersSent) send(res, e.status, { error: { code: e.code, message: e.message, requestId: rid } });
    } else {
      log('error', 'unhandled', { rid, err: e.message, stack: e.stack });
      if (!res.headersSent) send(res, 500, { error: { code: 'internal', message: 'Internal error', requestId: rid } });
    }
  } finally {
    log('info', 'req', { rid, method: req.method, path: req.url.split('?')[0], status, ms: Date.now() - started });
  }
}

/* ───────────────────────── 8. VALIDATION ───────────────────────── */

const vEmail = (v) => {
  const s = String(v || '').trim().toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(s) || !s.split('@')[1].includes('.')) throw new HttpError(400, 'invalid_email');
  return s;
};
const vPassword = (v) => {
  if (typeof v !== 'string' || v.length < 10 || v.length > 128) throw new HttpError(400, 'invalid_password', 'Password must be 10-128 characters');
  return v;
};
const vAsset = (v) => {
  if (!CFG.assets.includes(v)) throw new HttpError(400, 'unsupported_asset');
  return v;
};
const vRecipient = (v) => {
  const s = String(v || '').trim();
  if (!/^(\+?60\d{8,10}|[A-Za-z0-9_-]{4,40})$/.test(s)) throw new HttpError(400, 'invalid_recipient');
  return s;
};

/* ───────────────────────── 9. ROUTES ───────────────────────── */

route('GET', '/healthz', async () => [200, { ok: true, mode: CFG.mode }]);

route('POST', '/v1/auth/register', async ({ body }) => {
  const email = vEmail(body.email), hash = await hashPw(vPassword(body.password));
  let id;
  try {
    id = Number(db.prepare('INSERT INTO users(email,pass_hash,created_at) VALUES (?,?,?)').run(email, hash, Date.now()).lastInsertRowid);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'email_taken');
    throw e;
  }
  return [201, { token: signJwt({ sub: id }), user: { id, email } }];
}, { limit: 'auth' });

route('POST', '/v1/auth/login', async ({ body }) => {
  const email = vEmail(body.email);
  const u = db.prepare('SELECT id, email, pass_hash FROM users WHERE email=?').get(email);
  const ok = await verifyPw(String(body.password || ''), u ? u.pass_hash : DUMMY_HASH);
  if (!u || !ok) throw new HttpError(401, 'invalid_credentials');
  return [200, { token: signJwt({ sub: u.id }), user: { id: u.id, email: u.email } }];
}, { limit: 'auth' });

// The user authorises us to act on THEIR Hata account. We store only the encrypted authorisation, never funds.
route('POST', '/v1/hata/link', async ({ user, body }) => {
  const code = String(body.authCode || '').trim();
  if (code.length < 4 || code.length > 512) throw new HttpError(400, 'invalid_code');
  const { grant, accountRef } = await hata.exchangeGrant(code);
  db.prepare('INSERT OR REPLACE INTO hata_grants(user_id,enc,account_ref,linked_at) VALUES (?,?,?,?)')
    .run(user.id, sealGrant(grant), accountRef || null, Date.now());
  audit('hata.linked', { user: user.id });
  return [200, { linked: true, accountRef: accountRef || null }];
}, { auth: true, limit: 'auth' });

route('POST', '/v1/hata/unlink', async ({ user }) => {
  if (db.prepare("SELECT 1 FROM payments WHERE user_id=? AND status IN ('SELLING','SOLD','PAYOUT_PENDING')").get(user.id)) {
    throw new HttpError(409, 'payment_in_progress');
  }
  const grant = getGrant(user.id);
  if (grant) {
    try { await hata.revokeGrant(grant); } catch (e) { log('warn', 'revoke failed', { err: e.message }); }
    db.prepare('DELETE FROM hata_grants WHERE user_id=?').run(user.id);
    audit('hata.unlinked', { user: user.id });
  }
  return [200, { linked: false }];
}, { auth: true });

// Balances are read live from the user's own Hata account on every call. We never store them.
route('GET', '/v1/me', async ({ user }) => {
  const u = db.prepare('SELECT id, email FROM users WHERE id=?').get(user.id);
  if (!u) throw new HttpError(401, 'unauthorized');
  const link = db.prepare('SELECT account_ref FROM hata_grants WHERE user_id=?').get(user.id);
  let balances = null, balancesError = null;
  if (link) {
    try {
      const b = await hata.balances(getGrant(user.id));
      balances = { MYR: fmtDec(b.MYR ?? 0n, 2) };
      CFG.assets.forEach((a) => { balances[a] = fmtDec(b[a] ?? 0n, 8); });
    } catch (e) {
      balancesError = 'unavailable';
      log('warn', 'balances failed', { err: e.message });
    }
  }
  return [200, {
    user: u, hata: { linked: !!link, accountRef: link ? link.account_ref : null }, balances, balancesError,
    assets: CFG.assets, limits: { minMyr: fmtDec(CFG.minSen, 2), maxMyr: fmtDec(CFG.maxSen, 2) },
  }];
}, { auth: true });

route('GET', '/v1/market/ticker', async ({ query }) => {
  const asset = vAsset(query.asset);
  const t = await hata.ticker(asset);
  return [200, { asset, bidMyr: fmtDec(t.bidE6, 6), askMyr: fmtDec(t.askE6, 6) }];
}, { auth: true });

// Step 1: price the payment. Nothing is sent to Hata yet.
route('POST', '/v1/quotes', async ({ user, body }) => {
  const asset = vAsset(body.asset), recipient = vRecipient(body.recipient);
  const note = body.note == null ? null : String(body.note).slice(0, 140);
  const amountSen = parseDec(String(body.myrAmount), 2);
  if (amountSen < BigInt(CFG.minSen) || amountSen > BigInt(CFG.maxSen)) throw new HttpError(400, 'amount_out_of_range');
  const grant = getGrant(user.id);
  if (!grant) throw new HttpError(409, 'hata_not_linked', 'Link your Hata account first');

  const feeSen = (amountSen * BigInt(CFG.feeBps) + 9999n) / 10000n;
  const totalSen = amountSen + feeSen;
  const { bidE6 } = await hata.ticker(asset);
  // floorE6 = bid minus safety buffer: the limit price sent to Hata, so a fill is always at or above it.
  // netFloorE6 = floor after Hata's taker fee: the crypto amount is sized on THIS price, so proceeds net of the
  // fee still cover total + 1 sen rounding cushion even when the fill lands exactly on the floor.
  const floorE6 = (bidE6 * BigInt(10000 - CFG.bufferBps)) / 10000n;
  const netFloorE6 = (floorE6 * BigInt(10000 - CFG.exchangeFeeBps)) / 10000n;
  const cryptoE8 = ((totalSen + 1n) * E12 + netFloorE6 - 1n) / netFloorE6;

  const bal = await hata.balances(grant); // advisory early check; Hata enforces it again when the order is placed
  if ((bal[asset] ?? 0n) < cryptoE8) throw new HttpError(402, 'insufficient_balance');

  const id = crypto.randomUUID(), now = Date.now(), expiresAt = now + CFG.quoteTtlMs;
  db.prepare(`INSERT INTO payments(id,user_id,status,asset,crypto_e8,myr_sen,fee_sen,price_e6,recipient,note,quote_expires_at,created_at,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, user.id, 'QUOTED', asset, Number(cryptoE8), Number(amountSen), Number(feeSen), Number(floorE6), recipient, note, expiresAt, now, now);
  return [201, {
    id, asset, cryptoAmount: fmtDec(cryptoE8, 8), myrAmount: fmtDec(amountSen, 2), feeMyr: fmtDec(feeSen, 2),
    totalMyr: fmtDec(totalSen, 2), floorRateMyr: fmtDec(floorE6, 6), exchangeFeeBps: CFG.exchangeFeeBps, recipient, note, expiresAt,
  }];
}, { auth: true });

// Step 2: the user approves. We send the sell order to THEIR Hata account, then the payment instruction. Safe to repeat.
route('POST', '/v1/payments/:id/confirm', async ({ user, params }) => {
  const p = getPayment(params.id);
  if (!p || p.user_id !== user.id) throw new HttpError(404, 'not_found');
  if (p.status !== 'QUOTED') return [200, pub(p)];
  if (Date.now() > p.quote_expires_at) {
    transition(p.id, 'QUOTED', 'EXPIRED');
    throw new HttpError(410, 'quote_expired');
  }
  const grant = getGrant(user.id);
  if (!grant) throw new HttpError(409, 'hata_not_linked', 'Link your Hata account first');
  const bal = await hata.balances(grant);
  if ((bal[p.asset] ?? 0n) < BigInt(p.crypto_e8)) throw new HttpError(402, 'insufficient_balance');
  if (!transition(p.id, 'QUOTED', 'SELLING')) return [200, pub(getPayment(p.id))]; // lost a race with another confirm
  audit('payment.authorised', { id: p.id, user: user.id });
  await advance(p.id);
  return [200, pub(getPayment(p.id))];
}, { auth: true });

route('GET', '/v1/payments/:id', async ({ user, params }) => {
  const p = getPayment(params.id);
  if (!p || p.user_id !== user.id) throw new HttpError(404, 'not_found');
  return [200, pub(p)];
}, { auth: true });

route('GET', '/v1/payments', async ({ user, query }) => {
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), 50);
  const rows = db.prepare("SELECT * FROM payments WHERE user_id=? AND status != 'QUOTED' ORDER BY created_at DESC LIMIT ?").all(user.id, limit);
  return [200, { payments: rows.map(pub) }];
}, { auth: true });

// Payout partner -> us: async payout result. Replay-protected by eventId.
route('POST', '/v1/webhooks/tng', async ({ req, raw, body }) => {
  if (!tng.verifyWebhook(req, raw)) throw new HttpError(401, 'bad_signature');
  if (!body.eventId || !body.ref) throw new HttpError(400, 'bad_event');
  const fresh = db.prepare('INSERT OR IGNORE INTO webhook_events(id,received_at) VALUES (?,?)').run(`tng:${body.eventId}`, Date.now()).changes === 1;
  if (fresh) {
    applyPayoutResult(String(body.ref), {
      status: body.status === 'SUCCESS' ? 'SUCCESS' : body.status === 'FAILED' ? 'FAILED' : 'PENDING',
      reason: body.reason, tngRef: body.tngRef,
    });
  }
  return [200, { ok: true }];
}, { limit: 'webhook' });

// Mock mode only: tops up the SIMULATED exchange account so you can try a payment. 404s everywhere else.
route('POST', '/v1/dev/mock-fund', async ({ user, body }) => {
  if (CFG.mode !== 'mock' || CFG.env === 'production') throw new HttpError(404, 'not_found');
  const asset = vAsset(body.asset), grant = getGrant(user.id);
  if (!grant) throw new HttpError(409, 'hata_not_linked');
  hata.mockFund(grant, asset, parseDec(String(body.amount), 8));
  return [200, { ok: true }];
}, { auth: true });

/* ───────────────────────── 10. BOOT ───────────────────────── */

function main() {
  assertConfig();
  initDb();
  ({ hata, tng } = CFG.mode === 'live' ? liveProviders() : mockProviders());
  const server = http.createServer(handle);
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  const timers = [
    setInterval(() => reconcile().catch((e) => log('error', 'reconcile failed', { err: e.message })), 30_000),
    setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.start > 120_000) buckets.delete(k); }, 60_000),
  ];
  timers.forEach((t) => t.unref());
  server.listen(CFG.port, () => log('info', 'listening', { port: CFG.port, mode: CFG.mode, env: CFG.env }));
  if (CFG.mode === 'live') log('warn', 'LIVE mode: confirm every ADAPTER block against your Hata / Touch n Go partner specs before moving funds');

  const shutdown = (sig) => {
    log('info', 'shutting down', { sig });
    server.close(() => { try { db.close(); } catch {} process.exit(0); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => log('error', 'unhandledRejection', { err: String(e) }));
}

if (require.main === module) main();
