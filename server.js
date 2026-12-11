import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

// ======================================================
// T-CORP CAMERA GATEWAY v4.1.0 LIVE HLS
// ESP32-S3-CAM -> live JPEG frames -> FFmpeg/H.264 -> rolling LIVE HLS (no VOD)
// ======================================================

const app = express();
app.disable("x-powered-by");

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL || "https://tcorp-camera-server.onrender.com"
).replace(/\/$/, "");

// Render's local filesystem is temporary. HLS files are recreated after restart.
const ROOT = path.join(os.tmpdir(), "tcorp-hls");
const INPUT_FPS = Math.max(1, Math.min(15, Number(process.env.CAMERA_FPS || 5)));
const HLS_TIME = Math.max(1, Number(process.env.HLS_TIME || 1));
const HLS_LIST_SIZE = Math.max(3, Number(process.env.HLS_LIST_SIZE || 4));
const MAX_JPEG_SIZE = 300 * 1024;
const STALE_FRAME_MS = 15000;

const cameras = new Map();
fs.mkdirSync(ROOT, { recursive: true });

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

function authorized(req) {
  // Configure CAMERA_API_KEY on Render and send the same key from ESP32.
  if (!API_KEY) return false;
  return (req.get("authorization") || "") === `Bearer ${API_KEY}`;
}

function isProcessRunning(item) {
  return !!item?.proc && item.proc.exitCode === null && item.proc.signalCode === null;
}

function getCameraDir(id) {
  return path.join(ROOT, id);
}

function getPlaylistPath(id) {
  return path.join(getCameraDir(id), "index.m3u8");
}

function getStreamUrl(id) {
  return `${PUBLIC_BASE_URL}/hls/${encodeURIComponent(id)}/index.m3u8`;
}

function getPlaylistInfo(id) {
  const playlist = getPlaylistPath(id);
  let playlistExists = false;
  let playlistSize = 0;
  let segmentCount = 0;
  let playlistText = "";

  try {
    playlistExists = fs.existsSync(playlist);
    if (playlistExists) {
      playlistSize = fs.statSync(playlist).size;
      playlistText = fs.readFileSync(playlist, "utf8");
      segmentCount = (playlistText.match(/\.ts(?:\?|$)/gm) || []).length;
    }
  } catch (err) {
    console.error(`[HLS ${id}] Playlist check failed:`, err.message);
  }

  return { playlistExists, playlistSize, segmentCount, playlistText };
}

// HLS files must not be cached by browsers/CDNs while the playlist is changing.
app.use("/hls", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use(
  "/hls",
  express.static(ROOT, {
    fallthrough: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith(".m3u8")) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      } else if (filePath.endsWith(".ts")) {
        res.setHeader("Content-Type", "video/mp2t");
      }
    }
  })
);

function stopCamera(id) {
  const item = cameras.get(id);
  if (!item) return;

  console.log(`[CAMERA ${id}] Stopping FFmpeg`);
  item.stopping = true;
  try {
    if (item.proc?.stdin && !item.proc.stdin.destroyed) item.proc.stdin.end();
    if (isProcessRunning(item)) item.proc.kill("SIGTERM");
  } catch (err) {
    console.error(`[CAMERA ${id}] Stop error:`, err.message);
  }
  cameras.delete(id);
}

function startCamera(id) {
  if (!safeId(id)) throw new Error("Invalid camera ID");
  stopCamera(id);

  const dir = getCameraDir(id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const playlist = path.join(dir, "index.m3u8");
  const segmentPattern = path.join(dir, "segment_%05d.ts");
  const gop = INPUT_FPS * HLS_TIME;

  const args = [
    "-hide_banner",
    "-loglevel", "warning",
    "-fflags", "+genpts",
    "-f", "mjpeg",
    "-framerate", String(INPUT_FPS),
    "-i", "pipe:0",
    "-an",
    "-vf", "scale='min(640,iw)':-2",
    "-r", String(INPUT_FPS),
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-profile:v", "baseline",
    "-level", "3.0",
    "-g", String(gop),
    "-keyint_min", String(gop),
    "-sc_threshold", "0",
    "-force_key_frames", `expr:gte(t,n_forced*${HLS_TIME})`,
    "-flush_packets", "1",
    "-f", "hls",
    "-hls_time", String(HLS_TIME),
    "-hls_list_size", String(HLS_LIST_SIZE),
    "-hls_delete_threshold", "2",
    // Explicit rolling LIVE playlist: never mark this stream as VOD and never
    // append #EXT-X-ENDLIST when FFmpeg closes the current live playlist.
    "-hls_flags", "delete_segments+independent_segments+temp_file+omit_endlist",
    "-hls_segment_filename", segmentPattern,
    playlist
  ];

  console.log(`[CAMERA ${id}] Starting FFmpeg; FPS=${INPUT_FPS}, HLS=${HLS_TIME}s`);
  const proc = spawn(ffmpegInstaller.path, args, {
    stdio: ["pipe", "ignore", "pipe"]
  });

  const item = {
    id,
    proc,
    dir,
    playlist,
    startedAt: Date.now(),
    lastFrameAt: null,
    frameCount: 0,
    lastFrameSize: 0,
    totalBytes: 0,
    encoderError: null,
    writeQueue: Promise.resolve(),
    stopping: false
  };
  cameras.set(id, item);

  proc.stderr.on("data", chunk => {
    const message = chunk.toString().trim();
    if (!message) return;
    console.log(`[FFMPEG ${id}] ${message}`);
    if (/error|failed|invalid|could not/i.test(message)) item.encoderError = message;
  });

  proc.stdin.on("error", err => {
    if (!item.stopping) {
      item.encoderError = err.message;
      console.error(`[CAMERA ${id}] FFmpeg stdin:`, err.message);
    }
  });

  proc.on("error", err => {
    item.encoderError = err.message;
    console.error(`[CAMERA ${id}] FFmpeg spawn error:`, err.message);
  });

  proc.on("exit", (code, signal) => {
    console.log(`[CAMERA ${id}] FFmpeg exit code=${code}, signal=${signal}`);
    if (code !== 0 && code !== null && !item.stopping) {
      item.encoderError ||= `FFmpeg exit code ${code}`;
    }
    if (cameras.get(id) === item) cameras.delete(id);
  });

  return item;
}

// Normalize JPEG framing. FFmpeg's MJPEG demuxer expects complete JPEG images.
function normalizeJpeg(input) {
  if (!Buffer.isBuffer(input) || input.length < 100 || input.length > MAX_JPEG_SIZE) {
    throw new Error("Invalid JPEG size");
  }
  if (input[0] !== 0xff || input[1] !== 0xd8) {
    throw new Error("JPEG SOI marker missing");
  }

  // Remove bytes after the first EOI if a sender included trailing data.
  let eoi = -1;
  for (let i = input.length - 2; i >= 2; i--) {
    if (input[i] === 0xff && input[i + 1] === 0xd9) {
      eoi = i;
      break;
    }
  }

  if (eoi >= 0) return input.subarray(0, eoi + 2);

  // Recover a truncated frame by appending JPEG EOI. FFmpeg previously logged
  // "EOI missing, emulating" for this camera stream.
  return Buffer.concat([input, Buffer.from([0xff, 0xd9])]);
}

function writeFrame(camera, jpeg) {
  // Serialize writes and respect Node stream backpressure. This prevents a fast
  // HTTP sender from building an unbounded queue in FFmpeg stdin.
  const pendingWrite = camera.writeQueue.then(() => new Promise((resolve, reject) => {
    if (!isProcessRunning(camera) || !camera.proc.stdin || camera.proc.stdin.destroyed || !camera.proc.stdin.writable) {
      return reject(new Error("FFmpeg input unavailable"));
    }
    camera.proc.stdin.write(jpeg, err => err ? reject(err) : resolve());
  }));
  // Keep the queue usable after an individual failed write.
  camera.writeQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    version: "4.1.0-live",
    status: "ok",
    endpoints: {
      health: "/health",
      start: "POST /api/camera/:id/start",
      frame: "POST /api/camera/:id/frame",
      stop: "POST /api/camera/:id/stop",
      status: "GET /api/camera/:id/status",
      viewer: "/viewer/:id",
      hls: "/hls/:id/index.m3u8"
    }
  });
});

app.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  const list = [...cameras.values()].map(item => ({
    cameraId: item.id,
    encoderRunning: isProcessRunning(item),
    frameCount: item.frameCount,
    lastFrameAt: item.lastFrameAt,
    ...getPlaylistInfo(item.id)
  }));
  res.json({ ok: true, service: "tcorp-camera-server", uptime: process.uptime(), cameras: list });
});

app.post("/api/camera/:id/start", (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });
  try {
    const camera = startCamera(id);
    res.json({ ok: true, cameraId: id, message: "HLS encoder started", streamUrl: getStreamUrl(id) });
  } catch (err) {
    console.error("Start camera error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post(
  "/api/camera/:id/frame",
  express.raw({ type: ["image/jpeg", "application/octet-stream"], limit: MAX_JPEG_SIZE }),
  async (req, res) => {
    if (!authorized(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const { id } = req.params;
    if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });

    let jpeg;
    try {
      jpeg = normalizeJpeg(req.body);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    let camera = cameras.get(id);
    if (!isProcessRunning(camera)) {
      try {
        camera = startCamera(id);
      } catch (err) {
        console.error(`[CAMERA ${id}] Cannot start FFmpeg:`, err);
        return res.status(500).json({ ok: false, error: "Cannot start FFmpeg", detail: err.message });
      }
    }

    try {
      await writeFrame(camera, jpeg);
      camera.frameCount++;
      camera.lastFrameAt = Date.now();
      camera.lastFrameSize = jpeg.length;
      camera.totalBytes += jpeg.length;
      if (camera.frameCount === 1) console.log(`[CAMERA ${id}] First JPEG received: ${jpeg.length} bytes`);
      if (camera.frameCount % 20 === 0) {
        const hls = getPlaylistInfo(id);
        console.log(`[CAMERA ${id}] Frames=${camera.frameCount}, JPEG=${jpeg.length}, playlist=${hls.playlistExists}, segments=${hls.segmentCount}`);
      }
      return res.sendStatus(202);
    } catch (err) {
      camera.encoderError = err.message;
      console.error(`[CAMERA ${id}] Frame write failed:`, err.message);
      return res.status(503).json({ ok: false, error: "FFmpeg input unavailable", detail: err.message });
    }
  }
);

app.post("/api/camera/:id/stop", (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });
  stopCamera(id);
  res.json({ ok: true, cameraId: id, message: "Camera encoder stopped" });
});

app.get("/api/camera/:id/status", (req, res) => {
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });
  const camera = cameras.get(id);
  const hls = getPlaylistInfo(id);
  const lastFrameAge = camera?.lastFrameAt ? Date.now() - camera.lastFrameAt : null;
  res.json({
    cameraId: id,
    encoderRunning: isProcessRunning(camera),
    frameCount: camera?.frameCount || 0,
    lastFrameAt: camera?.lastFrameAt || null,
    lastFrameAge,
    lastFrameSize: camera?.lastFrameSize || 0,
    totalBytes: camera?.totalBytes || 0,
    playlistExists: hls.playlistExists,
    playlistSize: hls.playlistSize,
    segmentCount: hls.segmentCount,
    playlistReady: hls.playlistExists && hls.segmentCount > 0 && hls.playlistText.includes("#EXTINF"),
    encoderError: camera?.encoderError || null,
    output: "HLS",
    fps: INPUT_FPS,
    hlsTime: HLS_TIME,
    streamUrl: getStreamUrl(id)
  });
});

app.get("/viewer/:id", (req, res) => {
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).send("Invalid camera ID");

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp Camera ${id}</title><script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<style>
*{box-sizing:border-box}body{margin:0;background:#17191f;color:#fff;font-family:Arial,sans-serif}header{padding:16px 20px;background:#22252d;font-size:18px;font-weight:bold}main{width:100%;max-width:1100px;margin:25px auto;padding:12px}.video-container{background:#000;border-radius:8px;overflow:hidden}video{display:block;width:100%;max-height:75vh;min-height:240px;background:#000}#status{margin-top:15px;padding:12px;background:#252a33;border-radius:6px;color:#ffc107;overflow-wrap:anywhere}.controls{display:flex;gap:10px;margin-top:15px;flex-wrap:wrap}button{padding:11px 20px;border:0;border-radius:5px;background:#087dff;color:#fff;cursor:pointer;font-size:14px}.info{margin-top:15px;color:#aaa;font-size:13px}
</style></head><body>
<header>T-Corp Camera: ${id}</header><main>
<div class="video-container"><video id="video" controls autoplay muted playsinline></video></div>
<div id="status">Đang kiểm tra camera và chờ HLS playlist...</div>
<div class="controls"><button onclick="startVideo(true)">KẾT NỐI LIVE</button><button onclick="reloadVideo()">TẢI LẠI LIVE</button></div>
<div class="info">Camera ID: ${id}<br>Stream: LIVE HLS (rolling playlist)</div>
</main><script>
const video=document.getElementById('video');const statusBox=document.getElementById('status');
const statusUrl='/api/camera/${id}/status';const baseStreamUrl='/hls/${id}/index.m3u8';let hls=null;let pollTimer=null;let retryTimer=null;let started=false;
function setStatus(t,c){statusBox.textContent=t;if(c)statusBox.style.color=c;}
function destroyPlayer(){if(hls){hls.destroy();hls=null;}video.pause();video.removeAttribute('src');video.load();started=false;}
async function checkAndPlay(force=false){try{const r=await fetch(statusUrl+'?t='+Date.now(),{cache:'no-store'});const s=await r.json();if(!s.playlistReady){setStatus('Đang chờ HLS playlist... Encoder: '+(s.encoderRunning?'RUNNING':'STOPPED')+' | Frames: '+s.frameCount+' | Segments: '+s.segmentCount,'#ffc107');return false;}if(!started||force){startPlayer();}return true;}catch(e){setStatus('Không đọc được trạng thái camera: '+e.message,'#ff5252');return false;}}
function startPlayer(){destroyPlayer();started=true;const streamUrl=baseStreamUrl+'?t='+Date.now();setStatus('Đã có playlist. Đang tải video...','#00df83');
 if(window.Hls&&Hls.isSupported()){
  hls=new Hls({enableWorker:true,lowLatencyMode:true,liveSyncDurationCount:2,liveMaxLatencyDurationCount:4,maxLiveSyncPlaybackRate:1.25,maxBufferLength:6,maxMaxBufferLength:10,backBufferLength:0,manifestLoadingMaxRetry:10,manifestLoadingRetryDelay:1000,levelLoadingMaxRetry:10,fragLoadingMaxRetry:10,liveDurationInfinity:true});
  hls.loadSource(streamUrl);hls.attachMedia(video);
  hls.on(Hls.Events.MANIFEST_PARSED,()=>{setStatus('Đã kết nối HLS. Đang phát video.','#00df83');video.play().catch(()=>setStatus('Đã kết nối. Nhấn Play để xem video.','#ffc107'));});
  hls.on(Hls.Events.ERROR,(_e,d)=>{console.error('HLS error',d);if(d.fatal){setStatus('Lỗi phát video: '+d.details,'#ff5252');if(d.type===Hls.ErrorTypes.NETWORK_ERROR){hls.startLoad();}else if(d.type===Hls.ErrorTypes.MEDIA_ERROR){hls.recoverMediaError();}else{setTimeout(()=>checkAndPlay(true),2500);}}});
 }else if(video.canPlayType('application/vnd.apple.mpegurl')){video.src=streamUrl;video.play().catch(()=>setStatus('Đã tải luồng. Nhấn Play để xem video.','#ffc107'));}
 else{setStatus('Trình duyệt không hỗ trợ HLS. Hãy dùng Chrome/Cốc Cốc mới.','#ff5252');}
}
async function startVideo(force=true){if(force)destroyPlayer();await checkAndPlay(force);}
function reloadVideo(){startVideo(true);}
if(pollTimer)clearInterval(pollTimer);pollTimer=setInterval(()=>{if(!started)checkAndPlay(false);},2000);
checkAndPlay(false);
</script></body></html>`);
});

app.use((req, res) => {
  res.status(404).json({ ok: false, error: "Not found", path: req.originalUrl });
});

app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ ok: false, error: err.message || "Internal server error" });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("==================================");
  console.log(" T-CORP CAMERA GATEWAY v4.1.0 LIVE HLS");
  console.log("==================================");
  console.log("Port:", PORT);
  console.log("HLS folder:", ROOT);
  console.log("FFmpeg:", ffmpegInstaller.path);
  console.log("Public URL:", PUBLIC_BASE_URL);
  console.log("Input FPS:", INPUT_FPS);
  console.log("HLS mode: LIVE rolling playlist (no VOD / omit_endlist)");
  console.log("HLS segment time:", HLS_TIME);
  console.log("HLS live window:", HLS_LIST_SIZE, "segments");
  console.log("API authentication:", API_KEY ? "ENABLED" : "NOT CONFIGURED - camera uploads will be rejected");
  console.log("Server started successfully");
  console.log("==================================");
});

function shutdown(signal) {
  console.log(`[SERVER] Received ${signal}; shutting down`);
  for (const id of [...cameras.keys()]) stopCamera(id);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
