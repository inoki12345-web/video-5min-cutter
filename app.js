import { FFmpeg } from "./vendor/ffmpeg/index.js";

/* ================= 定数・小物 ================= */
const LIMIT = 300;      // 送信上限(秒)
const SAFE_MAX = 298;   // 高速モードでこれを超えたら作り直す
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const fmt = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
};
const fmtCs = (t) => {
  t = Math.max(0, t);
  const m = Math.floor(t / 60), s = t - m * 60;
  return m + ":" + s.toFixed(2).padStart(5, "0");
};
const mb = (b) => (b / 1048576).toFixed(1) + " MB";
const natSort = (a, b) => a.localeCompare(b, "ja", { numeric: true, sensitivity: "base" });
const stemOf = (name) => name.replace(/\.[^.]+$/, "");
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/* ================= 長さの選択肢 ================= */
const LEN_OPTS = [[295, "4分55秒(おすすめ)"], [290, "4分50秒"], [280, "4分40秒"], [240, "4分"], [180, "3分"], [60, "1分"]];
let segLen = +(localStorage.getItem("segLen") || 295);
document.querySelectorAll(".segLen").forEach((sel) => {
  sel.innerHTML = LEN_OPTS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
  sel.value = segLen;
  sel.addEventListener("change", () => {
    segLen = +sel.value; localStorage.setItem("segLen", segLen);
    document.querySelectorAll(".segLen").forEach((s) => (s.value = segLen));
  });
});

/* ================= タブ ================= */
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === b));
  $("tab-quick").hidden = b.dataset.tab !== "quick";
  $("tab-edit").hidden = b.dataset.tab !== "edit";
  if (b.dataset.tab === "edit") layoutVideo();
}));

/* ================= ffmpeg ================= */
let ff = null;
let mountedKey = "";
let busy = false;

async function getFF() {
  if (ff) return ff;
  setStatus("準備中…(初回は少し時間がかかります)");
  const base = new URL("./vendor/core/", location.href).href;
  await prefetchCore(base + "ffmpeg-core.wasm");
  setStatus("準備中…");
  const f = new FFmpeg();
  await f.load({ coreURL: base + "ffmpeg-core.js", wasmURL: base + "ffmpeg-core.wasm" });
  await f.createDir("/in");
  await f.createDir("/w");
  ff = f; mountedKey = "";
  return f;
}

// 初回だけ動画処理の部品(約32MB)をダウンロード。進み具合を表示する
async function prefetchCore(url) {
  try {
    if ("caches" in window && await caches.match(url)) return;   // 2回目以降は保存済み
    const res = await fetch(url);
    const total = 32129114;   // 圧縮転送されても実サイズで計算
    if (!res.body) { await res.arrayBuffer(); return; }
    const reader = res.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      setStatus(`初回のみ:動画処理の部品をダウンロード中… ${Math.min(99, Math.round(100 * got / total))}%(約32MB・Wi-Fi推奨)`);
      setBar(got / total);
    }
  } catch { /* 失敗しても本読み込みで再試行される */ }
}

// ffmpeg を実行(ログ収集 + 進捗)
async function run(args, onTime) {
  const lines = [];
  const onLog = ({ message }) => {
    lines.push(message);
    if (onTime) {
      const m = message.match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (m) onTime(+m[1] * 3600 + +m[2] * 60 + parseFloat(m[3]));
    }
  };
  ff.on("log", onLog);
  let code;
  try { code = await ff.exec(args); } finally { ff.off("log", onLog); }
  return { code, log: lines.join("\n") };
}

function parseProbe(log) {
  const d = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const v = log.match(/Video:\s*(\w+)[^\n]*?,\s(\d{2,5})x(\d{2,5})/);
  const fps = log.match(/,\s([\d.]+)\s(?:fps|tbr)/);
  const rot = log.match(/rotation of (-?[\d.]+) degrees/);
  const a = log.match(/Audio:\s*(\w+)/);
  const w = v ? +v[2] : 0, h = v ? +v[3] : 0;
  const r = rot ? ((Math.round(parseFloat(rot[1])) % 360) + 360) % 360 : 0;
  const sideways = r === 90 || r === 270;
  return {
    duration: d ? +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]) : NaN,
    vcodec: v ? v[1] : "", w, h, rot: r,
    dw: sideways ? h : w, dh: sideways ? w : h,     // 表示上の幅・高さ
    fps: fps ? Math.min(120, parseFloat(fps[1])) || 30 : 30,
    acodec: a ? a[1] : "", hasAudio: !!a,
  };
}
async function probe(path) { return parseProbe((await run(["-hide_banner", "-i", path])).log); }

async function ensureMounted(sources) {
  const key = sources.map((s) => s.id).join(",");
  if (key === mountedKey) return;
  try { await ff.unmount("/in"); } catch {}
  await ff.mount("WORKERFS", { files: sources.map((s) => s.file) }, "/in");
  mountedKey = key;
}

async function clearWork() {
  try { for (const n of await ff.listDir("/w")) if (!n.isDir) await ff.deleteFile("/w/" + n.name); } catch {}
}

/* ================= 素材 ================= */
let srcSeq = 0;
function makeSource(file) {
  const id = ++srcSeq;
  const ext = (file.name.match(/\.[^.]+$/) || [".mp4"])[0].toLowerCase();
  return {
    id, origName: file.name,
    file: new File([file], `s${id}${ext}`, { type: file.type }),  // 同名ファイル対策
    path: `/in/s${id}${ext}`, url: null, info: null,
  };
}
async function probeSources(list, all) {
  await getFF();
  await ensureMounted(all);
  for (const s of list) {
    setStatus(`読み込み中… ${s.origName}`);
    s.info = await probe(s.path);
    if (!isFinite(s.info.duration) || s.info.duration <= 0 || !s.info.w)
      throw new Error(`「${s.origName}」を動画として読み込めませんでした`);
  }
}

/* ================= 進捗表示 ================= */
function setStatus(t, cls = "") { $("status").textContent = t; $("status").className = cls; }
function showProgress(on) {
  $("progCard").hidden = !on;
  $("bar").value = 0;
  if (on) { $("bar").removeAttribute("value"); }
}
function setBar(v) { $("bar").value = Math.max(0, Math.min(1, v)); }
function lock(on) {
  busy = on;
  ["quickBtn", "exportBtn", "addBtn", "addBtn0"].forEach((id) => ($(id).disabled = on));
}

$("cancelBtn").addEventListener("click", () => {
  if (activeConv) { activeConv.cancel().catch(() => {}); }
  if (!ff) return;
  try { ff.terminate(); } catch {}
  ff = null; mountedKey = "";
});

/* ================= 結果 ================= */
let results = [];
function clearResults() {
  results.forEach((r) => URL.revokeObjectURL(r.url));
  results = [];
  $("out").innerHTML = "";
  $("outCard").hidden = true;
}
const canShare = (files) => { try { return !!navigator.canShare && navigator.canShare({ files }); } catch { return false; } };
const toFile = (r) => new File([r.blob], r.name, { type: "video/mp4" });
function download(r) {
  const a = document.createElement("a");
  a.href = r.url; a.download = r.name;
  document.body.appendChild(a); a.click(); a.remove();
}
// Chrome(Android)の共有は「1回に合計50MB・10ファイルまで」の制限がある
const SHARE_MAX_BYTES = 50 * 1024 * 1024, SHARE_MAX_FILES = 10;
function shareNotice(msg) {
  const n = $("shareMsg");
  n.textContent = msg; n.hidden = false;
  n.scrollIntoView({ behavior: "smooth", block: "center" });
}
async function shareFiles(list) {
  $("shareMsg").hidden = true;
  const total = list.reduce((a, r) => a + r.blob.size, 0);
  if (!canShare([new File([], "a.mp4", { type: "video/mp4" })])) {
    shareNotice("この端末・ブラウザでは共有ボタンが使えません。「保存」してから、写真アプリなどから送ってください。");
    return;
  }
  if (total > SHARE_MAX_BYTES || list.length > SHARE_MAX_FILES) {
    shareNotice(list.length > SHARE_MAX_FILES
      ? `共有は1回に${SHARE_MAX_FILES}本までです。1本ずつ共有してください。`
      : `ファイルが大きすぎて共有できません(${mb(total)})。ブラウザの共有は1回に50MBまでです。\n` +
        "→「LINE用に軽くする」にチェックを入れて作り直すか、「保存」してからギャラリーやファイルアプリから送ってください。");
    return;
  }
  try { await navigator.share({ files: list.map(toFile) }); }
  catch (e) {
    if (e.name === "AbortError") return;
    shareNotice(`共有できませんでした(${e.name})。「保存」してから写真アプリなどから送ってください。`);
  }
}
function addResult(r) {
  $("outCard").hidden = false;
  const li = document.createElement("li");
  const over = r.duration > LIMIT;
  li.innerHTML = `<div><div class="name"></div><div class="meta"></div></div><div class="btns"></div>`;
  li.querySelector(".name").textContent = r.name;
  const meta = li.querySelector(".meta");
  meta.textContent = `${fmt(r.duration)} ・ ${mb(r.blob.size)}${over ? " ・ 5分超" : ""}`;
  if (over) meta.classList.add("warn");
  const btns = li.querySelector(".btns");
  if (canShare([new File([], r.name, { type: "video/mp4" })])) {
    const s = document.createElement("button");
    s.className = "accent"; s.textContent = "共有"; s.onclick = () => shareFiles([r]);
    btns.appendChild(s);
  }
  const d = document.createElement("button");
  d.textContent = "保存"; d.onclick = () => download(r);
  btns.appendChild(d);
  $("out").appendChild(li);
}
$("shareAll").addEventListener("click", () => shareFiles(results));
$("saveAll").addEventListener("click", async () => { for (const r of results) { download(r); await sleep(400); } });
if (!canShare([new File([], "a.mp4", { type: "video/mp4" })])) $("shareAll").hidden = true;

async function collect(path, name) {
  const dur = (await probe(path)).duration;
  const data = await ff.readFile(path);
  await ff.deleteFile(path);
  let blob = new Blob([data.buffer], { type: "video/mp4" });
  if (lightMode && blob.size > LIGHT_MAX) blob = await compressForLine(blob, dur, name);
  const r = { name, blob, url: URL.createObjectURL(blob), duration: dur };
  results.push(r); addResult(r);
}

/* ================= LINE用に軽くする(1本50MB以下 → 共有ボタンで直接送れる) ================= */
const LIGHT_MAX = 48 * 1024 * 1024;          // 共有の上限50MBに余裕を持たせる
let lightMode = localStorage.getItem("lightMode") !== "0";
document.querySelectorAll(".lightChk").forEach((c) => {
  c.checked = lightMode;
  c.addEventListener("change", () => {
    lightMode = c.checked; localStorage.setItem("lightMode", lightMode ? "1" : "0");
    document.querySelectorAll(".lightChk").forEach((x) => (x.checked = lightMode));
  });
});
let mbLib = null;
const loadMB = async () => (mbLib ||= await import("./vendor/mediabunny-1.66.8/mediabunny.min.mjs"));

// 目標サイズに収まる映像のビットレート(bps)
function lightBitrate(dur, audioBps, factor = 1) {
  const budget = (LIGHT_MAX * 8) / Math.max(dur, 1);
  return Math.round(Math.max(250e3, Math.min(2.5e6, (budget - audioBps - 40e3) * factor)));
}

async function compressForLine(blob, dur, name) {
  const label = name.replace(/\.mp4$/, "");
  let out = null;
  if (typeof VideoEncoder !== "undefined") {
    try { out = await compressHW(blob, dur, label); } catch (e) { console.warn("HW compress failed", e); out = null; }
  }
  if (!out) out = await compressFF(blob, dur, label);
  return out.size < blob.size ? out : blob;
}

// スマホの動画処理チップ(WebCodecs)で縮める:速い
async function compressHW(blob, dur, label) {
  const M = await loadMB();
  for (let factor = 1; factor >= 0.5; factor -= 0.2) {
    const input = new M.Input({ source: new M.BlobSource(blob), formats: M.ALL_FORMATS });
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error("no video");
    const at = await input.getPrimaryAudioTrack();
    let aBps = 0;
    if (at) { try { aBps = (await at.computePacketStats(200)).averageBitrate || 160e3; } catch { aBps = 160e3; } }
    const dw = await vt.getDisplayWidth(), dh = await vt.getDisplayHeight();
    const k = Math.min(1, 720 / Math.min(dw, dh));
    const w = even(dw * k), h = even(dh * k);
    const vbit = lightBitrate(dur, aBps, factor);
    const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: "in-memory" }), target: new M.BufferTarget() });
    const conv = await M.Conversion.init({
      input, output, showWarnings: false,
      video: { width: w, height: h, fit: "contain", frameRate: 30, codec: "avc", keyFrameInterval: 2,
               quality: new M.Quality({ bitrate: vbit, bitrateMode: "constant" }) },
    });
    if (!conv.isValid) throw new Error("conversion not valid: " + JSON.stringify(conv.discardedTracks.map((d) => d.reason)));
    conv.onProgress = (p) => {
      setStatus(`LINE用に軽くしています… ${label}  ${Math.round(p * 100)}%`);
      setBar(p);
    };
    activeConv = conv;
    try { await conv.execute(); } finally { activeConv = null; }
    const res = new Blob([output.target.buffer], { type: "video/mp4" });
    if (res.size <= LIGHT_MAX) return res;
  }
  throw new Error("still too large");
}
let activeConv = null;

// 予備:ffmpeg で縮める(遅いが、どのブラウザでも動く)
async function compressFF(blob, dur, label) {
  await ff.writeFile("/w/lin.mp4", new Uint8Array(await blob.arrayBuffer()));
  const info = await probe("/w/lin.mp4");
  const k = Math.min(1, 720 / Math.min(info.dw, info.dh));
  const vbit = lightBitrate(dur, 96e3, 0.95);
  const r = await run(["-hide_banner", "-y", "-i", "/w/lin.mp4", "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=${even(info.dw * k)}:${even(info.dh * k)},fps=30`,
    "-c:v", "libx264", "-preset", "ultrafast", "-b:v", String(vbit), "-maxrate", String(vbit), "-bufsize", String(vbit * 2),
    "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "/w/lout.mp4"], (t) => {
      setBar(t / dur);
      setStatus(`LINE用に軽くしています… ${label}  ${Math.round(100 * t / dur)}%(この端末では時間がかかります)`);
    });
  await ff.deleteFile("/w/lin.mp4");
  if (r.code !== 0) throw new Error("軽くする処理に失敗しました");
  const data = await ff.readFile("/w/lout.mp4");
  await ff.deleteFile("/w/lout.mp4");
  return new Blob([data.buffer], { type: "video/mp4" });
}

/* ================= 処理:高速(劣化なし) ================= */
// 無劣化で切り出し(音声がmp4に入らない形式ならAACに変換)
async function copyCut(input, info, ss, t, out) {
  const base = ["-hide_banner", "-y", "-ss", ss.toFixed(3), "-i", input];
  if (t != null) base.push("-t", t.toFixed(3));
  base.push("-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy");
  if (info.vcodec === "hevc") base.push("-tag:v", "hvc1");
  const tail = ["-avoid_negative_ts", "make_zero", "-movflags", "+faststart", out];
  let r = await run([...base, "-c:a", "copy", ...tail]);
  if (r.code !== 0 && info.hasAudio) r = await run([...base, "-c:a", "aac", "-b:a", "160k", ...tail]);
  if (r.code !== 0) throw new Error("処理に失敗しました(この動画形式には未対応の可能性があります)");
}

// 時刻 x 以前で一番近いキーフレーム(映像の区切り)の時刻を調べる。わからなければ NaN
async function keyBefore(input, x) {
  const r = await run(["-hide_banner", "-y", "-ss", x.toFixed(3), "-i", input, "-map", "0:v:0", "-c", "copy",
    "-frames:v", "1", "-avoid_negative_ts", "disabled", "-f", "framecrc", "/w/k.txt"]);
  if (r.code !== 0) return NaN;
  try {
    const txt = new TextDecoder().decode(await ff.readFile("/w/k.txt"));
    await ff.deleteFile("/w/k.txt");
    const tb = txt.match(/#tb 0:\s*(\d+)\/(\d+)/);
    const row = txt.split("\n").find((l) => /^\s*0,/.test(l));
    if (!tb || !row) return NaN;
    const pts = +row.split(",")[2];
    return x + (pts * +tb[1]) / +tb[2];   // 出力の時刻は x からの相対値
  } catch { return NaN; }
}

// 1つの動画を5分以内に無劣化で分割(区切りはキーフレームぴったり → 重複・欠けなし)
async function splitCopy(input, info, stem, p0 = 0, pw = 1) {
  const total = info.duration;
  const est = Math.ceil(total / segLen);
  let start = 0, idx = 1;
  while (start < total - 0.5) {
    let len = Math.min(segLen, total - start), dur, tries = 0;
    const ss = start > 0 ? start + 0.001 : 0;   // start はキーフレーム位置
    let next = null;
    if (start + segLen < total - 0.5) {
      const k = await keyBefore(input, start + segLen);
      if (k > start + 1 && k <= start + segLen + 0.01) { next = k; len = k - start - 0.5 / (info.fps || 30); }
    }
    for (;;) {
      setStatus(`${idx} / ${est} 本目を作成中…`);
      await copyCut(input, info, ss, len, "/w/seg.mp4");
      dur = (await probe("/w/seg.mp4")).duration;
      if (!(dur > SAFE_MAX) || tries >= 4) break;
      len = Math.max(30, len - (dur - (SAFE_MAX - 3)));   // キーフレームの都合で超えた → 短くして作り直す
      next = null; tries++;
    }
    await collect("/w/seg.mp4", `${stem}_${String(idx).padStart(2, "0")}.mp4`);
    start = next ?? start + len; idx++;
    setBar(p0 + pw * start / total);
  }
}

// 区間をつなげて(無劣化)から分割
async function exportFast(pieces, stem) {
  const whole = pieces.length === 1 && pieces[0].start <= 0.01 && pieces[0].end >= pieces[0].src.info.duration - 0.01;
  if (whole) return splitCopy(pieces[0].src.path, pieces[0].src.info, stem);
  const list = [];
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    setStatus(`つなげる準備中… ${i + 1} / ${pieces.length}`);
    const out = `/w/p${i}.mp4`;
    const isWhole = p.start <= 0.01 && p.end >= p.src.info.duration - 0.01;
    await copyCut(p.src.path, p.src.info, p.start, isWhole ? null : p.end - p.start, out);
    list.push(`file '${out}'`);
    setBar(0.3 * (i + 1) / pieces.length);
  }
  await ff.writeFile("/w/list.txt", new TextEncoder().encode(list.join("\n")));
  setStatus("つなげています…");
  const info0 = pieces[0].src.info;
  const args = ["-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", "/w/list.txt", "-c", "copy"];
  if (info0.vcodec === "hevc") args.push("-tag:v", "hvc1");
  const r = await run([...args, "-movflags", "+faststart", "/w/joined.mp4"]);
  for (let i = 0; i < pieces.length; i++) await ff.deleteFile(`/w/p${i}.mp4`);
  if (r.code !== 0) throw new Error("つなげる処理に失敗しました");
  const info = await probe("/w/joined.mp4");
  await splitCopy("/w/joined.mp4", { ...info0, ...info }, stem, 0.3, 0.7);
  await ff.deleteFile("/w/joined.mp4");
}

/* ================= 処理:再エンコード(コマ単位・回転など) ================= */
function canvasSize(pieces, opt) {
  const p = pieces[0], i = p.src.info;
  const side = p.rot === 90 || p.rot === 270;
  let w = side ? i.dh : i.dw, h = side ? i.dw : i.dh;
  const want = opt.orient;
  if ((want === "portrait" && w > h) || (want === "landscape" && h > w)) {
    // 向きを強制:元の比率を縦横入れ替え
    [w, h] = [h, w];
  }
  if (opt.res !== "orig") {
    const s = +opt.res, k = s / Math.min(w, h);
    if (k < 1) { w *= k; h *= k; }
  }
  return [even(w), even(h)];
}

async function exportEncode(pieces, stem, opt) {
  const [W, H] = canvasSize(pieces, opt);
  const fps = Math.min(30, Math.round(Math.max(...pieces.map((p) => p.src.info.fps)))) || 30;
  const args = ["-hide_banner", "-y"];
  const fl = [];
  let total = 0, cat = "";
  pieces.forEach((p, i) => {
    const info = p.src.info, half = 0.5 / info.fps;
    const d = p.end - p.start, od = d / p.speed;
    total += od;
    args.push("-ss", Math.max(0, p.start - half).toFixed(4), "-t", d.toFixed(4), "-i", p.src.path);
    const v = [];
    if (p.rot === 90) v.push("transpose=1");
    else if (p.rot === 180) v.push("hflip,vflip");
    else if (p.rot === 270) v.push("transpose=2");
    if (p.flip) v.push("hflip");
    v.push(`setpts=(PTS-STARTPTS)/${p.speed}`, `fps=${fps}`);
    if (opt.fit === "fill") v.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`);
    else v.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`);
    v.push("setsar=1", "format=yuv420p");
    fl.push(`[${i}:v:0]${v.join(",")}[v${i}]`);
    const af = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
    if (info.hasAudio && !p.mute) {
      fl.push(`[${i}:a:0]asetpts=PTS-STARTPTS${p.speed !== 1 ? ",atempo=" + p.speed : ""},${af},apad,atrim=duration=${od.toFixed(4)}[a${i}]`);
    } else {
      fl.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${od.toFixed(4)},${af}[a${i}]`);
    }
    cat += `[v${i}][a${i}]`;
  });
  fl.push(`${cat}concat=n=${pieces.length}:v=1:a=1[v][a]`);
  const seg = segLen;
  args.push("-filter_complex", fl.join(";"), "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k",
    "-force_key_frames", `expr:gte(t,n_forced*${seg})`,
    "-f", "segment", "-segment_time", String(seg), "-reset_timestamps", "1",
    "-segment_format", "mp4", "-segment_format_options", "movflags=+faststart", "/w/out_%03d.mp4");
  const est = Math.ceil(total / seg);
  const t0 = Date.now();
  setStatus(`書き出し中…(約${est}本・${W}×${H})`);
  const r = await run(args, (t) => {
    setBar(t / total);
    const el = (Date.now() - t0) / 1000, rate = t / Math.max(el, 0.1);
    const left = rate > 0 ? (total - t) / rate : 0;
    setStatus(`書き出し中… ${Math.round(100 * t / total)}%(残り約${fmt(left)}・${W}×${H})`);
  });
  if (r.code !== 0) { console.log(r.log); throw new Error("書き出しに失敗しました"); }
  const names = (await ff.listDir("/w")).map((n) => n.name).filter((n) => /^out_\d+\.mp4$/.test(n)).sort();
  let idx = 1;
  for (const n of names) {
    await collect("/w/" + n, `${stem}_${String(idx).padStart(2, "0")}.mp4`);
    idx++;
  }
}

/* ================= 実行の共通部分 ================= */
function compatible(pieces) {
  const a = pieces[0].src.info;
  return pieces.every(({ src: { info: b } }) =>
    b.vcodec === a.vcodec && b.w === a.w && b.h === a.h && b.rot === a.rot && b.hasAudio === a.hasAudio && b.acodec === a.acodec);
}
const hasEffects = (pieces) => pieces.some((p) => p.rot || p.flip || p.speed !== 1 || p.mute);

async function runJob(fn) {
  if (busy) return;
  lock(true); clearResults(); showProgress(true);
  const t0 = Date.now();
  try {
    await getFF();
    await fn();
    const over = results.some((r) => r.duration > LIMIT);
    setStatus(over ? "完了。ただし5分を超えたファイルがあります(赤字)。短い長さを選んで再実行してください。"
      : `完了!${results.length}本できました(${fmt((Date.now() - t0) / 1000)})`, over ? "warn" : "");
    setBar(1);
    $("cancelBtn").hidden = true;
    $("outCard").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    console.error(e);
    const cancelled = !ff;
    setStatus(cancelled ? "中止しました" : "エラー: " + (e?.message || e), cancelled ? "" : "warn");
    $("cancelBtn").hidden = true;
  } finally {
    if (ff) await clearWork();
    lock(false);
  }
}
function beginProgress() { $("cancelBtn").hidden = false; }

/* ================= かんたん分割 ================= */
$("quickBtn").addEventListener("click", () => $("quickFile").click());
$("quickFile").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  quickRun(files);
});
async function quickRun(files) {
  files = [...files].sort((a, b) => natSort(a.name, b.name));
  if (!files.length || busy) return;
  beginProgress();
  await runJob(async () => {
    const srcs = files.map(makeSource);
    await probeSources(srcs, srcs);
    const pieces = srcs.map((s) => ({ src: s, start: 0, end: s.info.duration, rot: 0, flip: false, speed: 1, mute: false, keep: true }));
    const stem = stemOf(srcs[0].origName);
    if (pieces.length === 1 || compatible(pieces)) await exportFast(pieces, stem);
    else {
      setStatus("形式の違う動画をつなげるため、再エンコードします…");
      await exportEncode(pieces, stem, { res: "720", orient: "auto", fit: "fit" });
    }
  });
}

/* ================= 編集:状態 ================= */
const E = { sources: [], pieces: [], sel: 0, t: 0, history: [] };
const pieceDur = (p) => p.end - p.start;
const totalDur = () => E.pieces.reduce((s, p) => s + pieceDur(p), 0);
function pieceAt(t) {
  let acc = 0;
  for (let i = 0; i < E.pieces.length; i++) {
    const d = pieceDur(E.pieces[i]);
    if (t < acc + d || i === E.pieces.length - 1) return { i, p: E.pieces[i], g0: acc, local: E.pieces[i].start + Math.min(d, Math.max(0, t - acc)) };
    acc += d;
  }
  return null;
}
const gStart = (idx) => E.pieces.slice(0, idx).reduce((s, p) => s + pieceDur(p), 0);
function snapshot() {
  E.history.push(JSON.stringify(E.pieces.map((p) => ({ ...p, src: p.src.id }))));
  if (E.history.length > 50) E.history.shift();
}
$("undoBtn").addEventListener("click", () => {
  const s = E.history.pop(); if (!s) return;
  E.pieces = JSON.parse(s).map((p) => ({ ...p, src: E.sources.find((x) => x.id === p.src) }));
  E.sel = Math.min(E.sel, E.pieces.length - 1);
  E.t = Math.min(E.t, totalDur());
  renderAll(); seekGlobal(E.t);
});

/* ================= 編集:素材の追加 ================= */
["addBtn", "addBtn0"].forEach((id) => $(id).addEventListener("click", () => $("addFile").click()));
$("addFile").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  addToEditor(files);
});
async function addToEditor(files) {
  files = [...files].sort((a, b) => natSort(a.name, b.name));
  if (!files.length || busy) return;
  const srcs = files.map(makeSource);
  lock(true); showProgress(true); $("cancelBtn").hidden = true;
  try {
    await probeSources(srcs, [...E.sources, ...srcs]);
    snapshot();
    for (const s of srcs) {
      s.url = URL.createObjectURL(s.file);
      E.sources.push(s);
      E.pieces.push({ src: s, start: 0, end: s.info.duration, keep: true, rot: 0, flip: false, speed: 1, mute: false });
    }
    $("progCard").hidden = true;
    $("emptyEdit").hidden = true; $("editor").hidden = false;
    renderAll(); layoutVideo(); seekGlobal(E.t);
  } catch (err) {
    setStatus("エラー: " + (err?.message || err), "warn");
  } finally { lock(false); }
}
$("clearAll").addEventListener("click", () => {
  if (!confirm("編集中の内容をすべてクリアしますか?")) return;
  E.sources.forEach((s) => URL.revokeObjectURL(s.url));
  Object.assign(E, { sources: [], pieces: [], sel: 0, t: 0, history: [] });
  video.removeAttribute("src"); video.load(); loadedSrc = null;
  $("editor").hidden = true; $("emptyEdit").hidden = false;
});

/* ================= 編集:描画 ================= */
function renderTrack() {
  const track = $("track"), total = totalDur() || 1;
  track.querySelectorAll(".piece").forEach((n) => n.remove());
  E.pieces.forEach((p, i) => {
    const d = document.createElement("div");
    d.className = "piece" + (p.keep ? "" : " del") + (i === E.sel ? " sel" : "");
    d.style.flex = `${pieceDur(p) / total} 0 0`;
    d.textContent = (p.keep ? "" : "✕ ") + (i + 1) + (p.rot ? ` ⟳${p.rot}°` : "");
    track.insertBefore(d, $("playhead"));
  });
}
function renderPiece() {
  const p = E.pieces[E.sel]; if (!p) return;
  $("pieceTitle").textContent = `区間 ${E.sel + 1} / ${E.pieces.length}(${fmtCs(pieceDur(p))})`;
  $("keepBtn").textContent = p.keep ? "✓ 残す" : "✕ 削除する";
  $("keepBtn").classList.toggle("on", p.keep);
  $("flipBtn").classList.toggle("on", p.flip);
  $("muteBtn").classList.toggle("on", p.mute);
  $("speedSel").value = String(p.speed);
  $("moveL").disabled = E.sel === 0;
  $("moveR").disabled = E.sel === E.pieces.length - 1;
}
function renderSources() {
  const ul = $("srcList"); ul.innerHTML = "";
  E.sources.forEach((s) => {
    const li = document.createElement("li");
    li.innerHTML = `<div><div class="name"></div><div class="meta"></div></div><div class="btns"><button>削除</button></div>`;
    li.querySelector(".name").textContent = s.origName;
    li.querySelector(".meta").textContent = `${fmt(s.info.duration)} ・ ${s.info.dw}×${s.info.dh} ・ ${s.info.fps.toFixed(0)}fps`;
    li.querySelector("button").onclick = () => {
      snapshot();
      E.pieces = E.pieces.filter((p) => p.src !== s);
      E.sources = E.sources.filter((x) => x !== s);
      if (!E.pieces.length) { $("clearAll").click(); return; }
      E.sel = Math.min(E.sel, E.pieces.length - 1); E.t = Math.min(E.t, totalDur());
      renderAll(); seekGlobal(E.t);
    };
    ul.appendChild(li);
  });
}
function renderMode() {
  const kept = E.pieces.filter((p) => p.keep);
  const note = $("modeNote");
  $("exportBtn").disabled = !kept.length || busy;
  if (!kept.length) { note.textContent = "残す区間がありません。"; return; }
  const enc = needsEncode(kept);
  const total = kept.reduce((s, p) => s + pieceDur(p) / p.speed, 0);
  note.innerHTML = enc
    ? `→ 再エンコードで書き出します(合計 ${fmt(total)}・約${Math.ceil(total / segLen)}本)。端末によっては動画の長さ以上の時間がかかります。`
    : `→ 高速モード(劣化なし・合計 約${fmt(total)})。切れ目は映像の区切りに合わせるため数秒ずれることがあります。`;
}
function needsEncode(kept) {
  if (hasEffects(kept) || !compatible(kept)) return true;
  if (!$("preciseChk").checked) return false;
  // 元の動画を丸ごと使うだけなら再エンコード不要
  return kept.some((p) => p.start > 0.01 || p.end < p.src.info.duration - 0.01);
}
["preciseChk", "resSel", "orientSel", "fitSel"].forEach((id) => $(id).addEventListener("change", renderMode));
document.querySelectorAll(".segLen").forEach((s) => s.addEventListener("change", renderMode));
function renderAll() { renderTrack(); renderPiece(); renderSources(); renderMode(); updateTime(); }

/* ================= 編集:プレビュー ================= */
const video = $("video");
let loadedSrc = null, playing = false;

function layoutVideo() {
  const p = E.pieces[E.sel]; if (!p || !video.videoWidth) return;
  const st = $("stage"), W = st.clientWidth, H = st.clientHeight;
  const vw = video.videoWidth, vh = video.videoHeight;
  const side = p.rot === 90 || p.rot === 270;
  const s = Math.min(W / (side ? vh : vw), H / (side ? vw : vh));
  video.style.width = vw * s + "px"; video.style.height = vh * s + "px";
  video.style.transform = `translate(-50%,-50%) rotate(${p.rot}deg) scaleX(${p.flip ? -1 : 1})`;
}
window.addEventListener("resize", layoutVideo);
video.addEventListener("loadedmetadata", () => { $("stageMsg").textContent = ""; layoutVideo(); });
video.addEventListener("error", () => {
  if (loadedSrc) $("stageMsg").textContent = "この端末ではこの動画をプレビュー表示できません。\n(分割・書き出しはできます)";
});

function loadSource(s) {
  if (loadedSrc === s) return Promise.resolve();
  loadedSrc = s;
  $("stageMsg").textContent = "";
  video.src = s.url;
  return new Promise((ok) => {
    const done = () => { video.removeEventListener("loadedmetadata", done); video.removeEventListener("error", done); ok(); };
    video.addEventListener("loadedmetadata", done); video.addEventListener("error", done);
    setTimeout(done, 3000);
  });
}

async function seekGlobal(t, frameOffset = true) {
  if (!E.pieces.length) return;
  E.t = Math.max(0, Math.min(t, totalDur()));
  const hit = pieceAt(E.t);
  if (hit.i !== E.sel) { E.sel = hit.i; renderTrack(); renderPiece(); }
  updateTime();
  await loadSource(hit.p.src);
  layoutVideo();
  // コマの途中を表示して、ブラウザごとの丸め差でずれないようにする
  const off = frameOffset ? 0.25 / hit.p.src.info.fps : 0;
  try { video.currentTime = Math.min(hit.local + off, hit.p.src.info.duration - 0.001); } catch {}
}

function updateTime() {
  const total = totalDur(), hit = pieceAt(E.t);
  $("tc").textContent = fmtCs(E.t);
  $("tcTotal").textContent = fmtCs(total);
  if (hit) $("tcFrame").textContent = `(元動画の${Math.round(hit.local * hit.p.src.info.fps) + 1}コマ目)`;
  $("playhead").style.left = (total ? (E.t / total) * 100 : 0) + "%";
  if (document.activeElement !== $("scrub")) $("scrub").value = total ? Math.round((E.t / total) * 1000) : 0;
}

// 再生(削除区間はスキップ)
function stopPlay() { playing = false; video.pause(); $("playBtn").textContent = "▶"; }
$("playBtn").addEventListener("click", async () => {
  if (playing) { stopPlay(); return; }
  if (E.t >= totalDur() - 0.05) await seekGlobal(0);
  playing = true; $("playBtn").textContent = "⏸";
  video.muted = !!E.pieces[E.sel]?.mute;
  video.playbackRate = E.pieces[E.sel]?.speed || 1;
  try { await video.play(); } catch { stopPlay(); return; }
  requestAnimationFrame(tick);
});
async function tick() {
  if (!playing) return;
  const p = E.pieces[E.sel];
  if (!p) return stopPlay();
  const g0 = gStart(E.sel);
  if (!p.keep || video.currentTime >= p.end - 0.01 || video.ended) {
    // 次の「残す」区間へ
    let n = p.keep ? E.sel + 1 : E.sel;
    while (n < E.pieces.length && !E.pieces[n].keep) n++;
    if (n >= E.pieces.length) { stopPlay(); await seekGlobal(totalDur()); return; }
    const np = E.pieces[n], cont = np.src === p.src && Math.abs(np.start - video.currentTime) < 0.1;
    E.sel = n; renderTrack(); renderPiece();
    if (!cont) {
      E.t = gStart(n);
      await loadSource(np.src); layoutVideo();
      video.currentTime = np.start;
      try { await video.play(); } catch {}
    }
    video.muted = np.mute; video.playbackRate = np.speed;
    layoutVideo();
  } else {
    E.t = g0 + (video.currentTime - p.start);
    updateTime();
  }
  requestAnimationFrame(tick);
}

// コマ送り
document.querySelectorAll("[data-step]").forEach((b) => b.addEventListener("click", () => {
  stopPlay();
  const fps = E.pieces[E.sel]?.src.info.fps || 30;
  const st = b.dataset.step;
  const d = st.endsWith("f") ? parseInt(st) / fps : parseInt(st);
  const frame = Math.round(E.t * fps);
  seekGlobal(st.endsWith("f") ? (frame / fps) + d : E.t + d);
}));
$("scrub").addEventListener("input", (e) => { stopPlay(); seekGlobal((e.target.value / 1000) * totalDur()); });
$("track").addEventListener("click", (e) => {
  stopPlay();
  const r = $("track").getBoundingClientRect();
  seekGlobal(((e.clientX - r.left) / r.width) * totalDur());
});
// 動画を直接タップしても再生/停止
$("stage").addEventListener("click", () => $("playBtn").click());

/* ================= 編集:分割・区間操作 ================= */
// 現在のコマの頭で区間を2つに分ける。戻り値:後ろ側の区間番号
function splitAtCurrent() {
  const hit = pieceAt(E.t); if (!hit) return -1;
  const p = hit.p, fps = p.src.info.fps;
  const cut = Math.round(hit.local * fps) / fps;   // コマ境界に合わせる
  if (cut - p.start < 0.5 / fps || p.end - cut < 0.5 / fps) return cut - p.start < 0.5 / fps ? hit.i : hit.i + 1;
  const b = { ...p, start: cut };
  p.end = cut;
  E.pieces.splice(hit.i + 1, 0, b);
  E.t = hit.g0 + (cut - p.start);
  return hit.i + 1;
}
$("cutHere").addEventListener("click", () => {
  stopPlay(); snapshot();
  const n = splitAtCurrent();
  if (n >= 0) E.sel = Math.min(n, E.pieces.length - 1);
  renderAll(); seekGlobal(E.t);
});
$("delBefore").addEventListener("click", () => {
  stopPlay(); snapshot();
  const n = splitAtCurrent();
  for (let i = 0; i < n; i++) E.pieces[i].keep = false;
  E.sel = Math.min(n, E.pieces.length - 1);
  renderAll(); seekGlobal(E.t);
});
$("delAfter").addEventListener("click", () => {
  stopPlay(); snapshot();
  const n = splitAtCurrent();
  for (let i = n; i < E.pieces.length; i++) E.pieces[i].keep = false;
  E.sel = Math.max(0, n - 1);
  renderAll(); seekGlobal(E.t);
});
function editPiece(fn) {
  const p = E.pieces[E.sel]; if (!p) return;
  snapshot(); fn(p); renderAll(); layoutVideo();
}
$("keepBtn").addEventListener("click", () => editPiece((p) => (p.keep = !p.keep)));
$("rotL").addEventListener("click", () => editPiece((p) => (p.rot = (p.rot + 270) % 360)));
$("rotR").addEventListener("click", () => editPiece((p) => (p.rot = (p.rot + 90) % 360)));
$("flipBtn").addEventListener("click", () => editPiece((p) => (p.flip = !p.flip)));
$("muteBtn").addEventListener("click", () => editPiece((p) => { p.mute = !p.mute; video.muted = p.mute; }));
$("speedSel").addEventListener("change", (e) => editPiece((p) => { p.speed = +e.target.value; video.playbackRate = p.speed; }));
$("applyAll").addEventListener("click", () => {
  const cur = E.pieces[E.sel]; if (!cur) return;
  snapshot(); E.pieces.forEach((p) => { p.rot = cur.rot; p.flip = cur.flip; }); renderAll(); layoutVideo();
});
function move(dir) {
  const i = E.sel, j = i + dir;
  if (j < 0 || j >= E.pieces.length) return;
  snapshot();
  [E.pieces[i], E.pieces[j]] = [E.pieces[j], E.pieces[i]];
  E.sel = j; renderAll(); seekGlobal(gStart(j));
}
$("moveL").addEventListener("click", () => move(-1));
$("moveR").addEventListener("click", () => move(1));

/* ================= 編集:書き出し ================= */
$("exportBtn").addEventListener("click", async () => {
  stopPlay();
  const kept = E.pieces.filter((p) => p.keep);
  if (!kept.length) return;
  beginProgress();
  await runJob(async () => {
    await ensureMounted(E.sources);
    const stem = stemOf(kept[0].src.origName);
    if (needsEncode(kept)) {
      await exportEncode(kept, stem, { res: $("resSel").value, orient: $("orientSel").value, fit: $("fitSel").value });
    } else {
      await exportFast(kept, stem);
    }
  });
  mountedKey = ff ? mountedKey : "";
});

/* ================= オフライン対応 ================= */
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js").then((reg) => reg.update()).catch(() => {});   // 開くたびに新しい版を確認
}

/* ================= 他のアプリから「共有」で受け取った動画 ================= */
// sw.js が受け取った動画を、コピーせずにそのまま受け取る
async function takeSharedFiles() {
  if (!("serviceWorker" in navigator)) throw new Error("このブラウザは共有の受け取りに対応していません");
  const reg = await navigator.serviceWorker.ready;
  const sw = navigator.serviceWorker.controller || reg.active;
  return new Promise((ok, ng) => {
    const timer = setTimeout(() => ng(new Error("共有された動画を受け取れませんでした。もう一度共有してください。")), 60000);
    const onMsg = (e) => {
      if (e.data?.type !== "shared-files") return;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("message", onMsg);
      ok(e.data.files || []);
    };
    navigator.serviceWorker.addEventListener("message", onMsg);
    navigator.serviceWorker.startMessages?.();
    sw.postMessage({ type: "get-shared" });
  });
}
// 旧版の受け取り方式(端末内の一時領域)に残っている動画も拾う(版の切り替わり直後用)
async function takeLegacyShared() {
  if (!("caches" in window) || !(await caches.has("shared-files"))) return [];
  const cache = await caches.open("shared-files"), files = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    const name = decodeURIComponent(res.headers.get("X-File-Name") || "video.mp4");
    files.push(new File([await res.blob()], name, { type: res.headers.get("Content-Type") || "video/mp4" }));
    await cache.delete(req);
  }
  await caches.delete("shared-files");
  return files;
}
async function checkShared() {
  const params = new URLSearchParams(location.search);
  const viaTarget = location.pathname.endsWith("/share-target");
  if (!params.has("shared") && !viaTarget) return;
  history.replaceState(null, "", viaTarget ? location.pathname.replace(/share-target$/, "") : location.pathname);
  const card = $("sharedCard");
  card.hidden = false;
  $("sharedCount").textContent = "共有された動画を受け取っています…";
  $("sharedNames").textContent = "";
  $("sharedQuick").disabled = $("sharedEdit").disabled = true;
  let files = [];
  try { files = await takeLegacyShared(); } catch {}            // 旧版の受け取り分(あれば)
  if (!files.length) {
    try { files = await takeSharedFiles(); }
    catch (e) { $("sharedCount").textContent = e.message; return; }
  }
  if (!files.length) {
    $("sharedCount").textContent = "共有された動画が見つかりませんでした。もう一度共有してください。";
    return;
  }
  $("sharedCount").textContent = `共有された動画:${files.length}本`;
  $("sharedNames").textContent = files.map((f) => `${f.name}(${mb(f.size)})`).join("、");
  $("sharedQuick").disabled = $("sharedEdit").disabled = false;
  $("sharedQuick").onclick = () => { card.hidden = true; quickRun(files); };
  $("sharedEdit").onclick = () => {
    card.hidden = true;
    document.querySelector('.tab[data-tab="edit"]').click();
    addToEditor(files);
  };
}
/* 版の表示(不具合調査用) */
const APP_VERSION = "2026.12.19-7";
async function showVersion() {
  let sw = "なし";
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const w = navigator.serviceWorker?.controller || reg?.active;
    if (w) sw = await new Promise((ok) => {
      const t = setTimeout(() => ok("応答なし"), 3000);
      navigator.serviceWorker.addEventListener("message", function h(e) {
        if (e.data?.type === "version") { clearTimeout(t); navigator.serviceWorker.removeEventListener("message", h); ok(e.data.v); }
      });
      navigator.serviceWorker.startMessages?.();
      w.postMessage({ type: "version" });
    });
  } catch {}
  $("ver").textContent = `版 ${APP_VERSION} / 受け取り ${sw}`;
}
showVersion();
checkShared().catch((e) => { $("sharedCount").textContent = "エラー: " + (e?.message || e); });

// テスト用
window.__app = { E, get results() { return results; }, get segLen() { return segLen; } };
