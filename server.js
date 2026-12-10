
import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

const app = express();

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";

const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  ""
).replace(/\/+$/, "");

const ROOT = path.join(os.tmpdir(), "tcorp-hls");

const cameras = new Map();

const MAX_FRAME_SIZE = 300 * 1024;
const MAX_ENCODER_BUFFER = 1024 * 1024;

fs.mkdirSync(ROOT, { recursive: true });

app.disable("x-powered-by");

// =====================================================
// BASIC MIDDLEWARE
// =====================================================

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization"
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

// =====================================================
// CAMERA ID VALIDATION
// =====================================================

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

// =====================================================
// API AUTHENTICATION
// =====================================================

function authorized(req) {
  if (!API_KEY) return false;

  const value = req.get("authorization") || "";

  return value === `Bearer ${API_KEY}`;
}

function requireAuth(req, res, next) {
  if (!authorized(req)) {
    return res.status(401).json({
      ok: false,
      error: "Unauthorized"
    });
  }

  next();
}

// =====================================================
// CAMERA FILE HELPERS
// =====================================================

function cameraDirectory(id) {
  return path.join(ROOT, id);
}

function getCameraFiles(id) {
  const dir = cameraDirectory(id);

  const playlist = path.join(dir, "index.m3u8");

  let files = [];

  if (fs.existsSync(dir)) {
    try {
      files = fs.readdirSync(dir);
    } catch (err) {
      console.error("Directory read error:", err.message);
    }
  }

  const segments = files.filter(
    name => /^segment_\d+\.ts$/.test(name)
  );

  return {
    dir,
    playlist,
    playlistExists: fs.existsSync(playlist),
    segmentCount: segments.length
  };
}

// =====================================================
// STOP CAMERA
// =====================================================

function stopCamera(id) {
  const item = cameras.get(id);

  if (!item) return;

  console.log(`[CAMERA] Stopping ${id}`);

  try {
    if (item.proc && !item.proc.killed) {
      item.proc.kill("SIGTERM");
    }
  } catch (err) {
    console.error("Stop camera error:", err.message);
  }

  cameras.delete(id);
}

// =====================================================
// ONLY ONE CAMERA CAN STREAM AT A TIME
// =====================================================

function stopOtherCameras(activeId) {
  for (const id of cameras.keys()) {
    if (id !== activeId) {
      stopCamera(id);
    }
  }
}

// =====================================================
// START FFMPEG HLS ENCODER
// =====================================================

function startCamera(id) {
  stopOtherCameras(id);
  stopCamera(id);

  const dir = cameraDirectory(id);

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

    // ESP32 sends consecutive JPEG images
    "-f", "mjpeg",
    "-framerate", "10",
    "-i", "pipe:0",

    // Video encoding
    "-an",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",

    // Limit output width to 640 pixels
    "-vf", "scale='min(640,iw)':-2",

    // Keyframe interval: approximately 2 seconds
    "-g", "20",
    "-keyint_min", "20",
    "-sc_threshold", "0",

    // HLS output
    "-f", "hls",
    "-hls_time", "2",
    "-hls_list_size", "4",

    "-hls_flags",
    "delete_segments+append_list+independent_segments+omit_endlist",

    "-hls_segment_filename",
    segmentPattern,

    playlist
  ];

  console.log(`[FFMPEG] Starting encoder: ${id}`);

  const proc = spawn(
    ffmpegInstaller.path,
    args,
    {
      stdio: ["pipe", "ignore", "pipe"]
    }
  );

  const camera = {
    id,
    proc,
    dir,
    startedAt: Date.now(),
    lastFrameAt: 0,
    frameCount: 0,
    totalBytes: 0,
    lastFrameSize: 0,
    encoderError: null
  };

  cameras.set(id, camera);

  proc.stderr.on("data", chunk => {
    const message = chunk.toString().trim();

    if (message) {
      console.log(`[FFMPEG ${id}] ${message}`);
    }
  });

  proc.stdin.on("error", err => {
    console.error(
      `[FFMPEG ${id}] stdin error:`,
      err.message
    );
  });

  proc.on("error", err => {
    camera.encoderError = err.message;

    console.error(
      `[FFMPEG ${id}] process error:`,
      err.message
    );
  });

  proc.on("exit", (code, signal) => {
    console.log(
      `[FFMPEG ${id}] exited code=${code}, signal=${signal}`
    );

    const current = cameras.get(id);

    if (current && current.proc === proc) {
      cameras.delete(id);
    }
  });

  return camera;
}

// =====================================================
// ROOT
// =====================================================

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    status: "ok",
    version: "2.0.0",
    endpoints: [
      "/health",
      "/api/camera/:id/start",
      "/api/camera/:id/frame",
      "/api/camera/:id/stop",
      "/api/camera/:id/status",
      "/viewer/:id",
      "/hls/:id/index.m3u8"
    ]
  });
});

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    cameraCount: cameras.size,
    cameras: [...cameras.keys()]
  });
});

// =====================================================
// START CAMERA API
// =====================================================

app.post(
  "/api/camera/:id/start",
  requireAuth,
  express.json(),
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    const camera = startCamera(id);

    res.json({
      ok: true,
      cameraId: id,
      encoderRunning: Boolean(
        camera.proc && !camera.proc.killed
      ),
      message: "HLS encoder started"
    });
  }
);

// =====================================================
// RECEIVE JPEG FRAME FROM ESP32
// =====================================================

app.post(
  "/api/camera/:id/frame",
  requireAuth,
  express.raw({
    type: [
      "image/jpeg",
      "application/octet-stream"
    ],
    limit: MAX_FRAME_SIZE
  }),
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    const frame = req.body;

    // Validate JPEG
    if (
      !Buffer.isBuffer(frame) ||
      frame.length < 4 ||
      frame[0] !== 0xff ||
      frame[1] !== 0xd8 ||
      frame[frame.length - 2] !== 0xff ||
      frame[frame.length - 1] !== 0xd9
    ) {
      return res.status(400).json({
        ok: false,
        error: "Invalid JPEG frame"
      });
    }

    let camera = cameras.get(id);

    // Automatically start encoder on first frame
    if (
      !camera ||
      !camera.proc ||
      camera.proc.killed ||
      !camera.proc.stdin.writable
    ) {
      camera = startCamera(id);
    }

    // Prevent unlimited input buffering
    if (
      camera.proc.stdin.writableLength >
      MAX_ENCODER_BUFFER
    ) {
      return res.status(503).json({
        ok: false,
        error: "Encoder busy; retry frame"
      });
    }

    camera.lastFrameAt = Date.now();
    camera.frameCount++;
    camera.totalBytes += frame.length;
    camera.lastFrameSize = frame.length;

    camera.proc.stdin.write(frame, err => {
      if (err) {
        console.error(
          `[FRAME ${id}] Write error:`,
          err.message
        );
      }
    });

    res.sendStatus(202);
  }
);

// =====================================================
// STOP CAMERA API
// =====================================================

app.post(
  "/api/camera/:id/stop",
  requireAuth,
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        ok: false,
        error: "Invalid camera ID"
      });
    }

    stopCamera(id);

    res.json({
      ok: true,
      cameraId: id,
      message: "Camera stopped"
    });
  }
);

// =====================================================
// CAMERA STATUS API
// =====================================================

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
    const files = getCameraFiles(id);

    const encoderRunning = Boolean(
      camera &&
      camera.proc &&
      !camera.proc.killed &&
      camera.proc.exitCode === null
    );

    const streamUrl = PUBLIC_BASE_URL
      ? `${PUBLIC_BASE_URL}/hls/${id}/index.m3u8`
      : null;

    res.setHeader("Cache-Control", "no-store");

    res.json({
      cameraId: id,
      encoderRunning,
      frameCount: camera?.frameCount || 0,
      lastFrameAt: camera?.lastFrameAt || null,
      lastFrameSize: camera?.lastFrameSize || 0,
      totalBytes: camera?.totalBytes || 0,
      playlistExists: files.playlistExists,
      segmentCount: files.segmentCount,
      encoderError: camera?.encoderError || null,
      streamUrl
    });
  }
);

// =====================================================
// HLS STATIC FILE SERVER
// =====================================================

app.use(
  "/hls",
  express.static(ROOT, {
    index: false,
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
      }

      if (filePath.endsWith(".ts")) {
        res.setHeader(
          "Content-Type",
          "video/mp2t"
        );

        res.setHeader(
          "Cache-Control",
          "no-cache"
        );
      }

      res.setHeader(
        "Access-Control-Allow-Origin",
        "*"
      );
    }
  })
);

// =====================================================
// CAMERA VIEWER PAGE
// =====================================================

app.get("/viewer/:id", (req, res) => {
  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).send("Invalid camera ID");
  }

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">

<title>T-Corp Camera Viewer - ${id}</title>

<style>
* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: #101114;
  color: #fff;
  font-family: Arial, sans-serif;
}

header {
  height: 56px;
  padding: 0 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: #202127;
}

.title {
  font-size: 16px;
  font-weight: bold;
}

.status {
  font-size: 13px;
  color: #ffca28;
}

.player {
  width: 100%;
  height: calc(100vh - 56px);
  display: flex;
  justify-content: center;
  align-items: center;
  background: #000;
}

video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

@media (max-width: 600px) {
  header {
    height: 48px;
  }

  .player {
    height: calc(100vh - 48px);
  }
}
</style>
</head>

<body>

<header>
  <div class="title">T-Corp Camera: ${id}</div>
  <div class="status" id="status">Đang kết nối...</div>
</header>

<div class="player">
  <video
    id="video"
    controls
    autoplay
    muted
    playsinline>
  </video>
</div>

<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>

<script>
const video = document.getElementById("video");
const statusText = document.getElementById("status");

const streamUrl = "/hls/${id}/index.m3u8";

let hls = null;

function setStatus(text, color) {
  statusText.textContent = text;
  statusText.style.color = color || "#ffca28";
}

function startPlayback() {
  if (Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: true,
      liveSyncDurationCount: 2,
      maxLiveSyncPlaybackRate: 1.5,
      manifestLoadingMaxRetry: 6,
      levelLoadingMaxRetry: 6,
      fragLoadingMaxRetry: 6
    });

    hls.loadSource(streamUrl);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, function() {
      setStatus("Đã kết nối - đang phát", "#35d07f");

      video.play().catch(function() {
        setStatus("Đã sẵn sàng - nhấn Play", "#35d07f");
      });
    });

    hls.on(Hls.Events.ERROR, function(event, data) {
      console.error("HLS error:", data);

      if (data.fatal) {
        setStatus("Lỗi phát video - đang thử lại", "#ff5252");

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          hls.startLoad();
        } else if (
          data.type === Hls.ErrorTypes.MEDIA_ERROR
        ) {
          hls.recoverMediaError();
        } else {
          hls.destroy();
          setTimeout(startPlayback, 3000);
        }
      }
    });

  } else if (
    video.canPlayType("application/vnd.apple.mpegurl")
  ) {
    video.src = streamUrl;

    video.addEventListener("loadedmetadata", function() {
      setStatus("Đã kết nối", "#35d07f");
      video.play().catch(function() {});
    });

    video.addEventListener("error", function() {
      setStatus("Không thể phát video", "#ff5252");
    });

  } else {
    setStatus("Trình duyệt không hỗ trợ HLS", "#ff5252");
  }
}

startPlayback();
</script>

</body>
</html>`;

  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
});

// =====================================================
// 404
// =====================================================

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: "Not found",
    path: req.path
  });
});

// =====================================================
// SERVER START
// =====================================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("==================================");
  console.log("T-Corp Camera Gateway v2.0.0");
  console.log(`Port: ${PORT}`);
  console.log(`Public URL: ${PUBLIC_BASE_URL || "Not configured"}`);
  console.log(`FFmpeg: ${ffmpegInstaller.path}`);
  console.log("==================================");
});
