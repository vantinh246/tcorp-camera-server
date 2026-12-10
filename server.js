
/*
 * T-CORP CAMERA SERVER
 * Version: 4.3.0
 * Node.js ES Module
 * Compatible with package.json: "type": "module"
 *
 * ESP32-S3-CAM -> HTTP JPEG -> Express -> FFmpeg -> HLS
 */

import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

// =====================================================
// CONFIGURATION
// =====================================================

const PORT = Number(process.env.PORT || 10000);

const CAMERA_API_TOKEN =
  process.env.CAMERA_API_TOKEN ||
  process.env.CAMERA_API_KEY ||
  "";

const PUBLIC_URL =
  process.env.PUBLIC_URL ||
  process.env.PUBLIC_BASE_URL ||
  "";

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

fs.mkdirSync(HLS_ROOT, { recursive: true });

console.log("---------------------------------------");
console.log(" T-CORP CAMERA SERVER v4.3.0");
console.log("---------------------------------------");
console.log("Port:", PORT);
console.log("FFmpeg:", FFMPEG_PATH);
console.log("HLS directory:", HLS_ROOT);
console.log("Camera FPS:", CAMERA_FPS);
console.log("HLS duration:", HLS_TIME);
console.log("Authentication:", CAMERA_API_TOKEN ? "Enabled" : "Disabled");
console.log("---------------------------------------");

// =====================================================
// EXPRESS
// =====================================================

const app = express();

app.disable("x-powered-by");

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

// JSON parser only for JSON requests.
// JPEG upload routes use express.raw separately.
app.use(express.json({ limit: "1mb" }));

// =====================================================
// CAMERA STORAGE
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
      waitingDrain: false,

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
// AUTHENTICATION
// =====================================================

function authenticateCamera(req, res, next) {
  // If no token is configured, authentication is disabled.
  if (!CAMERA_API_TOKEN) {
    return next();
  }

  const bearer = req.headers.authorization || "";
  const bearerToken = bearer.startsWith("Bearer ")
    ? bearer.slice(7).trim()
    : "";

  const headerToken = String(
    req.headers["x-camera-token"] || ""
  ).trim();

  const suppliedToken = bearerToken || headerToken;

  if (suppliedToken !== CAMERA_API_TOKEN) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized camera"
    });
  }

  next();
}

// =====================================================
// FFMPEG
// =====================================================

function stopEncoder(camera) {
  if (!camera.encoder) {
    camera.encoderRunning = false;
    return;
  }

  console.log(`[${camera.id}] Stopping FFmpeg`);

  try {
    camera.encoder.stdin?.end();
  } catch (_) {}

  try {
    camera.encoder.kill("SIGTERM");
  } catch (_) {}

  camera.encoder = null;
  camera.encoderRunning = false;
  camera.writing = false;
  camera.waitingDrain = false;
  camera.queue = [];
}

function startEncoder(camera) {
  if (camera.encoderRunning && camera.encoder) {
    return true;
  }

  const id = camera.id;

  fs.mkdirSync(camera.outputDir, { recursive: true });

  // Remove old playlist and segments.
  try {
    for (const file of fs.readdirSync(camera.outputDir)) {
      fs.unlinkSync(path.join(camera.outputDir, file));
    }
  } catch (error) {
    console.error(`[${id}] HLS cleanup error:`, error.message);
  }

  const args = [
    "-hide_banner",
    "-loglevel", "warning",

    // Input: continuous JPEG frames from ESP32.
    "-f", "mjpeg",
    "-framerate", String(CAMERA_FPS),
    "-i", "pipe:0",

    // Video encoding.
    "-an",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-threads", "1",
    "-crf", "25",

    // Stable frame rate and keyframes.
    "-r", String(CAMERA_FPS),
    "-g", String(CAMERA_FPS * HLS_TIME),
    "-keyint_min", String(CAMERA_FPS * HLS_TIME),
    "-sc_threshold", "0",

    // HLS output.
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

  let child;

  try {
    child = spawn(FFMPEG_PATH, args, {
      stdio: ["pipe", "ignore", "pipe"]
    });
  } catch (error) {
    camera.lastError = error.message;
    console.error(`[${id}] FFmpeg spawn failed:`, error.message);
    return false;
  }

  camera.encoder = child;
  camera.encoderRunning = true;
  camera.startedAt = new Date().toISOString();
  camera.lastError = null;

  child.stderr.on("data", (data) => {
    const message = data.toString().trim();

    if (message) {
      console.log(`[FFmpeg ${id}] ${message}`);
    }
  });

  child.on("error", (error) => {
    camera.lastError = error.message;

    console.error(
      `[${id}] FFmpeg process error:`,
      error.message
    );

    camera.encoderRunning = false;
    camera.encoder = null;
    camera.writing = false;
    camera.waitingDrain = false;
  });

  child.on("close", (code) => {
    console.log(`[${id}] FFmpeg exited with code ${code}`);

    if (camera.encoder === child) {
      camera.encoder = null;
      camera.encoderRunning = false;
      camera.writing = false;
      camera.waitingDrain = false;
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
// JPEG FRAME QUEUE
// =====================================================

function pumpQueue(camera) {
  if (!camera.encoderRunning || !camera.encoder) {
    return;
  }

  const stdin = camera.encoder.stdin;

  if (!stdin || stdin.destroyed || stdin.writableEnded) {
    return;
  }

  if (camera.writing || camera.waitingDrain) {
    return;
  }

  if (camera.queue.length === 0) {
    return;
  }

  const frame = camera.queue.shift();

  camera.writing = true;

  let accepted = false;

  try {
    accepted = stdin.write(frame, (error) => {
      camera.writing = false;

      if (error) {
        camera.lastError = error.message;
        console.error(`[${camera.id}] Frame write error:`, error.message);
        return;
      }

      pumpQueue(camera);
    });
  } catch (error) {
    camera.writing = false;
    camera.lastError = error.message;
    console.error(`[${camera.id}] Write exception:`, error.message);
    return;
  }

  if (!accepted) {
    camera.waitingDrain = true;

    stdin.once("drain", () => {
      camera.waitingDrain = false;
      pumpQueue(camera);
    });
  }
}

function enqueueFrame(camera, jpeg) {
  if (!camera.encoderRunning || !camera.encoder) {
    if (!startEncoder(camera)) {
      return false;
    }
  }

  // Keep only the newest frames when encoder is busy.
  if (camera.queue.length >= MAX_QUEUE_LENGTH) {
    camera.queue.shift();
  }

  camera.queue.push(jpeg);

  pumpQueue(camera);

  return true;
}

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    service: "T-Corp Camera Server",
    version: "4.3.0",
    status: "running",
    endpoints: {
      health: "/health",
      cameras: "/api/cameras",
      cameraStatus: "/api/camera/:cameraId/status",
      uploadFrame: "/api/camera/:cameraId/frame",
      viewer: "/viewer/:cameraId",
      hls: "/hls/:cameraId/index.m3u8"
    }
  });
});

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "healthy",
    service: "T-Corp Camera Server",
    version: "4.3.0",
    time: new Date().toISOString()
  });
});

// =====================================================
// RECEIVE CAMERA FRAME
// =====================================================

const jpegParser = express.raw({
  type: ["image/jpeg", "application/octet-stream", "*/*"],
  limit: MAX_JPEG_BYTES
});

async function receiveFrame(req, res) {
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

  // Basic JPEG signature validation.
  if (
    jpeg[0] !== 0xff ||
    jpeg[1] !== 0xd8 ||
    jpeg[jpeg.length - 2] !== 0xff ||
    jpeg[jpeg.length - 1] !== 0xd9
  ) {
    return res.status(400).json({
      success: false,
      error: "Frame is not a complete JPEG image"
    });
  }

  const camera = getCamera(cameraId);

  camera.lastFrameAt = new Date().toISOString();
  camera.lastFrameSize = jpeg.length;
  camera.totalFrames++;

  const accepted = enqueueFrame(camera, jpeg);

  if (!accepted) {
    return res.status(503).json({
      success: false,
      error: "FFmpeg is not available"
    });
  }

  return res.json({
    success: true,
    cameraId,
    frame: camera.totalFrames,
    size: jpeg.length,
    encoderRunning: camera.encoderRunning
  });
}

app.post(
  "/api/camera/:cameraId/frame",
  authenticateCamera,
  jpegParser,
  receiveFrame
);

// Backward-compatible upload endpoint.
app.post(
  "/api/camera/:cameraId/upload",
  authenticateCamera,
  jpegParser,
  receiveFrame
);

// =====================================================
// CAMERA STATUS
// =====================================================

function cameraStatus(camera) {
  const lastFrameMs = camera.lastFrameAt
    ? Date.now() - new Date(camera.lastFrameAt).getTime()
    : null;

  return {
    cameraId: camera.id,

    online: lastFrameMs !== null && lastFrameMs < 15000,

    encoderRunning: camera.encoderRunning,

    lastFrameAt: camera.lastFrameAt,
    lastFrameAgoMs: lastFrameMs,

    lastFrameSize: camera.lastFrameSize,
    totalFrames: camera.totalFrames,

    queuedFrames: camera.queue.length,

    startedAt: camera.startedAt,
    lastError: camera.lastError,

    viewerUrl: `${PUBLIC_URL}/viewer/${camera.id}`,
    playlistUrl: `${PUBLIC_URL}/hls/${camera.id}/index.m3u8`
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
    ...cameraStatus(camera)
  });
});

// =====================================================
// LIST CAMERAS
// =====================================================

app.get("/api/cameras", (req, res) => {
  const result = [];

  for (const camera of cameras.values()) {
    result.push(cameraStatus(camera));
  }

  res.json({
    success: true,
    count: result.length,
    cameras: result
  });
});

// =====================================================
// START / STOP ENCODER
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
// HLS FILE SERVER
// =====================================================

app.get("/hls/:cameraId/:file", (req, res) => {
  const cameraId = safeCameraId(req.params.cameraId);

  const file = String(req.params.file || "");

  if (!cameraId || !/^[a-zA-Z0-9_.-]+$/.test(file)) {
    return res.sendStatus(400);
  }

  if (!file.endsWith(".m3u8") && !file.endsWith(".ts")) {
    return res.sendStatus(403);
  }

  const filePath = path.join(HLS_ROOT, cameraId, file);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send("HLS file not ready");
  }

  if (file.endsWith(".m3u8")) {
    res.setHeader(
      "Content-Type",
      "application/vnd.apple.mpegurl"
    );

    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  } else {
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "public, max-age=5");
  }

  res.setHeader("Access-Control-Allow-Origin", "*");

  res.sendFile(filePath);
});

// =====================================================
// CAMERA VIEWER
// =====================================================

app.get("/viewer/:cameraId", (req, res) => {
  const cameraId = safeCameraId(req.params.cameraId);

  if (!cameraId) {
    return res.status(400).send("Invalid camera ID");
  }

  const playlistUrl =
    `/hls/${encodeURIComponent(cameraId)}/index.m3u8`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>T-Corp Camera ${cameraId}</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  padding: 20px;
  background: #101820;
  color: white;
  font-family: Arial, sans-serif;
  text-align: center;
}

.container {
  max-width: 1000px;
  margin: auto;
}

h2 {
  margin: 10px 0 18px;
}

video {
  width: 100%;
  background: black;
  border-radius: 10px;
  border: 1px solid #34495e;
}

.status {
  margin-top: 15px;
  color: #9ee7ad;
  font-size: 14px;
}

button {
  margin-top: 15px;
  padding: 10px 20px;
  border: 0;
  border-radius: 6px;
  background: #1685e5;
  color: white;
  cursor: pointer;
}
</style>
</head>

<body>
<div class="container">

<h2>T-Corp Camera</h2>

<p>Camera ID: ${cameraId}</p>

<video id="video" controls autoplay muted playsinline></video>

<div class="status" id="status">
Connecting to camera...
</div>

<button onclick="reloadStream()">Reconnect</button>

</div>

<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>

<script>
const video = document.getElementById("video");
const statusText = document.getElementById("status");

const playlist = ${JSON.stringify(playlistUrl)};

let hls = null;

function reloadStream() {
  statusText.textContent = "Connecting...";

  if (hls) {
    hls.destroy();
    hls = null;
  }

  if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = playlist;
    video.play().catch(() => {});
    statusText.textContent = "Native HLS player";
    return;
  }

  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 2,
      maxLiveSyncPlaybackRate: 1.5
    });

    hls.loadSource(playlist);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      statusText.textContent = "Camera connected";
      video.play().catch(() => {});
    });

    hls.on(Hls.Events.ERROR, (event, data) => {
      console.log("HLS error:", data);

      if (data.fatal) {
        statusText.textContent = "Stream unavailable. Reconnecting...";
        setTimeout(reloadStream, 3000);
      }
    });

    return;
  }

  statusText.textContent = "This browser does not support HLS.";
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
// ERROR HANDLER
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
        ? "JPEG frame is too large"
        : err.message || "Internal server error"
  });
});

// =====================================================
// START SERVER
// =====================================================

const server = http.createServer(app);

server.listen(PORT, "0.0.0.0", () => {
  console.log("---------------------------------------");
  console.log("T-CORP CAMERA SERVER ONLINE");
  console.log(`Port: ${PORT}`);
  console.log(`Health: /health`);
  console.log(`Viewer: /viewer/TCORP_CAM_01`);
  console.log("---------------------------------------");
});

// =====================================================
// GRACEFUL SHUTDOWN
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
