
import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 10000);
const CAMERA_API_KEY = process.env.CAMERA_API_KEY || process.env.CAMERA_API_TOKEN || "";
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  process.env.PUBLIC_URL ||
  "https://tcorp-camera-server.onrender.com"
).replace(/\/$/, "");

const CAMERA_FPS = Math.max(1, Math.min(10, Number(process.env.CAMERA_FPS || 3)));
const HLS_TIME = Math.max(1, Number(process.env.HLS_TIME || 2));
const HLS_LIST_SIZE = Math.max(3, Number(process.env.HLS_LIST_SIZE || 6));
const MAX_JPEG_SIZE = Number(process.env.MAX_JPEG_SIZE || 2 * 1024 * 1024);
const HLS_ROOT = process.env.HLS_ROOT || path.join(os.tmpdir(), "tcorp-hls");
const DEFAULT_CAMERA_ID = process.env.DEFAULT_CAMERA_ID || "TCORP_CAM_01";

fs.mkdirSync(HLS_ROOT, { recursive: true });

const cameras = new Map();

function safeId(value) {
  const id = String(value || "").trim();
  return /^[A-Za-z0-9_-]{1,48}$/.test(id) ? id : null;
}

function authorized(req) {
  if (!CAMERA_API_KEY) return false;
  const header = req.get("authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const token = req.get("x-camera-token") || bearer;
  return token === CAMERA_API_KEY;
}

function cameraDir(id) {
  return path.join(HLS_ROOT, id);
}

function playlistPath(id) {
  return path.join(cameraDir(id), "index.m3u8");
}

function streamUrl(id) {
  return `${PUBLIC_BASE_URL}/hls/${encodeURIComponent(id)}/index.m3u8`;
}

function getCamera(id) {
  if (!cameras.has(id)) {
    const dir = cameraDir(id);
    fs.mkdirSync(dir, { recursive: true });
    cameras.set(id, {
      id,
      dir,
      proc: null,
      frameCount: 0,
      totalBytes: 0,
      lastFrameAt: 0,
      lastFrameSize: 0,
      encoderError: null,
      writeQueue: Promise.resolve(),
      stopping: false,
      startedAt: 0
    });
  }
  return cameras.get(id);
}

function isRunning(cam) {
  return !!cam?.proc &&
    cam.proc.exitCode === null &&
    cam.proc.signalCode === null;
}

function playlistInfo(id) {
  const file = playlistPath(id);
  let text = "";
  let size = 0;
  try {
    if (fs.existsSync(file)) {
      size = fs.statSync(file).size;
      text = fs.readFileSync(file, "utf8");
    }
  } catch (_) {}
  const segments = (text.match(/\.ts(?:\?|$)/gm) || []).length;
  return {
    playlistExists: size > 0,
    playlistSize: size,
    segmentCount: segments,
    playlistReady: size > 0 && segments > 0 && text.includes("#EXTINF")
  };
}

function stopEncoder(id) {
  const cam = cameras.get(id);
  if (!cam) return;
  cam.stopping = true;
  try {
    if (cam.proc?.stdin && !cam.proc.stdin.destroyed) cam.proc.stdin.end();
    if (isRunning(cam)) cam.proc.kill("SIGTERM");
  } catch (err) {
    console.error(`[${id}] Stop error:`, err.message);
  }
  cameras.delete(id);
}

function startEncoder(id) {
  const existing = cameras.get(id);
  if (isRunning(existing)) return existing;

  if (existing) stopEncoder(id);

  const cam = getCamera(id);
  fs.rmSync(cam.dir, { recursive: true, force: true });
  fs.mkdirSync(cam.dir, { recursive: true });

  cam.startedAt = Date.now();
  cam.stopping = false;
  cam.encoderError = null;

  const gop = CAMERA_FPS * HLS_TIME;
  const output = path.join(cam.dir, "index.m3u8");
  const segment = path.join(cam.dir, "segment_%05d.ts");

  const args = [
    "-hide_banner",
    "-loglevel", "warning",
    "-fflags", "+genpts",
    "-f", "mjpeg",
    "-framerate", String(CAMERA_FPS),
    "-i", "pipe:0",
    "-an",
    "-vf", "scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2",
    "-r", String(CAMERA_FPS),
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-profile:v", "baseline",
    "-g", String(gop),
    "-keyint_min", String(gop),
    "-sc_threshold", "0",
    "-threads", "1",
    "-f", "hls",
    "-hls_time", String(HLS_TIME),
    "-hls_list_size", String(HLS_LIST_SIZE),
    "-hls_delete_threshold", "2",
    "-hls_flags", "delete_segments+independent_segments+temp_file",
    "-hls_segment_filename", segment,
    output
  ];

  console.log(`[${id}] Starting FFmpeg: ${CAMERA_FPS} FPS, HLS ${HLS_TIME}s`);

  const proc = spawn(ffmpegInstaller.path, args, {
    stdio: ["pipe", "ignore", "pipe"]
  });

  cam.proc = proc;

  proc.stderr.on("data", data => {
    const msg = data.toString().trim();
    if (msg) {
      console.log(`[FFmpeg ${id}] ${msg}`);
      if (/error|failed|invalid/i.test(msg)) cam.encoderError = msg;
    }
  });

  proc.stdin.on("error", err => {
    if (!cam.stopping) {
      cam.encoderError = err.message;
      console.error(`[${id}] FFmpeg stdin:`, err.message);
    }
  });

  proc.on("error", err => {
    cam.encoderError = err.message;
    console.error(`[${id}] FFmpeg spawn error:`, err.message);
  });

  proc.on("exit", (code, signal) => {
    console.log(`[${id}] FFmpeg exited: code=${code}, signal=${signal}`);
    if (code && !cam.stopping) cam.encoderError ||= `FFmpeg exit ${code}`;
    if (cameras.get(id) === cam) cam.proc = null;
  });

  return cam;
}

function normalizeJpeg(input) {
  if (!Buffer.isBuffer(input) || input.length < 100 || input.length > MAX_JPEG_SIZE) {
    throw new Error("JPEG size invalid");
  }
  if (input[0] !== 0xff || input[1] !== 0xd8) {
    throw new Error("JPEG SOI marker missing");
  }

  for (let i = input.length - 2; i >= 2; i--) {
    if (input[i] === 0xff && input[i + 1] === 0xd9) {
      return input.subarray(0, i + 2);
    }
  }
  throw new Error("JPEG EOI marker missing");
}

function writeFrame(cam, jpeg) {
  const job = cam.writeQueue.then(() => new Promise((resolve, reject) => {
    if (!isRunning(cam) || !cam.proc.stdin || cam.proc.stdin.destroyed) {
      return reject(new Error("FFmpeg stdin unavailable"));
    }
    cam.proc.stdin.write(jpeg, err => err ? reject(err) : resolve());
  }));
  cam.writeQueue = job.catch(() => {});
  return job;
}

// HLS headers: do not cache a live playlist or segments.
app.use("/hls", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use("/hls", express.static(HLS_ROOT, {
  fallthrough: true,
  setHeaders(res, file) {
    if (file.endsWith(".m3u8")) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    } else if (file.endsWith(".ts")) {
      res.setHeader("Content-Type", "video/mp2t");
    }
  }
}));

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    version: "5.0.0",
    status: "ok",
    cameraId: DEFAULT_CAMERA_ID,
    endpoints: [
      "/health",
      "/api/camera/:id/frame",
      "/api/camera/:id/status",
      "/viewer/:id",
      "/hls/:id/index.m3u8"
    ]
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    uptime: process.uptime(),
    cameras: [...cameras.values()].map(cam => ({
      cameraId: cam.id,
      encoderRunning: isRunning(cam),
      frameCount: cam.frameCount,
      lastFrameAt: cam.lastFrameAt,
      ...playlistInfo(cam.id),
      encoderError: cam.encoderError
    }))
  });
});

// ESP32 sends one complete JPEG image in each POST.
app.post(
  "/api/camera/:id/frame",
  express.raw({
    type: ["image/jpeg", "application/octet-stream"],
    limit: MAX_JPEG_SIZE
  }),
  async (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const id = safeId(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: "Invalid camera ID" });

    let jpeg;
    try {
      jpeg = normalizeJpeg(req.body);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    let cam = cameras.get(id);
    if (!isRunning(cam)) {
      try {
        cam = startEncoder(id);
      } catch (err) {
        console.error(`[${id}] Encoder start failed:`, err);
        return res.status(500).json({ ok: false, error: err.message });
      }
    }

    try {
      await writeFrame(cam, jpeg);
      cam.frameCount++;
      cam.lastFrameAt = Date.now();
      cam.lastFrameSize = jpeg.length;
      cam.totalBytes += jpeg.length;
      if (cam.frameCount === 1) {
        console.log(`[${id}] First JPEG received: ${jpeg.length} bytes`);
      }
      if (cam.frameCount % 30 === 0) {
        console.log(`[${id}] frames=${cam.frameCount}, bytes=${cam.totalBytes}`);
      }
      return res.status(202).json({ ok: true, frame: cam.frameCount });
    } catch (err) {
      cam.encoderError = err.message;
      console.error(`[${id}] Frame write failed:`, err.message);
      return res.status(503).json({ ok: false, error: "FFmpeg input unavailable" });
    }
  }
);

app.get("/api/camera/:id/status", (req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "Invalid camera ID" });

  const cam = cameras.get(id);
  const hls = playlistInfo(id);

  res.json({
    cameraId: id,
    encoderRunning: isRunning(cam),
    frameCount: cam?.frameCount || 0,
    lastFrameAt: cam?.lastFrameAt || null,
    lastFrameAgeMs: cam?.lastFrameAt ? Date.now() - cam.lastFrameAt : null,
    lastFrameSize: cam?.lastFrameSize || 0,
    totalBytes: cam?.totalBytes || 0,
    ...hls,
    encoderError: cam?.encoderError || null,
    fps: CAMERA_FPS,
    hlsTime: HLS_TIME,
    streamUrl: streamUrl(id)
  });
});

app.post("/api/camera/:id/stop", (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
  const id = safeId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "Invalid camera ID" });
  stopEncoder(id);
  res.json({ ok: true, cameraId: id });
});

app.get("/viewer/:id", (req, res) => {
  const id = safeId(req.params.id);
  if (!id) return res.status(400).send("Invalid camera ID");

  const playlist = `/hls/${encodeURIComponent(id)}/index.m3u8`;
  res.type("html").send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp Camera ${id}</title>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<style>
body{margin:0;background:#11151b;color:#eee;font:16px Arial}
main{max-width:1000px;margin:24px auto;padding:12px}
video{width:100%;background:#000;max-height:75vh}
#s{padding:12px;background:#252c36;margin-top:12px;border-radius:8px}
</style></head>
<body><main><h2>T-Corp Camera ${id}</h2>
<video id="v" controls autoplay muted playsinline></video><div id="s">Đang chờ video...</div>
</main><script>
const video=document.getElementById('v'),status=document.getElementById('s');
const url=${JSON.stringify(playlist)};
async function init(){
 try{
  const r=await fetch('/api/camera/${id}/status?ts='+Date.now(),{cache:'no-store'});
  const s=await r.json();
  if(!s.playlistReady){status.textContent='Đang chờ HLS: frames '+s.frameCount+', segments '+s.segmentCount;return;}
  const src=url+'?ts='+Date.now();
  if(window.Hls&&Hls.isSupported()){
   const h=new Hls({enableWorker:true,lowLatencyMode:false,liveSyncDurationCount:3});
   h.loadSource(src);h.attachMedia(video);
   h.on(Hls.Events.MANIFEST_PARSED,()=>{status.textContent='Đã kết nối video';video.play().catch(()=>{});});
   h.on(Hls.Events.ERROR,(_e,d)=>{if(d.fatal)status.textContent='HLS: '+d.details;});
  }else if(video.canPlayType('application/vnd.apple.mpegurl')){
   video.src=src;video.play().catch(()=>{});
  }else status.textContent='Trình duyệt không hỗ trợ HLS';
 }catch(e){status.textContent='Lỗi: '+e.message;}
}
init();setInterval(()=>{if(!video.currentSrc)init();},3000);
</script></body></html>`);
});

app.use((req, res) => {
  res.status(404).json({ ok: false, error: "Not found", path: req.originalUrl });
});

app.use((err, _req, res, _next) => {
  console.error("[SERVER ERROR]", err);
  if (res.headersSent) return;
  res.status(err.status || 500).json({ ok: false, error: err.message || "Server error" });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("======================================");
  console.log("T-CORP CAMERA GATEWAY v5.0.0");
  console.log("Port:", PORT);
  console.log("FFmpeg:", ffmpegInstaller.path);
  console.log("Public URL:", PUBLIC_BASE_URL);
  console.log("Camera FPS:", CAMERA_FPS);
  console.log("HLS segment:", HLS_TIME);
  console.log("Camera authentication:", CAMERA_API_KEY ? "ENABLED" : "DISABLED - CONFIGURE CAMERA_API_KEY");
  console.log("======================================");
});

function shutdown(signal) {
  console.log(`[SERVER] ${signal}: shutting down`);
  for (const id of [...cameras.keys()]) stopEncoder(id);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
