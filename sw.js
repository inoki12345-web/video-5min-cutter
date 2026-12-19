// オフラインでも使えるようにするキャッシュ(動画データは一切保存しません)
const CACHE = "v5min-3";
const CORE = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest", "icons/icon.svg",
  "vendor/ffmpeg/index.js", "vendor/ffmpeg/classes.js", "vendor/ffmpeg/const.js", "vendor/ffmpeg/errors.js",
  "vendor/ffmpeg/utils.js", "vendor/ffmpeg/types.js", "vendor/ffmpeg/worker.js",
  "vendor/core/ffmpeg-core.js", "vendor/core/ffmpeg-core.wasm"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== "shared-files").map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// 他のアプリの「共有」から動画を受け取る(Android)。端末内の一時領域に置き、アプリが取り出したら消去
async function receiveShare(request) {
  const form = await request.formData();
  const files = form.getAll("videos").filter((f) => f && typeof f !== "string");
  const cache = await caches.open("shared-files");
  for (const k of await cache.keys()) await cache.delete(k);   // 前回の残りを消す
  let i = 0;
  for (const f of files) {
    await cache.put(new Request(`shared/${Date.now()}-${i++}`), new Response(f, {
      headers: { "Content-Type": f.type || "video/mp4", "X-File-Name": encodeURIComponent(f.name || `video${i}.mp4`) },
    }));
  }
  return Response.redirect(new URL("./?shared=" + files.length, self.registration.scope).href, 303);
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === "POST" && url.pathname.endsWith("/share-target")) {
    e.respondWith(receiveShare(e.request));
    return;
  }
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.includes("/vendor/")) {
    // 重い部品はキャッシュ優先(2回目以降は一瞬で起動)
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((res) => {
      const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res;
    })));
  } else {
    // 画面はネット優先(更新をすぐ反映)、オフライン時はキャッシュ
    e.respondWith(fetch(e.request).then((res) => {
      const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return res;
    }).catch(() => caches.match(e.request)));
  }
});
