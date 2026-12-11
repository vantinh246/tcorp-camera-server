import express from "express";

// ======================================================
// T-CORP CAMERA GATEWAY v5.0.0 - DIRECT LIVE MJPEG
// ESP32-S3-CAM -> JPEG POST -> latest-frame fanout -> MJPEG
// No FFmpeg, no HLS segments, no playback clock / frame acceleration.
// ======================================================

const app = express();
app.disable("x-powered-by");

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://tcorp-camera-server.onrender.com").replace(/\/$/, "");
const MAX_JPEG_SIZE = 300 * 1024;
const MAX_CLIENT_BUFFER = 512 * 1024;
const STALE_FRAME_MS = 15000;
const cameras = new Map();

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

function authorized(req) {
  return !!API_KEY && req.get("authorization") === `Bearer ${API_KEY}`;
}

function getCamera(id) {
  let camera = cameras.get(id);
  if (!camera) {
    camera = {
      id,
      latestFrame: null,
      lastFrameAt: 0,
      frameCount: 0,
      totalBytes: 0,
      lastFrameSize: 0,
      frameTimes: [],
      clients: new Set()
    };
    cameras.set(id, camera);
  }
  return camera;
}

function normalizeJpeg(input) {
  if (!Buffer.isBuffer(input) || input.length < 100 || input.length > MAX_JPEG_SIZE) {
    throw new Error(`Invalid JPEG size (100..${MAX_JPEG_SIZE} bytes)`);
  }
  if (input[0] !== 0xff || input[1] !== 0xd8) {
    throw new Error("JPEG SOI marker missing");
  }
  // Keep only through the first JPEG EOI marker. Reject incomplete frames.
  const eoi = input.indexOf(Buffer.from([0xff, 0xd9]), 2);
  if (eoi < 0) throw new Error("JPEG EOI marker missing; frame is incomplete");
  return input.subarray(0, eoi + 2);
}

function multipartFrame(jpeg) {
  return Buffer.concat([
    Buffer.from("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpeg.length + "\r\n\r\n"),
    jpeg,
    Buffer.from("\r\n")
  ]);
}

function sendFrameToClient(client, jpeg) {
  if (client.destroyed || client.writableEnded) return;
  // Do not queue stale frames for a slow viewer. If its socket is backpressured,
  // skip this frame and resume with the newest one after the drain event.
  if (client.__mjpegBlocked || client.writableLength > MAX_CLIENT_BUFFER) return;
  const ok = client.write(multipartFrame(jpeg));
  if (!ok) {
    client.__mjpegBlocked = true;
    client.once("drain", () => { client.__mjpegBlocked = false; });
  }
}

function publishFrame(camera, jpeg) {
  const now = Date.now();
  camera.latestFrame = jpeg; // one latest frame only; no historical frame queue
  camera.lastFrameAt = now;
  camera.frameCount++;
  camera.lastFrameSize = jpeg.length;
  camera.totalBytes += jpeg.length;
  camera.frameTimes.push(now);
  camera.frameTimes = camera.frameTimes.filter(t => now - t <= 5000);
  for (const client of camera.clients) sendFrameToClient(client, jpeg);
}

function cameraStatus(camera) {
  const now = Date.now();
  const age = camera.lastFrameAt ? now - camera.lastFrameAt : null;
  const recentFrames = camera.frameTimes.length;
  const fps = recentFrames > 1
    ? Number(((recentFrames - 1) / ((camera.frameTimes.at(-1) - camera.frameTimes[0]) / 1000)).toFixed(2))
    : 0;
  return {
    cameraId: camera.id,
    online: !!camera.latestFrame && age <= STALE_FRAME_MS,
    frameCount: camera.frameCount,
    lastFrameAt: camera.lastFrameAt || null,
    lastFrameAgeMs: age,
    lastFrameSize: camera.lastFrameSize,
    totalBytes: camera.totalBytes,
    fps,
    viewers: camera.clients.size,
    output: "MJPEG",
    streamUrl: `${PUBLIC_BASE_URL}/mjpeg/${encodeURIComponent(camera.id)}`,
    viewerUrl: `${PUBLIC_BASE_URL}/viewer/${encodeURIComponent(camera.id)}`
  };
}

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    version: "5.0.0-live-mjpeg",
    status: "ok",
    output: "MJPEG",
    endpoints: {
      health: "/health",
      frame: "POST /api/camera/:id/frame",
      status: "GET /api/camera/:id/status",
      mjpeg: "GET /mjpeg/:id",
      viewer: "/viewer/:id"
    }
  });
});

app.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    version: "5.0.0-live-mjpeg",
    uptime: process.uptime(),
    cameras: [...cameras.values()].map(cameraStatus)
  });
});

// CORS is required because the Blynk HTML Widget fetches camera status
// from the Render origin while running inside the Blynk WebView.
app.use("/api", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.post(
  "/api/camera/:id/frame",
  express.raw({ type: ["image/jpeg", "application/octet-stream"], limit: MAX_JPEG_SIZE }),
  (req, res) => {
    if (!authorized(req)) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const { id } = req.params;
    if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });

    let jpeg;
    try {
      jpeg = normalizeJpeg(req.body);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    const camera = getCamera(id);
    publishFrame(camera, jpeg);
    res.status(202).json({
      ok: true,
      cameraId: id,
      frame: camera.frameCount,
      bytes: jpeg.length,
      viewers: camera.clients.size,
      output: "MJPEG"
    });
  }
);

app.get("/api/camera/:id/status", (req, res) => {
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ ok: false, error: "Invalid camera ID" });
  const camera = cameras.get(id);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  if (!camera) {
    return res.json({
      cameraId: id, online: false, frameCount: 0, lastFrameAt: null,
      lastFrameAgeMs: null, lastFrameSize: 0, totalBytes: 0,
      fps: 0, viewers: 0, output: "MJPEG",
      streamUrl: `${PUBLIC_BASE_URL}/mjpeg/${encodeURIComponent(id)}`,
      viewerUrl: `${PUBLIC_BASE_URL}/viewer/${encodeURIComponent(id)}`
    });
  }
  res.json(cameraStatus(camera));
});

// Direct multipart MJPEG endpoint. A viewer receives each newly accepted JPEG
// as soon as the ESP32 POSTs it. There is no segmenter or playback timeline.
app.get("/mjpeg/:id", (req, res) => {
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).send("Invalid camera ID");

  const camera = getCamera(id);
  res.status(200);
  res.setHeader("Content-Type", "multipart/x-mixed-replace; boundary=frame");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  camera.clients.add(res);
  res.__mjpegBlocked = false;
  if (camera.latestFrame) sendFrameToClient(res, camera.latestFrame);
  console.log(`[MJPEG ${id}] Viewer connected. viewers=${camera.clients.size}`);

  const cleanup = () => {
    camera.clients.delete(res);
    console.log(`[MJPEG ${id}] Viewer disconnected. viewers=${camera.clients.size}`);
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
});

app.get("/viewer/:id", (req, res) => {
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).send("Invalid camera ID");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.type("html").send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp MJPEG Camera ${id}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#101722;color:#f8fafc;font-family:Arial,sans-serif;padding:16px}
main{max-width:1000px;margin:auto}.panel{background:#1e293b;border-radius:12px;padding:16px;margin-bottom:14px}
h2{margin:0 0 12px;color:#38bdf8}.screen{background:#000;border-radius:8px;overflow:hidden;min-height:220px;display:flex;align-items:center;justify-content:center}
img{display:block;width:100%;height:auto;max-height:75vh;object-fit:contain}.meta{color:#cbd5e1;font-size:14px;line-height:1.8;margin-top:10px}.good{color:#4ade80}.bad{color:#f87171}button{padding:11px 16px;border:0;border-radius:7px;background:#0284c7;color:white;font-weight:bold;margin:12px 8px 0 0}
</style></head><body><main>
<div class="panel"><h2>T-Corp Camera - ${id}</h2><div id="state">Đang kết nối...</div></div>
<div class="panel"><div class="screen"><img id="feed" alt="Đang chờ camera gửi frame"></div>
<button onclick="reconnect()">KẾT NỐI LẠI</button><div class="meta" id="stats">Đang lấy thông tin...</div></div>
</main><script>
const id=${JSON.stringify(id)};const feed=document.getElementById('feed');const state=document.getElementById('state');const stats=document.getElementById('stats');
function reconnect(){feed.src='/mjpeg/'+encodeURIComponent(id)+'?t='+Date.now();}
async function poll(){try{const r=await fetch('/api/camera/'+encodeURIComponent(id)+'/status?t='+Date.now(),{cache:'no-store'});const s=await r.json();
state.innerHTML=s.online?'<span class="good">● CAMERA ONLINE - MJPEG LIVE</span>':'<span class="bad">● ĐANG CHỜ FRAME MỚI</span>';
stats.textContent='FPS thực tế: '+s.fps+' | Frame nhận: '+s.frameCount+' | JPEG: '+s.lastFrameSize+' bytes | Trễ frame gần nhất: '+(s.lastFrameAgeMs===null?'--':s.lastFrameAgeMs+' ms')+' | Người xem: '+s.viewers;
}catch(e){state.textContent='Lỗi trạng thái: '+e.message;}}
feed.onerror=()=>{state.innerHTML='<span class="bad">Mất kết nối MJPEG. Đang thử kết nối lại...</span>';setTimeout(reconnect,2000);};
reconnect();poll();setInterval(poll,1000);
</script></body></html>`);
});

app.use((req, res) => res.status(404).json({ ok: false, error: "Not found", path: req.originalUrl }));
app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ ok: false, error: err.message || "Internal server error" });
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("==================================");
  console.log("T-CORP CAMERA GATEWAY v5.0.0 LIVE MJPEG");
  console.log("Port:", PORT);
  console.log("Public URL:", PUBLIC_BASE_URL);
  console.log("Output: direct multipart MJPEG (no FFmpeg / no HLS)");
  console.log("API authentication:", API_KEY ? "ENABLED" : "NOT CONFIGURED - uploads rejected");
  console.log("Server started successfully");
  console.log("==================================");
});

function shutdown(signal) {
  console.log(`[SERVER] Received ${signal}; closing MJPEG viewers`);
  for (const camera of cameras.values()) {
    for (const client of camera.clients) client.end();
    camera.clients.clear();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
