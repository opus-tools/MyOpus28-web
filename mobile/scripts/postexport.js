#!/usr/bin/env node
/**
 * Run after `expo export --platform web` (npm run build:web does both).
 *  - makes the web build installable (web app manifest, icons, service worker)
 *  - writes dist/download.html: the page that links to the Android APK
 *  - writes dist/_headers: security headers for Cloudflare Pages / Netlify (CSP starts in report-only mode)
 * Safe to run more than once.
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dist = process.env.DIST_DIR ? path.resolve(process.env.DIST_DIR) : path.join(root, 'dist');
const API_URL = process.env.EXPO_PUBLIC_API_URL || '';
const APK_URL = process.env.APK_URL || 'https://github.com/OWNER/REPO/releases/latest/download/hicore-opus28.apk';
const APK_SHA256 = process.env.APK_SHA256 || '';
const THEME = '#12152B';

const indexPath = path.join(dist, 'index.html');
if (!fs.existsSync(indexPath)) {
  console.error('dist/index.html not found. Run `npx expo export --platform web` first.');
  process.exit(1);
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 1. icons
fs.mkdirSync(path.join(dist, 'icons'), { recursive: true });
for (const n of [192, 512]) fs.copyFileSync(path.join(root, 'assets', 'pwa', `icon-${n}.png`), path.join(dist, 'icons', `icon-${n}.png`));

// 2. manifest
fs.writeFileSync(path.join(dist, 'manifest.webmanifest'), JSON.stringify({
  name: 'Hicore Opus28', short_name: 'Hicore', description: 'Spend crypto where Touch \u2019n Go is accepted.',
  start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: THEME, theme_color: THEME,
  icons: [
    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
  ],
}, null, 2));

// 3. service worker: cache the app shell only. Never touches the API (a different origin) or non-GET requests.
fs.writeFileSync(path.join(dist, 'sw.js'), `const CACHE = 'hicore-shell-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.add('/'))); });
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin) return;
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then((res) => { caches.open(CACHE).then((c) => c.put('/', res.clone())); return res; }).catch(() => caches.match('/')));
    return;
  }
  e.respondWith(caches.match(r).then((hit) => hit || fetch(r).then((res) => {
    if (res.ok && u.pathname.startsWith('/_expo/static/')) caches.open(CACHE).then((c) => c.put(r, res.clone()));
    return res;
  })));
});
`);

// 4. patch index.html
let html = fs.readFileSync(indexPath, 'utf8');
if (!html.includes('manifest.webmanifest')) {
  html = html.replace('</head>',
    `<link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="${THEME}">` +
    `<link rel="apple-touch-icon" href="/icons/icon-192.png"><meta name="apple-mobile-web-app-capable" content="yes"></head>`);
  html = html.replace('</body>',
    `<script>if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){})})}</script></body>`);
  fs.writeFileSync(indexPath, html);
}

// 5. APK download page
fs.writeFileSync(path.join(dist, 'download.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download Hicore Opus28 for Android</title>
<style>
:root{--bg:#F3F4FB;--card:#fff;--text:#14172E;--muted:#636A93;--line:#DDE0F0;--brand:#8A5A00;--accent:#F2B544;--ink:#2A1D00}
@media (prefers-color-scheme:dark){:root{--bg:#12152B;--card:#1B1F3D;--text:#ECEFF8;--muted:#8A90B8;--line:#2C3160;--brand:#F2B544}}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,"Segoe UI",sans-serif;display:flex;justify-content:center}
main{max-width:520px;width:100%;padding:28px 20px 48px}
h1{color:var(--brand);margin:0 0 4px}.m{color:var(--muted)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:18px 0}
a.btn{display:block;text-align:center;background:var(--accent);color:var(--ink);font-weight:700;text-decoration:none;border-radius:12px;padding:15px}
a.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}
code{word-break:break-all;font-size:13px}ol{padding-left:20px}
</style></head><body><main>
<h1>Hicore Opus28</h1><p class="m">Spend crypto where Touch \u2019n Go is accepted. Your crypto and ringgit stay in your own Hata account.</p>
<a class="btn" href="${esc(APK_URL)}" download>Download for Android (.apk)</a>
<div class="card"><b>Install steps</b><ol>
<li>Open the downloaded file on your phone.</li>
<li>If asked, allow your browser or file manager to install unknown apps (Settings &gt; Apps &gt; Special access).</li>
<li>Tap Install, then open Hicore Opus28.</li></ol>
${APK_SHA256 ? `<p class="m">SHA-256 of the file, so you can verify it:<br><code>${esc(APK_SHA256)}</code></p>` : ''}
<p class="m">Only install the file from this page. Android may warn you because the app is not from the Play Store.</p></div>
<a class="btn ghost" href="/">Or use it in your browser</a>
</main></body></html>
`);

// 6. security headers (Cloudflare Pages and Netlify both read _headers)
let apiOrigin = '';
try { apiOrigin = API_URL ? new URL(API_URL).origin : ''; } catch {}
fs.writeFileSync(path.join(dist, '_headers'), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ${apiOrigin}; frame-ancestors 'none'; base-uri 'self'
/sw.js
  Cache-Control: no-cache
`);
console.log('Web build ready in', dist, '(PWA manifest, service worker, download.html, _headers)');
