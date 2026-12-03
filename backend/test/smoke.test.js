'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const TNG_SECRET = 't'.repeat(32);
const DB_FILE = path.join(os.tmpdir(), `hicore-test-${process.pid}.db`);
let child;

const call = async (method, p, { token, body, headers, base = BASE } = {}) => {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
};
const sign = (secret, raw, ts = Date.now()) => ({
  'x-timestamp': String(ts),
  'x-signature': crypto.createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex'),
});

async function startServer(port, extraEnv = {}) {
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env, PORT: String(port), DB_PATH: ':memory:', PROVIDER_MODE: 'mock', NODE_ENV: 'test',
      JWT_SECRET: 'j'.repeat(40), TNG_WEBHOOK_SECRET: TNG_SECRET, RATE_LIMIT_AUTH: '200', ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => d.toString().includes('listening') && resolve());
    proc.on('exit', (c) => reject(new Error(`server exited early (${c})`)));
  });
  return proc;
}
before(async () => { child = await startServer(PORT, { DB_PATH: DB_FILE }); });
after(() => { child.kill(); for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) fs.rmSync(f, { force: true }); });

// Registers a user, links their (mock) Hata account and, optionally, funds it with crypto at the exchange.
async function newUser(email, { base = BASE, fund = '100', link = true } = {}) {
  const r = await call('POST', '/v1/auth/register', { base, body: { email, password: 'correct-horse-battery' } });
  assert.equal(r.status, 201);
  const token = r.json.token;
  if (link) {
    assert.equal((await call('POST', '/v1/hata/link', { base, token, body: { authCode: 'demo-code' } })).status, 200);
    if (fund) await call('POST', '/v1/dev/mock-fund', { base, token, body: { asset: 'USDT', amount: fund } });
  }
  return token;
}
const quote = (token, recipient, myrAmount = '25.00', base = BASE) =>
  call('POST', '/v1/quotes', { base, token, body: { asset: 'USDT', myrAmount, recipient, note: 'test' } });
const bal = async (token, base = BASE) => (await call('GET', '/v1/me', { base, token })).json.balances;

test('auth: rejects missing/forged tokens and bad logins', async () => {
  assert.equal((await call('GET', '/v1/me')).status, 401);
  assert.equal((await call('GET', '/v1/me', { token: 'a.b.c' })).status, 401);
  const r = await call('POST', '/v1/auth/login', { body: { email: 'nobody@example.com', password: 'whatever-long-pass' } });
  assert.equal(r.status, 401);
});

test('bridge: payments are blocked until the user links their own Hata account', async () => {
  const t = await newUser('nolink@example.com', { link: false });
  const me = (await call('GET', '/v1/me', { token: t })).json;
  assert.equal(me.hata.linked, false);
  assert.equal(me.balances, null);
  const q = await quote(t, '+60123456789');
  assert.equal(q.status, 409);
  assert.equal(q.json.error.code, 'hata_not_linked');
});

test('happy path: quote -> confirm -> PAID, paid from the user’s own Hata account', async () => {
  const t = await newUser('happy@example.com');
  const before = await bal(t);
  assert.equal(before.USDT, '100.00000000');
  const q = await quote(t, '+60123456789');
  assert.equal(q.status, 201);
  assert.equal(q.json.totalMyr, '25.20'); // 25.00 + 0.80% fee (ceil)
  const c = await call('POST', `/v1/payments/${q.json.id}/confirm`, { token: t });
  assert.equal(c.json.status, 'PAID');
  const after = await bal(t);
  assert.ok(Number(after.USDT) < 100 && Number(after.USDT) > 90);
  assert.ok(Number(after.MYR) >= 0 && Number(after.MYR) < 0.5); // only a small price surplus remains, in their Hata account
  // idempotent replay: no second sale
  const again = await call('POST', `/v1/payments/${q.json.id}/confirm`, { token: t });
  assert.equal(again.json.status, 'PAID');
  assert.equal((await bal(t)).USDT, after.USDT);
});

test('insufficient balance at Hata -> 402 and nothing is sent', async () => {
  const t = await newUser('poor@example.com', { fund: null });
  const q = await quote(t, '+60123456789');
  assert.equal(q.status, 402);
  assert.equal(q.json.error.code, 'insufficient_balance');
  assert.equal((await call('GET', '/v1/payments', { token: t })).json.payments.length, 0);
});

test('payout failure -> NOT_PAID, and the ringgit simply stays in the user’s Hata account', async () => {
  const t = await newUser('notpaid@example.com');
  const q = await quote(t, 'FAIL0001');
  const c = await call('POST', `/v1/payments/${q.json.id}/confirm`, { token: t });
  assert.equal(c.json.status, 'NOT_PAID');
  assert.equal(c.json.failReason, 'RECIPIENT_REJECTED');
  assert.ok(Number((await bal(t)).MYR) >= 25.2); // sold, merchant not paid, value still theirs at Hata
});

test('pending payout resolves through a signed webhook; replay is ignored', async () => {
  const t = await newUser('pending@example.com');
  const q = await quote(t, 'PEND0001');
  const c = await call('POST', `/v1/payments/${q.json.id}/confirm`, { token: t });
  assert.equal(c.json.status, 'PAYOUT_PENDING');
  assert.equal((await call('POST', `/v1/hata/unlink`, { token: t })).status, 409); // cannot unlink mid-payment

  const raw = JSON.stringify({ eventId: 'evt-1', ref: q.json.id, status: 'SUCCESS', tngRef: 'tng-1' });
  const bad = await call('POST', '/v1/webhooks/tng', { body: raw, headers: sign('wrong'.repeat(8), raw) });
  assert.equal(bad.status, 401);
  assert.equal((await call('POST', '/v1/webhooks/tng', { body: raw, headers: sign(TNG_SECRET, raw) })).status, 200);
  assert.equal((await call('GET', `/v1/payments/${q.json.id}`, { token: t })).json.status, 'PAID');
  assert.equal((await call('POST', '/v1/webhooks/tng', { body: raw, headers: sign(TNG_SECRET, raw, Date.now() - 3_600_000) })).status, 401);
  assert.equal((await call('POST', '/v1/webhooks/tng', { body: raw, headers: sign(TNG_SECRET, raw) })).status, 200);
});

test('quote sizing includes the exchange taker fee (proceeds net of fee still cover the payment)', async () => {
  const t = await newUser('fee@example.com');
  const q = (await quote(t, '+60123456789', '100.00')).json;
  const net = Number(q.cryptoAmount) * Number(q.floorRateMyr) * (1 - q.exchangeFeeBps / 10000);
  assert.equal(q.exchangeFeeBps, 25);
  assert.ok(net >= Number(q.totalMyr) + 0.01 - 1e-6, `net ${net} < total ${q.totalMyr} + 1 sen`);
});

test('exchange fee far above the allowance: sold but not paid out, proceeds stay in the Hata account (PROCEEDS_SHORT)', async () => {
  const port = PORT + 1, base = `http://127.0.0.1:${port}`;
  const srv = await startServer(port, { MOCK_TAKER_FEE_BPS: '300' }); // 3% fee vs 0.25% allowance + 0.40% buffer
  try {
    const token = await newUser('short@example.com', { base });
    const q = await quote(token, '+60123456789', '25.00', base);
    const c = await call('POST', `/v1/payments/${q.json.id}/confirm`, { base, token });
    assert.equal(c.json.status, 'NOT_PAID');
    assert.equal(c.json.failReason, 'PROCEEDS_SHORT');
    const b = await bal(token, base);
    assert.ok(Number(b.MYR) > 23 && Number(b.MYR) < 25.2, `MYR at Hata: ${b.MYR}`);
    assert.ok(Number(b.USDT) < 100);
  } finally { srv.kill(); }
});

test('validation and isolation', async () => {
  const a = await newUser('a@example.com'), b = await newUser('b@example.com');
  assert.equal((await quote(a, '+60123456789', '0.001')).status, 400);
  assert.equal((await quote(a, '+60123456789', '99999')).status, 400);
  assert.equal((await quote(a, 'x')).status, 400);
  const q = await quote(a, '+60123456789');
  assert.equal((await call('POST', `/v1/payments/${q.json.id}/confirm`, { token: b })).status, 404);
  assert.equal((await call('POST', '/v1/auth/register', { body: '{not json' })).status, 400);
});

test('no custody: no ledger or deposit tables, deposit/faucet routes are gone, Hata grants are encrypted at rest', async () => {
  const t = await newUser('custody@example.com');
  assert.equal((await call('GET', '/v1/wallet/deposit-address?asset=USDT', { token: t })).status, 404);
  assert.equal((await call('POST', '/v1/dev/faucet', { token: t, body: { asset: 'USDT', amount: '1' } })).status, 404);
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(!tables.includes('ledger') && !tables.includes('deposit_addresses'), `tables: ${tables}`);
    for (const row of db.prepare('SELECT enc FROM hata_grants').all()) {
      assert.ok(row.enc.startsWith('g1$') && !row.enc.includes('mock-grant'), 'grant must be encrypted');
    }
  } finally { db.close(); }
  // unlink removes the authorisation and blocks further payments
  assert.equal((await call('POST', '/v1/hata/unlink', { token: t })).status, 200);
  assert.equal((await quote(t, '+60123456789')).json.error.code, 'hata_not_linked');
});

test('web app access: CORS allows only the configured origin, including the preflight', async () => {
  const port = PORT + 2, base = `http://127.0.0.1:${port}`;
  const srv = await startServer(port, { CORS_ORIGINS: 'https://app.example.com' });
  try {
    const pre = await fetch(`${base}/v1/me`, { method: 'OPTIONS', headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
    const bad = await fetch(`${base}/v1/me`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'GET' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    const get = await fetch(`${base}/healthz`, { headers: { Origin: 'https://app.example.com' } });
    assert.equal(get.headers.get('access-control-allow-origin'), 'https://app.example.com');
  } finally { srv.kill(); }
});
