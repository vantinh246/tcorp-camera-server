
import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

// ======================================================
// T-CORP CAMERA GATEWAY
// ESP32-S3-CAM -> JPEG -> FFmpeg -> HLS -> Camera Viewer
// ======================================================

const app = express();

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  "https://tcorp-camera-server.onrender.com"
).replace(/\/$/, "");

const ROOT = path.join(os.tmpdir(), "tcorp-hls");

const INPUT_FPS = Number(process.env.CAMERA_FPS || 5);
const HLS_TIME = Number(process.env.HLS_TIME || 2);
const HLS_LIST_SIZE = Number(process.env.HLS_LIST_SIZE || 6);

const MAX_JPEG_SIZE = 300 * 1024;

const cameras = new Map();

fs.mkdirSync(ROOT, { recursive: true });

app.disable("x-powered-by");

// ======================================================
// COMMON FUNCTIONS
// ======================================================

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

function authorized(req) {
  if (!API_KEY) return false;

  const value = req.get("authorization") || "";

  return value === `Bearer ${API_KEY}`;
}

function isProcessRunning(item) {
  return Boolean(
    item &&
    item.proc &&
    item.proc.exitCode === null &&
    item.proc.signalCode === null
  );
}

function getCameraDir(id) {
  return path.join(ROOT, id);
}

function getPlaylistPath(id) {
  return path.join(getCameraDir(id), "index.m3u8");
}

function getStreamUrl(id) {
  return `${PUBLIC_BASE_URL}/hls/${id}/index.m3u8`;
}

// ======================================================
// HLS STATIC FILE SERVER
// ======================================================

app.use(
  "/hls",
  express.static(ROOT, {
    fallthrough: true,

    setHeaders(res, filePath) {
      if (filePath.endsWith(".m3u8")) {
        res.setHeader(
          "Content-Type",
          "application/vnd.apple.mpegurl"
        );

        res.setHeader(
          "Cache-Control",
          "no-cache, no-store, must-revalidate"
        );

        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
      }

      if (filePath.endsWith(".ts")) {
        res.setHeader("Content-Type", "video/mp2t");
        res.setHeader("Cache-Control", "no-cache");
      }

      res.setHeader("Access-Control-Allow-Origin", "*");
    }
  })
);

// ======================================================
// STOP CAMERA ENCODER
// ======================================================

function stopCamera(id) {
  const item = cameras.get(id);

  if (!item) return;

  console.log(`[CAMERA ${id}] Stopping encoder...`);

  try {
    if (item.proc && isProcessRunning(item)) {
      item.proc.stdin.destroy();
      item.proc.kill("SIGTERM");
    }
  } catch (err) {
    console.error(`[CAMERA ${id}] Stop error:`, err.message);
  }

  item.stoppedAt = Date.now();

  cameras.delete(id);
}

// ======================================================
// START FFMPEG HLS ENCODER
// ======================================================

function startCamera(id) {
  if (!safeId(id)) {
    throw new Error("Invalid camera ID");
  }

  stopCamera(id);

  const dir = getCameraDir(id);

  fs.rmSync(dir, {
    recursive: true,
    force: true
  });

  fs.mkdirSync(dir, {
    recursive: true
  });

  const playlist = path.join(dir, "index.m3u8");

  const segmentPattern = path.join(
    dir,
    "segment_%05d.ts"
  );

  const args = [
    "-hide_banner",
    "-loglevel", "warning",

    // Generate timestamps for incoming JPEG frames
    "-fflags", "+genpts",

    // Input: continuous MJPEG stream from ESP32
    "-f", "mjpeg",
    "-framerate", String(INPUT_FPS),
    "-i", "pipe:0",

    // Video encoding
    "-an",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",

    // H.264 settings
    "-profile:v", "baseline",
    "-level", "3.0",
    "-g", String(INPUT_FPS * HLS_TIME),
    "-keyint_min", String(INPUT_FPS * HLS_TIME),
    "-sc_threshold", "0",

    // Keep original camera dimensions, limit width to 640
    "-vf", "scale='min(640,iw)':-2",

    // HLS output
    "-f", "hls",
    "-hls_time", String(HLS_TIME),
    "-hls_list_size", String(HLS_LIST_SIZE),

    "-hls_flags",
    "delete_segments+append_list+independent_segments",

    "-hls_segment_filename",
    segmentPattern,

    playlist
  ];

  console.log(`[CAMERA ${id}] Starting FFmpeg...`);

  console.log(
    `[CAMERA ${id}] Input FPS: ${INPUT_FPS}, HLS time: ${HLS_TIME}s`
  );

  const proc = spawn(
    ffmpegInstaller.path,
    args,
    {
      stdio: ["pipe", "ignore", "pipe"]
    }
  );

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

    encoderError: null
  };

  cameras.set(id, item);

  proc.stderr.on("data", chunk => {
    const message = chunk.toString().trim();

    if (message) {
      console.log(`[FFMPEG ${id}] ${message}`);

      if (
        message.toLowerCase().includes("error") ||
        message.toLowerCase().includes("failed")
      ) {
        item.encoderError = message;
      }
    }
  });

  proc.stdin.on("error", err => {
    console.error(
      `[CAMERA ${id}] FFmpeg stdin error:`,
      err.message
    );

    item.encoderError = err.message;
  });

  proc.on("error", err => {
    console.error(
      `[CAMERA ${id}] FFmpeg process error:`,
      err.message
    );

    item.encoderError = err.message;
  });

  proc.on("exit", (code, signal) => {
    console.log(
      `[CAMERA ${id}] FFmpeg exited: code=${code}, signal=${signal}`
    );

    if (code !== 0 && code !== null) {
      item.encoderError =
        item.encoderError || `FFmpeg exit code ${code}`;
    }

    const current = cameras.get(id);

    if (current && current.proc === proc) {
      cameras.delete(id);
    }
  });

  console.log(`[CAMERA ${id}] Encoder started`);

  return item;
}

// ======================================================
// ROOT
// ======================================================

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    version: "3.0.0",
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

// ======================================================
// HEALTH CHECK
// ======================================================

app.get("/health", (_req, res) => {
  const cameraList = [];

  for (const [id, item] of cameras.entries()) {
    cameraList.push({
      cameraId: id,
      encoderRunning: isProcessRunning(item),
      frameCount: item.frameCount,
      lastFrameAt: item.lastFrameAt
    });
  }

  res.json({
    ok: true,
    service: "tcorp-camera-server",
    uptime: process.uptime(),
    cameras: cameraList
  });
});

// ======================================================
// START CAMERA API
// ======================================================

app.post(
  "/api/camera/:id/start",
  express.json(),
  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized"
      });
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    try {
      startCamera(id);

      return res.json({
        ok: true,
        cameraId: id,
        message: "HLS encoder started",
        streamUrl: getStreamUrl(id)
      });
    } catch (err) {
      console.error("Start camera error:", err);

      return res.status(500).json({
        ok: false,
        error: err.message
      });
    }
  }
);

// ======================================================
// RECEIVE JPEG FRAME FROM ESP32
// ======================================================

app.post(
  "/api/camera/:id/frame",

  express.raw({
    type: [
      "image/jpeg",
      "application/octet-stream"
    ],
    limit: MAX_JPEG_SIZE
  }),

  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized"
      });
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    const jpeg = req.body;

    // Validate JPEG header and minimum size
    if (
      !Buffer.isBuffer(jpeg) ||
      jpeg.length < 100 ||
      jpeg.length > MAX_JPEG_SIZE ||
      jpeg[0] !== 0xff ||
      jpeg[1] !== 0xd8
    ) {
      return res.status(400).json({
        ok: false,
        error: "Invalid JPEG frame"
      });
    }

    // Start FFmpeg automatically when first frame arrives
    let camera = cameras.get(id);

    if (!isProcessRunning(camera)) {
      try {
        camera = startCamera(id);
      } catch (err) {
        console.error("FFmpeg start error:", err);

        return res.status(500).json({
          ok: false,
          error: "Cannot start FFmpeg"
        });
      }
    }

    if (
      !camera ||
      !camera.proc.stdin ||
      camera.proc.stdin.destroyed ||
      !camera.proc.stdin.writable
    ) {
      return res.status(503).json({
        ok: false,
        error: "FFmpeg input unavailable"
      });
    }

    // Send JPEG bytes to FFmpeg
    try {
      camera.proc.stdin.write(jpeg, err => {
        if (err) {
          console.error(
            `[CAMERA ${id}] Frame write error:`,
            err.message
          );
        }
      });

      camera.frameCount++;
      camera.lastFrameAt = Date.now();
      camera.lastFrameSize = jpeg.length;
      camera.totalBytes += jpeg.length;

      if (camera.frameCount === 1) {
        console.log(
          `[CAMERA ${id}] First JPEG received: ${jpeg.length} bytes`
        );
      }

      if (camera.frameCount % 20 === 0) {
        console.log(
          `[CAMERA ${id}] Frames=${camera.frameCount}, LastJPEG=${jpeg.length} bytes`
        );
      }

      return res.sendStatus(202);

    } catch (err) {
      console.error(
        `[CAMERA ${id}] JPEG processing error:`,
        err.message
      );

      return res.status(500).json({
        ok: false,
        error: err.message
      });
    }
  }
);

// ======================================================
// STOP CAMERA API
// ======================================================

app.post(
  "/api/camera/:id/stop",
  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({
        ok: false,
        error: "Unauthorized"
      });
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    stopCamera(id);

    return res.json({
      ok: true,
      cameraId: id,
      message: "Camera encoder stopped"
    });
  }
);

// ======================================================
// CAMERA STATUS API
// ======================================================

app.get(
  "/api/camera/:id/status",
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    const camera = cameras.get(id);

    const playlist = getPlaylistPath(id);

    const playlistExists = fs.existsSync(playlist);

    let playlistSize = 0;
    let segmentCount = 0;

    if (playlistExists) {
      try {
        playlistSize = fs.statSync(playlist).size;

        const content = fs.readFileSync(
          playlist,
          "utf8"
        );

        segmentCount = (
          content.match(/\.ts/g) || []
        ).length;

      } catch (err) {
        console.error("Playlist read error:", err.message);
      }
    }

    let lastFrameAge = null;

    if (camera?.lastFrameAt) {
      lastFrameAge = Date.now() - camera.lastFrameAt;
    }

    return res.json({
      cameraId: id,

      encoderRunning: isProcessRunning(camera),

      frameCount: camera?.frameCount || 0,

      lastFrameAt: camera?.lastFrameAt || null,

      lastFrameAge,

      lastFrameSize: camera?.lastFrameSize || 0,

      totalBytes: camera?.totalBytes || 0,

      playlistExists,

      playlistSize,

      segmentCount,

      encoderError: camera?.encoderError || null,

      output: "HLS",

      fps: INPUT_FPS,

      streamUrl: getStreamUrl(id)
    });
  }
);

// ======================================================
// CAMERA VIEWER PAGE
// ======================================================

app.get(
  "/viewer/:id",
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).send("Invalid camera ID");
    }

    res.setHeader(
      "Content-Type",
      "text/html; charset=utf-8"
    );

    res.setHeader(
      "Cache-Control",
      "no-cache, no-store, must-revalidate"
    );

    res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">

<meta name="viewport"
content="width=device-width, initial-scale=1">

<title>T-Corp Camera Viewer</title>

<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  padding: 0;
  background: #17191f;
  color: white;
  font-family: Arial, sans-serif;
}

header {
  padding: 16px 20px;
  background: #22252d;
  font-size: 18px;
  font-weight: bold;
}

main {
  width: 100%;
  max-width: 1100px;
  margin: 25px auto;
  padding: 12px;
}

.video-container {
  background: #000;
  border-radius: 8px;
  overflow: hidden;
}

video {
  display: block;
  width: 100%;
  height: auto;
  min-height: 240px;
  background: #000;
}

#status {
  margin-top: 15px;
  padding: 12px;
  background: #252a33;
  border-radius: 6px;
  color: #ffc107;
}

.controls {
  display: flex;
  gap: 10px;
  margin-top: 15px;
  flex-wrap: wrap;
}

button {
  padding: 11px 20px;
  border: none;
  border-radius: 5px;
  background: #087dff;
  color: white;
  cursor: pointer;
  font-size: 14px;
}

button:hover {
  background: #0066d6;
}

.info {
  margin-top: 15px;
  color: #aaa;
  font-size: 13px;
}
</style>
</head>

<body>

<header>
  T-Corp Camera: ${id}
</header>

<main>

  <div class="video-container">
    <video
      id="video"
      controls
      autoplay
      muted
      playsinline>
    </video>
  </div>

  <div id="status">
    Đang kết nối camera...
  </div>

  <div class="controls">

    <button onclick="startVideo()">
      Kết nối / Phát lại
    </button>

    <button onclick="reloadVideo()">
      Tải lại luồng
    </button>

  </div>

  <div class="info">
    Camera ID: ${id}<br>
    Stream: HLS
  </div>

</main>

<script>

const video = document.getElementById("video");

const statusBox = document.getElementById("status");

const streamUrl = "/hls/${id}/index.m3u8";

let hls = null;

function setStatus(message, color) {
  statusBox.textContent = message;

  if (color) {
    statusBox.style.color = color;
  }
}

function startVideo() {

  if (hls) {
    hls.destroy();
    hls = null;
  }

  setStatus("Đang tải luồng HLS...", "#ffc107");

  if (window.Hls && Hls.isSupported()) {

    hls = new Hls({
      enableWorker: true,

      lowLatencyMode: false,

      liveSyncDurationCount: 3,

      maxLiveSyncPlaybackRate: 1.5,

      manifestLoadingMaxRetry: 5,

      levelLoadingMaxRetry: 5,

      fragLoadingMaxRetry: 5
    });

    hls.loadSource(streamUrl);

    hls.attachMedia(video);

    hls.on(
      Hls.Events.MANIFEST_PARSED,
      () => {

        setStatus(
          "Đã tải playlist. Đang phát video...",
          "#00df83"
        );

        video.play().catch(() => {
          setStatus(
            "Đã kết nối. Nhấn Play để xem video.",
            "#ffc107"
          );
        });

      }
    );

    hls.on(
      Hls.Events.ERROR,
      (_event, data) => {

        console.error("HLS error:", data);

        if (data.fatal) {

          setStatus(
            "Lỗi phát video: " + data.details,
            "#ff5252"
          );

          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          }

          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          }
        }

      }
    );

  } else if (
    video.canPlayType("application/vnd.apple.mpegurl")
  ) {

    video.src = streamUrl;

    video.play().catch(() => {
      setStatus(
        "Đã tải luồng. Nhấn Play để xem video.",
        "#ffc107"
      );
    });

  } else {

    setStatus(
      "Trình duyệt không hỗ trợ HLS.",
      "#ff5252"
    );

  }
}

function reloadVideo() {
  startVideo();
}

startVideo();

</script>

</body>
</html>`);
  }
);

// ======================================================
// UNKNOWN ROUTE
// ======================================================

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: "Not found",
    path: req.originalUrl
  });
});

// ======================================================
// ERROR HANDLER
// ======================================================

app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    ok: false,
    error: err.message || "Internal server error"
  });
});

// ======================================================
// START SERVER
// ======================================================

app.listen(PORT, "0.0.0.0", () => {

  console.log("==================================");
  console.log(" T-CORP CAMERA GATEWAY v3.0.0");
  console.log("==================================");

  console.log("Port:", PORT);

  console.log("HLS folder:", ROOT);

  console.log("FFmpeg:", ffmpegInstaller.path);

  console.log("Public URL:", PUBLIC_BASE_URL);

  console.log("Input FPS:", INPUT_FPS);

  console.log("HLS segment time:", HLS_TIME);

  console.log("API authentication:", API_KEY ? "ENABLED" : "NOT CONFIGURED");

  console.log("Server started successfully");

  console.log("==================================");
});
