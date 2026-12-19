// オフライン用キャッシュ + 共有の受け取り(動画データはキャッシュに保存しません)
const CACHE = "v5min-7";
// 重い部品(ffmpeg)は版が変わらない限り残す → アプリを更新してもオフラインで使える
const VENDOR = "v5min-vendor-ffmpeg-0.12.6";  // 部品はフォルダ名に版を含めるので、同じ名前のまま更新されることはない
// 起動に必要な小さいファイルだけ先に保存(重い部品は初回使用時に保存)→ すぐ使える状態になる
const CORE = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icons/icon.svg"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== VENDOR).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/* ---- 他のアプリの「共有」から動画を受け取る(Android) ----
   動画はコピーせず、そのままアプリの画面に手渡す(大きい動画でもすぐ進む) */
let pendingShare = null;     // Promise<File[]>
let shareDone = null;
self.addEventListener("message", (e) => {
  if (e.data?.type === "version") { e.source.postMessage({ type: "version", v: CACHE }); return; }
  if (e.data?.type !== "get-shared") return;
  const src = e.source;
  const p = pendingShare || Promise.resolve([]);
  pendingShare = null;
  e.waitUntil(p.catch(() => []).then((files) => {
    src.postMessage({ type: "shared-files", files });
    if (shareDone) { shareDone(); shareDone = null; }
  }));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "POST" && url.pathname.endsWith("/share-target")) {
    const req = e.request;
    pendingShare = req.formData().then((form) => form.getAll("videos").filter((f) => f && typeof f !== "string"));
    pendingShare.catch(() => {});
    // 転送(リダイレクト)せず、その場でアプリの画面を返す(失敗しにくい)
    e.respondWith((async () => {
      const scope = self.registration.scope;
      try {
        const cached = await caches.match(new URL("./", scope).href) || await caches.match(new URL("./index.html", scope).href);
        if (cached) return cached;
        const res = await fetch(new URL("./", scope).href, { cache: "no-cache" });
        if (res.ok) return res;
      } catch {}
      return Response.redirect(new URL("./?shared=1", scope).href, 303);
    })());
    // 画面が受け取りに来るまで(最大3分)待機
    e.waitUntil(new Promise((ok) => { shareDone = ok; setTimeout(ok, 180000); }));
    return;
  }
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.includes("/vendor/")) {
    // 重い部品はキャッシュ優先(2回目以降は一瞬で起動)
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VENDOR).then((c) => c.put(e.request, copy)); }
      return res;
    })));
  } else {
    // 画面はネット優先(毎回サーバーに最新か確認)、オフライン時はキャッシュ
    e.respondWith(fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })));
  }
});
