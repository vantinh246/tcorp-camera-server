
/*
=========================================================
 T-CORP CAMERA SERVER
 Version 5.0
 ESP32-S3-CAM N16R8 + OV2640
 Hardware JPEG -> HTTP -> FFmpeg -> HLS
 Node.js ES Module
=========================================================
*/

import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

// =====================================================
// 1. CONFIGURATION
// =====================================================

const PORT = Number(process.env.PORT || 10000);

const CAMERA_API_TOKEN =
  process.env.CAMERA_API_TOKEN ||
  process.env.CAMERA_API_KEY ||
  "";

const PUBLIC_URL =
  process.env.PUBLIC_URL ||
  process.env.PUBLIC_BASE_URL ||
  "https://tcorp-camera-server.onrender.com";

const FFMPEG_PATH =
  process.env.FFMPEG_PATH ||
  ffmpegInstaller?.path ||
  "ffmpeg";

const HLS_ROOT =
  process.env.HLS_DIR ||
  path.join(os.tmpdir(), "tcorp-hls");

const CAMERA_FPS = Math.max(
  1,
  Math.min(10, Number(process.env.CAMERA_FPS || 3))
);

const HLS_TIME = Math.max(
  1,
  Number(process.env.HLS_TIME || 2)
);

const HLS_LIST_SIZE = Math.max(
  3,
  Number(process.env.HLS_LIST_SIZE || 6)
);

const MAX_JPEG_BYTES =
  Number(process.env.MAX_JPEG_BYTES || 2 * 1024 * 1024);

const MAX_QUEUE_LENGTH = 2;

// =====================================================
// 2. INITIALIZATION
// =====================================================

fs.mkdirSync(HLS_ROOT, { recursive: true });

const app = express();

app.disable("x-powered-by");

console.log("======================================");
console.log(" T-CORP CAMERA SERVER v5.0");
console.log("======================================");
console.log("Node:", process.version);
console.log("Port:", PORT);
console.log("FFmpeg:", FFMPEG_PATH);
console.log("HLS root:", HLS_ROOT);
console.log("Camera FPS:", CAMERA_FPS);
console.log("HLS duration:", HLS_TIME);
console.log("Authentication:", CAMERA_API_TOKEN ? "ON" : "OFF");
console.log("======================================");

// =====================================================
// 3. CORS
// =====================================================

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Camera-Token"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// JSON parser only applies to JSON requests.
// JPEG routes use express.raw().
app.use(express.json({ limit: "1mb" }));

// =====================================================
// 4. CAMERA STORAGE
// =====================================================

const cameras = new Map();

function safeCameraId(value) {
  const id = String(value || "");

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    return null;
  }

  return id;
}

function getCamera(cameraId) {
  let camera = cameras.get(cameraId);

  if (!camera) {
    const outputDir = path.join(HLS_ROOT, cameraId);

    fs.mkdirSync(outputDir, { recursive: true });

    camera = {
      id: cameraId,
      outputDir,

      playlist: path.join(outputDir, "index.m3u8"),

      encoder: null,
      encoderRunning: false,
      writing: false,

      queue: [],

      lastFrameAt: null,
      lastFrameSize: 0,
      totalFrames: 0,

      startedAt: null,
      lastError: null
    };

    cameras.set(cameraId, camera);
  }

  return camera;
}

// =====================================================
// 5. AUTHENTICATION
// =====================================================

function authenticateCamera(req, res, next) {
  if (!CAMERA_API_TOKEN) {
    return next();
  }

  const authorization = req.headers.authorization || "";

  let bearerToken = "";

  if (authorization.startsWith("Bearer ")) {
    bearerToken = authorization.substring(7).trim();
  }

  const headerToken = String(
    req.headers["x-camera-token"] || ""
  ).trim();

  const suppliedToken = bearerToken || headerToken;

  if (suppliedToken !== CAMERA_API_TOKEN) {
    console.log("[AUTH] Camera authentication failed");

    return res.status(401).json({
      success: false,
      error: "Unauthorized"
    });
  }

  next();
}

// =====================================================
// 6. CLEAN HLS DIRECTORY
// =====================================================

function cleanHLSDirectory(camera) {
  try {
    fs.mkdirSync(camera.outputDir, { recursive: true });

    const files = fs.readdirSync(camera.outputDir);

    for (const file of files) {
      fs.unlinkSync(path.join(camera.outputDir, file));
    }

  } catch (error) {
    console.error(
      `[${camera.id}] HLS cleanup error:`,
      error.message
    );
  }
}

// =====================================================
// 7. STOP FFMPEG
// =====================================================

function stopEncoder(camera) {
  const child = camera.encoder;

  camera.encoder = null;
  camera.encoderRunning = false;
  camera.writing = false;
  camera.queue = [];

  if (child) {
    try {
      child.kill("SIGTERM");
    } catch (error) {
      console.error("[FFMPEG] Stop error:", error.message);
    }
  }

  console.log(`[${camera.id}] Encoder stopped`);
}

// =====================================================
// 8. START FFMPEG
// =====================================================

function startEncoder(camera) {
  if (camera.encoderRunning && camera.encoder) {
    return true;
  }

  cleanHLSDirectory(camera);

  const id = camera.id;

  const args = [
    "-hide_banner",
    "-loglevel", "warning",

    // Input: concatenated JPEG images from ESP32.
    "-f", "mjpeg",
    "-framerate", String(CAMERA_FPS),
    "-i", "pipe:0",

    // Video only.
    "-an",

    // H.264 encoding.
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-threads", "1",
    "-crf", "23",

    // Output frame rate.
    "-r", String(CAMERA_FPS),

    // Keyframe interval.
    "-g", String(CAMERA_FPS * HLS_TIME),
    "-keyint_min", String(CAMERA_FPS * HLS_TIME),
    "-sc_threshold", "0",

    // HLS.
    "-f", "hls",
    "-hls_time", String(HLS_TIME),
    "-hls_list_size", String(HLS_LIST_SIZE),

    "-hls_flags",
    "delete_segments+append_list+independent_segments+temp_file",

    "-hls_segment_filename",
    path.join(camera.outputDir, "segment_%05d.ts"),

    camera.playlist
  ];

  console.log(`[${id}] Starting FFmpeg`);
  console.log(`[${id}] Input FPS: ${CAMERA_FPS}`);

  let child;

  try {
    child = spawn(FFMPEG_PATH, args, {
      stdio: ["pipe", "ignore", "pipe"]
    });

  } catch (error) {
    camera.lastError = error.message;

    console.error(
      `[${id}] FFmpeg spawn failed:`,
      error.message
    );

    return false;
  }

  camera.encoder = child;
  camera.encoderRunning = true;
  camera.startedAt = new Date().toISOString();
  camera.lastError = null;

  child.stderr.on("data", (data) => {
    const message = data.toString().trim();

    if (message) {
      console.log(`[FFMPEG ${id}] ${message}`);
    }
  });

  child.on("error", (error) => {
    camera.lastError = error.message;

    console.error(
      `[${id}] FFmpeg process error:`,
      error.message
    );

    if (camera.encoder === child) {
      camera.encoder = null;
      camera.encoderRunning = false;
      camera.writing = false;
      camera.queue = [];
    }
  });

  child.on("close", (code) => {
    console.log(`[${id}] FFmpeg exited: ${code}`);

    if (camera.encoder === child) {
      camera.encoder = null;
      camera.encoderRunning = false;
      camera.writing = false;
      camera.queue = [];
    }
  });

  child.stdin.on("error", (error) => {
    camera.lastError = error.message;

    console.error(
      `[${id}] FFmpeg stdin error:`,
      error.message
    );
  });

  return true;
}

// =====================================================
// 9. JPEG QUEUE
// =====================================================

function pumpQueue(camera) {
  if (!camera.encoderRunning || !camera.encoder) {
    return;
  }

  if (camera.writing) {
    return;
  }

  const child = camera.encoder;
  const stdin = child.stdin;

  if (
    !stdin ||
    stdin.destroyed ||
    stdin.writableEnded
  ) {
    return;
  }

  if (camera.queue.length === 0) {
    return;
  }

  const frame = camera.queue.shift();

  camera.writing = true;

  try {
    stdin.write(frame, (error) => {
      camera.writing = false;

      if (error) {
        camera.lastError = error.message;

        console.error(
          `[${camera.id}] JPEG write error:`,
          error.message
        );

        return;
      }

      // Send next queued frame after previous write completes.
      pumpQueue(camera);
    });

  } catch (error) {
    camera.writing = false;
    camera.lastError = error.message;

    console.error(
      `[${camera.id}] Write exception:`,
      error.message
    );
  }
}

function enqueueFrame(camera, jpeg) {
  if (!camera.encoderRunning || !camera.encoder) {
    const started = startEncoder(camera);

    if (!started) {
      return false;
    }
  }

  // Discard oldest queued frame if encoder falls behind.
  while (camera.queue.length >= MAX_QUEUE_LENGTH) {
    camera.queue.shift();
  }

  camera.queue.push(jpeg);

  pumpQueue(camera);

  return true;
}

// =====================================================
// 10. HEALTH CHECK
// =====================================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    service: "T-Corp Camera Server",
    version: "5.0",
    status: "running",

    endpoints: {
      health: "/health",
      cameras: "/api/cameras",
      uploadFrame: "/api/camera/:cameraId/frame",
      cameraStatus: "/api/camera/:cameraId/status",
      viewer: "/viewer/:cameraId",
      playlist: "/hls/:cameraId/index.m3u8"
    }
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    version: "5.0",
    time: new Date().toISOString()
  });
});

// =====================================================
// 11. JPEG RAW BODY PARSER
// =====================================================

const jpegParser = express.raw({
  type: [
    "image/jpeg",
    "application/octet-stream",
    "*/*"
  ],
  limit: MAX_JPEG_BYTES
});

// =====================================================
// 12. RECEIVE JPEG FRAME
// =====================================================

function receiveFrame(req, res) {
  const cameraId = safeCameraId(req.params.cameraId);

  if (!cameraId) {
    return res.status(400).json({
      success: false,
      error: "Invalid camera ID"
    });
  }

  const jpeg = req.body;

  if (!Buffer.isBuffer(jpeg) || jpeg.length < 100) {
    return res.status(400).json({
      success: false,
      error: "Invalid JPEG frame"
    });
  }

  // JPEG SOI signature.
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    return res.status(400).json({
      success: false,
      error: "Invalid JPEG start marker"
    });
  }

  // JPEG EOI signature.
  if (
    jpeg[jpeg.length - 2] !== 0xff ||
    jpeg[jpeg.length - 1] !== 0xd9
  ) {
    return res.status(400).json({
      success: false,
      error: "Incomplete JPEG frame"
    });
  }

  const camera = getCamera(cameraId);

  const accepted = enqueueFrame(camera, jpeg);

  if (!accepted) {
    return res.status(503).json({
      success: false,
      error: "FFmpeg unavailable"
    });
  }

  camera.lastFrameAt = new Date().toISOString();
  camera.lastFrameSize = jpeg.length;
  camera.totalFrames++;

  if (
    camera.totalFrames === 1 ||
    camera.totalFrames % 30 === 0
  ) {
    console.log(
      `[${cameraId}] Frame=${camera.totalFrames}` +
      ` Size=${jpeg.length} bytes` +
      ` Queue=${camera.queue.length}`
    );
  }

  return res.status(200).json({
    success: true,
    cameraId,
    frame: camera.totalFrames,
    size: jpeg.length,
    encoderRunning: camera.encoderRunning
  });
}

// Firmware v5.0 endpoint.
app.post(
  "/api/camera/:cameraId/frame",
  authenticateCamera,
  jpegParser,
  receiveFrame
);

// Backward-compatible endpoint.
app.post(
  "/api/camera/:cameraId/upload",
  authenticateCamera,
  jpegParser,
  receiveFrame
);

// =====================================================
// 13. CAMERA STATUS
// =====================================================

function getCameraStatus(camera) {
  const lastFrameMs = camera.lastFrameAt
    ? Date.now() - new Date(camera.lastFrameAt).getTime()
    : null;

  return {
    cameraId: camera.id,

    online:
      lastFrameMs !== null &&
      lastFrameMs < 15000,

    encoderRunning: camera.encoderRunning,

    lastFrameAt: camera.lastFrameAt,
    lastFrameAgoMs: lastFrameMs,

    lastFrameSize: camera.lastFrameSize,
    totalFrames: camera.totalFrames,

    queuedFrames: camera.queue.length,

    startedAt: camera.startedAt,
    lastError: camera.lastError,

    viewerUrl:
      `${PUBLIC_URL}/viewer/${camera.id}`,

    playlistUrl:
      `${PUBLIC_URL}/hls/${camera.id}/index.m3u8`
  };
}

app.get("/api/camera/:cameraId/status", (req, res) => {
  const cameraId = safeCameraId(req.params.cameraId);

  if (!cameraId) {
    return res.status(400).json({
      success: false,
      error: "Invalid camera ID"
    });
  }

  const camera = cameras.get(cameraId);

  if (!camera) {
    return res.json({
      success: true,
      cameraId,
      online: false,
      encoderRunning: false,
      totalFrames: 0,
      lastFrameAt: null
    });
  }

  res.json({
    success: true,
    ...getCameraStatus(camera)
  });
});

// =====================================================
// 14. LIST CAMERAS
// =====================================================

app.get("/api/cameras", (req, res) => {
  const list = [];

  for (const camera of cameras.values()) {
    list.push(getCameraStatus(camera));
  }

  res.json({
    success: true,
    count: list.length,
    cameras: list
  });
});

// =====================================================
// 15. START / STOP CAMERA
// =====================================================

app.post(
  "/api/camera/:cameraId/start",
  authenticateCamera,
  (req, res) => {
    const cameraId = safeCameraId(req.params.cameraId);

    if (!cameraId) {
      return res.status(400).json({
        success: false,
        error: "Invalid camera ID"
      });
    }

    const camera = getCamera(cameraId);

    const started = startEncoder(camera);

    res.status(started ? 200 : 503).json({
      success: started,
      cameraId,
      encoderRunning: camera.encoderRunning
    });
  }
);

app.post(
  "/api/camera/:cameraId/stop",
  authenticateCamera,
  (req, res) => {
    const cameraId = safeCameraId(req.params.cameraId);

    if (!cameraId) {
      return res.status(400).json({
        success: false,
        error: "Invalid camera ID"
      });
    }

    const camera = cameras.get(cameraId);

    if (camera) {
      stopEncoder(camera);
    }

    res.json({
      success: true,
      cameraId,
      encoderRunning: false
    });
  }
);

// =====================================================
// 16. HLS FILE SERVER
// =====================================================

app.get("/hls/:cameraId/:file", (req, res) => {
  const cameraId = safeCameraId(req.params.cameraId);

  const file = String(req.params.file || "");

  if (!cameraId) {
    return res.sendStatus(400);
  }

  if (!/^[a-zA-Z0-9_.-]+$/.test(file)) {
    return res.sendStatus(400);
  }

  if (
    !file.endsWith(".m3u8") &&
    !file.endsWith(".ts")
  ) {
    return res.sendStatus(403);
  }

  const filePath = path.join(
    HLS_ROOT,
    cameraId,
    file
  );

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("HLS file not ready");
  }

  res.setHeader("Access-Control-Allow-Origin", "*");

  if (file.endsWith(".m3u8")) {
    res.setHeader(
      "Content-Type",
      "application/vnd.apple.mpegurl"
    );

    res.setHeader(
      "Cache-Control",
      "no-cache, no-store, must-revalidate"
    );

  } else {
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "public, max-age=5");
  }

  res.sendFile(filePath);
});

// =====================================================
// 17. CAMERA VIEWER
// =====================================================

app.get("/viewer/:cameraId", (req, res) => {
  const cameraId = safeCameraId(req.params.cameraId);

  if (!cameraId) {
    return res.status(400).send("Invalid camera ID");
  }

  const playlistUrl =
    `/hls/${encodeURIComponent(cameraId)}/index.m3u8`;

  res.setHeader(
    "Content-Type",
    "text/html; charset=utf-8"
  );

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp Camera</title>

<style>
*{box-sizing:border-box}
body{
 margin:0;
 padding:20px;
 background:#101820;
 color:white;
 font-family:Arial,sans-serif;
 text-align:center
}
.container{max-width:1000px;margin:auto}
h2{margin:10px 0 18px}
video{
 width:100%;
 background:black;
 border-radius:10px;
 border:1px solid #34495e
}
.status{
 margin:15px;
 color:#9ee7ad;
 font-size:14px
}
button{
 padding:11px 22px;
 border:0;
 border-radius:6px;
 background:#1685e5;
 color:white;
 cursor:pointer
}
</style>
</head>

<body>
<div class="container">

<h2>T-Corp Camera</h2>
<p>Camera ID: ${cameraId}</p>

<video id="video" controls autoplay muted playsinline></video>

<div class="status" id="status">
Waiting for camera...
</div>

<button onclick="reloadStream()">Reconnect</button>

</div>

<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>

<script>
const video = document.getElementById("video");
const statusText = document.getElementById("status");
const playlist = ${JSON.stringify(playlistUrl)};

let hls = null;
let retryTimer = null;

function reloadStream(){

 if(retryTimer){
  clearTimeout(retryTimer);
  retryTimer=null;
 }

 statusText.textContent="Connecting...";

 if(hls){
  hls.destroy();
  hls=null;
 }

 if(video.canPlayType("application/vnd.apple.mpegurl")){

  video.src=playlist;

  video.play().catch(()=>{});

  statusText.textContent="Native HLS player";

  return;
 }

 if(window.Hls && Hls.isSupported()){

  hls=new Hls({
   lowLatencyMode:true,
   liveSyncDurationCount:2,
   maxLiveSyncPlaybackRate:1.5,
   enableWorker:true
  });

  hls.loadSource(playlist);
  hls.attachMedia(video);

  hls.on(Hls.Events.MANIFEST_PARSED,()=>{

   statusText.textContent="Camera connected";

   video.play().catch(()=>{});
  });

  hls.on(Hls.Events.ERROR,(event,data)=>{

   console.log("HLS error:",data);

   if(data.fatal){

    statusText.textContent=
     "Stream unavailable. Reconnecting...";

    hls.destroy();
    hls=null;

    retryTimer=setTimeout(reloadStream,4000);
   }
  });

  return;
 }

 statusText.textContent="HLS not supported";
}

reloadStream();
</script>

</body>
</html>`);
});

// Default viewer.
app.get("/viewer", (req, res) => {
  res.redirect("/viewer/TCORP_CAM_01");
});

// =====================================================
// 18. ERROR HANDLER
// =====================================================

app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err);

  if (res.headersSent) {
    return next(err);
  }

  const status =
    err.status ||
    (err.type === "entity.too.large" ? 413 : 500);

  res.status(status).json({
    success: false,
    error:
      status === 413
        ? "JPEG frame too large"
        : err.message || "Internal server error"
  });
});

// =====================================================
// 19. START HTTP SERVER
// =====================================================

const server = http.createServer(app);

server.listen(PORT, "0.0.0.0", () => {
  console.log("======================================");
  console.log(" T-CORP CAMERA SERVER ONLINE");
  console.log("======================================");
  console.log("Port:", PORT);
  console.log("Health:", `${PUBLIC_URL}/health`);
  console.log(
    "Viewer:",
    `${PUBLIC_URL}/viewer/TCORP_CAM_01`
  );
  console.log("======================================");
});

// =====================================================
// 20. GRACEFUL SHUTDOWN
// =====================================================

function shutdown(signal) {
  console.log(`[SERVER] Received ${signal}`);

  for (const camera of cameras.values()) {
    stopEncoder(camera);
  }

  server.close(() => {
    console.log("[SERVER] Shutdown complete");
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
