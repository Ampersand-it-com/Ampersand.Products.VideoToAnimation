// Local web UI for the GVHMR video -> FBX pipeline (TER-1709). No dependencies beyond Node itself; three.js is served
// from node_modules for the in-browser preview.
//   node server.js            -> https://localhost:7878  (certs/ next to this file; plain http on the same port redirects)
// Jobs run one at a time (one GPU); state is rebuilt from disk on start, so finished clips survive a restart.
const http = require("http");
const https = require("https");
const net = require("net");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { SystemCamera, camRoutes } = require("./syscam");

const PORT = Number(process.env.PORT || 7878);
const ROOT = path.resolve(__dirname, "..");
const PY = path.join(ROOT, ".venv", "Scripts", "python.exe");

// Start a venv's Python the way its Scripts\python.exe stub does — the base interpreter from pyvenv.cfg "home" with
// __PYVENV_LAUNCHER__ pointing at the venv — but without the stub: launched from some consoles it failed with
// "No Python at '"C:\...python.exe'" (exit 103) although that Python exists. Falls back to the stub.
function venvPython(venvDir) {
  const stub = path.join(venvDir, "Scripts", "python.exe");
  try {
    const home = fs.readFileSync(path.join(venvDir, "pyvenv.cfg"), "utf8").match(/^\s*home\s*=\s*(.+?)\s*$/m)[1].replace(/^"|"$/g, "");
    const base = path.join(home, "python.exe");
    if (fs.existsSync(base)) return { cmd: base, env: { __PYVENV_LAUNCHER__: stub } };
  } catch { /* no cfg: use the stub */ }
  return { cmd: stub, env: {} };
}
const PIPELINE = path.join(ROOT, "tools", "video2fbx", "video2fbx.py");
const VIDEOS = path.join(ROOT, "videos");
const FBX = path.join(ROOT, "fbx");
const WORK = path.join(ROOT, "outputs", "video2fbx");
const PUBLIC = path.join(__dirname, "public");
const THREE = path.join(__dirname, "node_modules", "three");
const VIDEO_EXT = new Set([".mp4", ".mov", ".avi", ".mkv", ".m4v", ".webm"]);
const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;
const RIGS = path.join(ROOT, "rigs");               // character skeletons (FBX) the motion can be put onto
// Preferred default character: GVHMR_DEFAULT_RIG, else the local TerraRPG Synty hero (not shipped in the repo).
// When that file is absent the default is "" = the standard humanoid skeleton.
const PREFERRED_RIG = process.env.GVHMR_DEFAULT_RIG || "SyntyFantasyHero.fbx";
function defaultRig() { return fs.existsSync(path.join(RIGS, PREFERRED_RIG)) ? PREFERRED_RIG : ""; }

fs.mkdirSync(VIDEOS, { recursive: true });
fs.mkdirSync(FBX, { recursive: true });
fs.mkdirSync(RIGS, { recursive: true });
fs.mkdirSync(WORK, { recursive: true });

// Per-clip settings survive a restart: outputs/video2fbx/<id>.json.
function saveMeta(j) {
  fs.writeFileSync(path.join(WORK, j.id + ".json"), JSON.stringify({ rig: j.rig, movingCam: j.movingCam, hands: j.hands }));
}
function loadMeta(id) {
  try { return JSON.parse(fs.readFileSync(path.join(WORK, id + ".json"), "utf8")); } catch { return {}; }
}
function rigExists(rig) { return !rig || fs.existsSync(path.join(RIGS, rig)); }

// A new clip in videos/ becomes a queued job; the options come from the query string (?movingCam=&hands=&rig=).
function addJob(id, file, params) {
  const rig = params.has("rig") ? params.get("rig") : defaultRig();
  const job = { id, file, movingCam: params.get("movingCam") === "1", hands: params.get("hands") === "1", rig: rigExists(rig) ? rig : "",
    status: "queued", stage: "", step: "", percent: null, log: [], error: null, created: Date.now() };
  jobs.set(id, job);
  saveMeta(job);
  pump();
  return job;
}

/** @type {Map<string, {id:string, file:string, movingCam:boolean, status:string, stage:string, step:string, percent:number|null, log:string[], error:string|null, created:number}>} */
const jobs = new Map();
let running = null;

// Clip names become file names and command-line args: keep them to [A-Za-z0-9_-]; Cyrillic is transliterated, not lost.
const TRANSLIT = { а:"a",б:"b",в:"v",г:"g",ґ:"g",д:"d",е:"e",ё:"e",є:"ye",ж:"zh",з:"z",и:"i",і:"i",ї:"yi",й:"y",к:"k",л:"l",м:"m",
  н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"h",ц:"ts",ч:"ch",ш:"sh",щ:"sch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya" };
function safeName(name) {
  const latin = [...path.parse(name).name].map(c => {
    const t = TRANSLIT[c.toLowerCase()];
    return t === undefined ? c : c === c.toLowerCase() ? t : t.charAt(0).toUpperCase() + t.slice(1);
  }).join("");
  const base = latin.normalize("NFKD").replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  return base || "clip";
}

function uniqueId(base) {
  let id = base, n = 2;
  while (jobs.has(id) || fs.existsSync(path.join(FBX, id + ".fbx"))) id = `${base}_${n++}`;
  return id;
}

function restoreFromDisk() {
  for (const f of fs.readdirSync(VIDEOS)) {
    const ext = path.extname(f).toLowerCase();
    if (!VIDEO_EXT.has(ext)) continue;
    const id = path.parse(f).name;
    const done = fs.existsSync(path.join(FBX, id + ".fbx"));
    const logFile = path.join(WORK, id + ".log");
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n") : [];
    const meta = loadMeta(id);
    jobs.set(id, { id, file: f, movingCam: !!meta.movingCam, hands: !!meta.hands, rig: meta.rig ?? "", status: done ? "done" : "new", stage: done ? "done" : "", step: "",
      percent: null, log, error: null, created: fs.statSync(path.join(VIDEOS, f)).mtimeMs });
  }
}

function publicJob(j) {
  const { log, ...rest } = j;
  return { ...rest, tail: log.slice(-6) };
}

// Library deprecation chatter (hydra/omegaconf/torch) that says nothing about the clip; real errors still pass.
const NOISE = /(Future|User|Deprecation)Warning|register_new_resolver|register_resolver\(\)|omegaconf\/issues|version_base|^release\.$|TBBmalloc|warnings\.warn|torch\.load\(|weights_only/;

function pump() {
  if (running) return;
  const next = [...jobs.values()].filter(j => j.status === "queued").sort((a, b) => a.created - b.created)[0];
  if (!next) return;
  running = next;
  next.status = "running"; next.stage = "start"; next.error = null; next.log = []; next.percent = null; next.step = "";
  const args = [PIPELINE, "--in", path.join(VIDEOS, next.file), "--out", FBX];
  if (next.movingCam) args.push("--moving-cam");
  if (next.hands) args.push("--hands");
  if (next.rig) args.push("--rig", path.join(RIGS, next.rig));
  const py = venvPython(path.join(ROOT, ".venv"));
  const child = spawn(py.cmd, args, { cwd: ROOT, env: { ...process.env, ...py.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" } });
  const onData = buf => {
    // tqdm redraws with \r: split on both so each redraw is a line.
    for (const raw of buf.toString("utf8").split(/[\r\n]+/)) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
      if (!line) continue;
      const st = line.match(/^@@STAGE (\w+)/);
      if (st) { next.stage = st[1]; next.percent = null; next.step = ""; continue; }
      const bar = line.match(/^([^:|]{2,40}):\s+(\d+)%\|/);
      if (bar) { next.step = bar[1].trim(); next.percent = Number(bar[2]); continue; }
      if (NOISE.test(line)) continue;
      next.log.push(line);
      if (next.log.length > 400) next.log.splice(0, next.log.length - 400);
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", code => {
    fs.mkdirSync(WORK, { recursive: true });
    fs.writeFileSync(path.join(WORK, next.id + ".log"), next.log.join("\n"));
    const ok = code === 0 && fs.existsSync(path.join(FBX, next.id + ".fbx"));
    next.status = ok ? "done" : "error";
    if (ok) next.stage = "done";
    else next.error = next.log.filter(l => /Error|Exception|Traceback|No videos/.test(l)).slice(-3).join("\n") || `exit code ${code}`;
    running = null;
    pump();
  });
}

function send(res, code, body, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".fbx": "application/octet-stream",
  ".bvh": "text/plain; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" };

// Serve a file under `base` only (no ../ escapes); supports Range so <video> can seek.
function serveFile(req, res, base, rel, download) {
  const file = path.resolve(base, rel);
  if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: "not found" });
  const size = fs.statSync(file).size;
  const headers = { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Accept-Ranges": "bytes" };
  if (download) headers["Content-Disposition"] = `attachment; filename="${path.basename(file)}"`;
  const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, "Content-Length": size });
  fs.createReadStream(file).pipe(res);
}

function removeJob(id) {
  const j = jobs.get(id);
  if (!j || j === running) return false;
  jobs.delete(id);
  for (const f of [path.join(VIDEOS, j.file), path.join(FBX, id + ".fbx"), path.join(FBX, id + ".bvh"),
    path.join(WORK, "_30fps", id + ".mp4"), path.join(WORK, id + ".log"), path.join(WORK, id + ".json")]) fs.rmSync(f, { force: true });
  fs.rmSync(path.join(WORK, id), { recursive: true, force: true });
  return true;
}

// Webcam through Windows (DirectShow) when the browser cannot start it: see syscam.js.
const cam = new SystemCamera(path.join(WORK, "_camera"));
const camHandler = camRoutes(cam, {
  send, serveFile,
  addTake(take, name, params) {
    const id = uniqueId(safeName(name));
    const file = id + ".mp4";
    fs.renameSync(take, path.join(VIDEOS, file));
    params.set("movingCam", "0"); // a webcam stands still
    return publicJob(addJob(id, file, params));
  },
});
for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(sig, () => cam.close().finally(() => process.exit(0)));
process.on("exit", () => { if (cam.proc) cam.proc.kill(); });

function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);
  if (p.startsWith("/api/cam/")) {
    camHandler(req, res, url, p).then(done => { if (!done) send(res, 404, { error: "нет такого действия камеры" }); });
    return;
  }

  if (req.method === "GET" && p === "/api/rigs") {
    const rigs = fs.readdirSync(RIGS).filter(f => f.toLowerCase().endsWith(".fbx"))
      .map(f => ({ file: f, size: fs.statSync(path.join(RIGS, f)).size, isDefault: f === defaultRig() }));
    return send(res, 200, { default: defaultRig(), rigs });
  }
  if (req.method === "POST" && p === "/api/rigs") {
    // Upload a character FBX to put motions onto (raw body, name in ?name=).
    const original = url.searchParams.get("name") || "rig.fbx";
    if (path.extname(original).toLowerCase() !== ".fbx") return send(res, 400, { error: "Нужен .fbx со скелетом персонажа" });
    const file = safeName(original) + ".fbx";
    const tmp = path.join(RIGS, file + ".part");
    const out = fs.createWriteStream(tmp);
    req.pipe(out);
    out.on("finish", () => { fs.renameSync(tmp, path.join(RIGS, file)); send(res, 200, { file }); });
    return;
  }
  if (req.method === "DELETE" && p.startsWith("/api/rigs/")) {
    const file = path.basename(p.slice(10));
    if (!file.toLowerCase().endsWith(".fbx")) return send(res, 400, { error: "нужно имя .fbx" });
    if (file === defaultRig()) return send(res, 409, { error: "скелет по умолчанию не удаляю" });
    fs.rmSync(path.join(RIGS, file), { force: true });
    return send(res, 200, { ok: true });
  }

  if (req.method === "GET" && p === "/api/jobs") {
    const list = [...jobs.values()].sort((a, b) => b.created - a.created).map(publicJob);
    return send(res, 200, { running: running ? running.id : null, jobs: list });
  }

  if (req.method === "POST" && p === "/api/upload") {
    // Raw body upload (fetch(file)), the original name in ?name=; no multipart parsing needed.
    const original = url.searchParams.get("name") || "clip.mp4";
    const ext = path.extname(original).toLowerCase();
    if (!VIDEO_EXT.has(ext)) return send(res, 400, { error: `Нужно видео: ${[...VIDEO_EXT].join(", ")}` });
    const id = uniqueId(safeName(original));
    const file = id + ext;
    const tmp = path.join(VIDEOS, file + ".part");
    let size = 0, aborted = false;
    const out = fs.createWriteStream(tmp);
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_UPLOAD && !aborted) { aborted = true; out.destroy(); fs.rmSync(tmp, { force: true }); send(res, 413, { error: "Файл больше 2 ГБ" }); req.destroy(); }
    });
    req.pipe(out);
    out.on("finish", () => {
      if (aborted) return;
      fs.renameSync(tmp, path.join(VIDEOS, file));
      send(res, 200, publicJob(addJob(id, file, url.searchParams)));
    });
    return;
  }

  let m;
  if (req.method === "POST" && (m = p.match(/^\/api\/jobs\/([\w-]+)\/run$/))) {
    const j = jobs.get(m[1]);
    if (!j) return send(res, 404, { error: "нет такого ролика" });
    if (j === running) return send(res, 409, { error: "уже обрабатывается" });
    if (url.searchParams.has("movingCam")) j.movingCam = url.searchParams.get("movingCam") === "1";
    if (url.searchParams.has("hands")) j.hands = url.searchParams.get("hands") === "1";
    if (url.searchParams.has("rig")) {
      const rig = url.searchParams.get("rig");
      if (!rigExists(rig)) return send(res, 400, { error: `нет скелета ${rig}` });
      j.rig = rig;
    }
    saveMeta(j);
    if (url.searchParams.get("fresh") === "1") {
      // Recompute from scratch (e.g. the camera flag changed): drop the cached GVHMR results for this clip.
      fs.rmSync(path.join(WORK, j.id), { recursive: true, force: true });
    }
    j.status = "queued"; j.created = Date.now();
    pump();
    return send(res, 200, publicJob(j));
  }
  if (req.method === "GET" && (m = p.match(/^\/api\/jobs\/([\w-]+)\/log$/))) {
    const j = jobs.get(m[1]);
    return j ? send(res, 200, j.log.join("\n"), "text/plain; charset=utf-8") : send(res, 404, { error: "нет такого ролика" });
  }
  if (req.method === "DELETE" && (m = p.match(/^\/api\/jobs\/([\w-]+)$/))) {
    return removeJob(m[1]) ? send(res, 200, { ok: true }) : send(res, 409, { error: "нельзя удалить: обрабатывается или нет такого" });
  }

  if (req.method === "GET" && p.startsWith("/files/video/")) {
    // Browser recordings (webcam .webm) carry no duration or seek index, so the player could not scrub or sync:
    // once the pipeline has made its 30 fps .mp4 copy, play that (it is also exactly what was analysed).
    const rel = p.slice(13);
    const mp4 = path.join(WORK, "_30fps", path.parse(rel).name + ".mp4");
    if (path.extname(rel).toLowerCase() === ".webm" && fs.existsSync(mp4)) return serveFile(req, res, path.join(WORK, "_30fps"), path.basename(mp4), false);
    return serveFile(req, res, VIDEOS, p.slice(13), false);
  }
  if (req.method === "GET" && p.startsWith("/files/fbx/")) return serveFile(req, res, FBX, p.slice(11), url.searchParams.has("download"));
  // Character models (with meshes) and their texture atlas (<rig>.png), for the "on the model" preview.
  if (req.method === "GET" && p.startsWith("/files/rig/")) return serveFile(req, res, RIGS, p.slice(11), false);
  if (req.method === "GET" && p.startsWith("/three/")) return serveFile(req, res, THREE, p.slice(7), false);
  if (req.method === "GET") return serveFile(req, res, PUBLIC, p === "/" ? "index.html" : p.slice(1), false);
  send(res, 405, { error: "method not allowed" });
}

restoreFromDisk();

// HTTPS with the local certificate (certs/localhost.pfx, made for localhost/127.0.0.1 only). One port serves both:
// a TLS hello (first byte 0x16) goes to HTTPS, anything else is plain HTTP and gets redirected, so old
// http://localhost:7878 links keep working. Without certs/ the UI stays on plain HTTP.
const CERTS = path.join(__dirname, "certs");
const pfx = path.join(CERTS, "localhost.pfx");
if (fs.existsSync(pfx)) {
  const tls = https.createServer({ pfx: fs.readFileSync(pfx), passphrase: fs.readFileSync(path.join(CERTS, "localhost.pass"), "utf8").trim() }, handle);
  const redirect = http.createServer((req, res) => {
    res.writeHead(301, { Location: `https://localhost:${PORT}${req.url}` });
    res.end();
  });
  net.createServer(sock => {
    sock.once("data", buf => {
      sock.pause();
      sock.unshift(buf);
      (buf[0] === 0x16 ? tls : redirect).emit("connection", sock);
      process.nextTick(() => sock.resume());
    });
    sock.on("error", () => {});
  }).listen(PORT, "127.0.0.1", () => console.log(`GVHMR web: https://localhost:${PORT}`));
} else {
  http.createServer(handle).listen(PORT, "127.0.0.1", () => console.log(`GVHMR web: http://localhost:${PORT} (no certs/, so no HTTPS)`));
}
