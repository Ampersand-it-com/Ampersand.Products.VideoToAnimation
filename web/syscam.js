// System camera (TER-1713): when the browser cannot start the webcam — on Windows its Media Foundation path can hang
// while the camera itself is free — the server takes the camera through DirectShow with ffmpeg instead. The page gets a
// live MJPEG preview (multipart/x-mixed-replace into an <img>), the take is recorded straight to H.264 .mp4 and handed
// to the normal job queue. One camera, one ffmpeg: recording restarts ffmpeg with a second (file) output.
const { spawn, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const FFMPEG = "ffmpeg";
const BOUNDARY = "camframe";
const IDLE_MS = 15000;   // no preview viewer and not recording for this long -> release the camera
const TEST = process.env.GVHMR_CAM_TEST === "1"; // test source instead of a real camera (for checks without filming anyone)

class SystemCamera {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.take = path.join(dir, "take.mp4");
    this.proc = null; this.device = null; this.recording = false;
    this.clients = new Set(); this.frame = null; this.frameWaiters = [];
    this.fullMode = true; // 1280x720@30 first, the camera's default mode if that fails
    this.lastError = ""; this.idle = null;
  }

  static listDevices() {
    if (TEST) return Promise.resolve(["Тестовый источник"]);
    return new Promise(resolve => {
      execFile(FFMPEG, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { windowsHide: true }, (_e, _o, err) => {
        resolve([...String(err).matchAll(/"([^"]+)" \(video\)/g)].map(m => m[1]));
      });
    });
  }

  args(record) {
    const input = TEST ? ["-re", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30"]
      : ["-f", "dshow", "-rtbufsize", "256M", ...(this.fullMode ? ["-video_size", "1280x720", "-framerate", "30"] : []),
        "-i", `video=${this.device}`];
    const preview = ["-map", "0:v", "-vf", "fps=12,scale=640:-2", "-q:v", "7", "-f", "mjpeg", "pipe:1"];
    const file = ["-map", "0:v", "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-movflags", "+faststart", "-y", this.take];
    return ["-hide_banner", "-loglevel", "error", ...input, ...preview, ...(record ? file : [])];
  }

  start(record) {
    const proc = spawn(FFMPEG, this.args(record), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.frame = null;
    let buf = Buffer.alloc(0), gotFrame = false;
    proc.stdout.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      // ffmpeg's mjpeg muxer writes bare JPEGs back to back: cut them at SOI (FFD8) .. EOI (FFD9).
      for (;;) {
        const soi = buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (soi < 0) { buf = Buffer.alloc(0); break; }
        const eoi = buf.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
        if (eoi < 0) { buf = buf.subarray(soi); break; }
        gotFrame = true;
        this.push(buf.subarray(soi, eoi + 2));
        buf = buf.subarray(eoi + 2);
      }
    });
    let err = "";
    proc.stderr.on("data", d => { err = (err + d).slice(-2000); });
    proc.on("exit", () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.lastError = err.trim();
      if (!gotFrame && this.fullMode && !TEST) { this.fullMode = false; this.start(record); return; } // try the default mode
      this.recording = false;
      this.wake(null);
    });
  }

  push(jpeg) {
    this.frame = jpeg;
    this.wake(jpeg);
    for (const res of this.clients) {
      res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
      res.write(jpeg);
      res.write("\r\n");
    }
  }

  wake(frame) { const w = this.frameWaiters; this.frameWaiters = []; w.forEach(f => f(frame)); }

  firstFrame(ms = 10000) {
    if (this.frame) return Promise.resolve(this.frame);
    return new Promise(resolve => {
      const t = setTimeout(() => resolve(null), ms);
      this.frameWaiters.push(f => { clearTimeout(t); resolve(f); });
    });
  }

  stopProc() {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    this.proc = null;
    return new Promise(resolve => {
      const kill = setTimeout(() => proc.kill(), 5000);
      proc.on("exit", () => { clearTimeout(kill); resolve(); });
      try { proc.stdin.write("q"); proc.stdin.end(); } catch { proc.kill(); } // "q" lets ffmpeg finish the .mp4 properly
    });
  }

  async open(device) {
    if (this.proc && this.device === device) return this.firstFrame();
    await this.stopProc();
    this.device = device; this.fullMode = true; this.lastError = "";
    this.start(false);
    this.touch();
    return this.firstFrame();
  }

  async record() {
    if (!this.device) throw new Error("камера не открыта");
    await this.stopProc();
    fs.rmSync(this.take, { force: true });
    this.recording = true;
    this.start(true);
    if (!await this.firstFrame()) { this.recording = false; throw new Error(this.lastError || "камера не отдаёт кадры"); }
  }

  async stopRecording() {
    await this.stopProc();
    this.recording = false;
    const ok = fs.existsSync(this.take) && fs.statSync(this.take).size > 0;
    this.start(false); // back to preview only
    this.touch();
    return ok;
  }

  async close() { clearTimeout(this.idle); await this.stopProc(); this.recording = false; }

  // Release the camera when nobody watches the preview (dialog closed, tab gone) and nothing is being recorded.
  touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (!this.clients.size && !this.recording) this.close(); }, IDLE_MS);
  }

  live(req, res) {
    res.writeHead(200, { "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`, "Cache-Control": "no-store", Connection: "close" });
    this.clients.add(res);
    if (this.frame) this.push(this.frame);
    req.on("close", () => { this.clients.delete(res); this.touch(); });
  }
}

/**
 * /api/cam/* routes. Returns true when the request was handled.
 * ctx: { send(res, code, body), serveFile(req, res, dir, rel, download), addTake(takePath, name, params) -> job }
 */
function camRoutes(cam, ctx) {
  return async (req, res, url, p) => {
    if (!p.startsWith("/api/cam/")) return false;
    const { send } = ctx;
    try {
      if (req.method === "GET" && p === "/api/cam/devices") { send(res, 200, { devices: await SystemCamera.listDevices() }); return true; }
      if (req.method === "POST" && p === "/api/cam/open") {
        const devices = await SystemCamera.listDevices();
        const device = devices.includes(url.searchParams.get("device")) ? url.searchParams.get("device") : devices[0];
        if (!device) { send(res, 404, { error: "Windows не видит ни одной камеры" }); return true; }
        const ok = await cam.open(device);
        if (ok) send(res, 200, { device });
        else send(res, 500, { error: `Windows не отдаёт кадры с «${device}»: ${cam.lastError || "камера не ответила"}` });
        return true;
      }
      if (req.method === "GET" && p === "/api/cam/live") { cam.live(req, res); return true; }
      if (req.method === "POST" && p === "/api/cam/record") { await cam.record(); send(res, 200, { ok: true }); return true; }
      if (req.method === "POST" && p === "/api/cam/stop") {
        const ok = await cam.stopRecording();
        send(res, ok ? 200 : 500, ok ? { ok: true } : { error: `запись не сохранилась: ${cam.lastError || "пустой файл"}` });
        return true;
      }
      if (req.method === "GET" && p === "/api/cam/take") { ctx.serveFile(req, res, cam.dir, path.basename(cam.take), false); return true; }
      if (req.method === "POST" && p === "/api/cam/send") {
        if (!fs.existsSync(cam.take)) { send(res, 404, { error: "нет записанного дубля" }); return true; }
        send(res, 200, ctx.addTake(cam.take, url.searchParams.get("name") || "webcam", url.searchParams));
        return true;
      }
      if (req.method === "POST" && p === "/api/cam/close") { await cam.close(); send(res, 200, { ok: true }); return true; }
    } catch (e) {
      send(res, 500, { error: e.message });
      return true;
    }
    return false;
  };
}

module.exports = { SystemCamera, camRoutes };
