
import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

const app = express();

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "")
  .trim()
  .replace(/\/+$/, "");

const ROOT = path.join(os.tmpdir(), "tcorp-hls");

// Render Free: chỉ chạy một encoder tại một thời điểm.
const MAX_ACTIVE_ENCODERS = 1;

// Tối ưu thử nghiệm cho Render Free.
const OUTPUT_WIDTH = 160;
const OUTPUT_HEIGHT = 120;
const OUTPUT_FPS = 1;
const HLS_SEGMENT_SECONDS = 2;
const HLS_LIST_SIZE = 3;

const cameras = new Map();

fs.mkdirSync(ROOT, { recursive: true });

app.disable("x-powered-by");
app.set("trust proxy", 1);

// --------------------------------------------------
// URL VÀ XÁC THỰC
// --------------------------------------------------

function baseUrl(req) {
  return PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;
}

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

function authorized(req) {
  if (!API_KEY) return false;

  const value = req.get("authorization") || "";
  return value === `Bearer ${API_KEY}`;
}

function isRunning(camera) {
  return Boolean(
    camera &&
    camera.proc &&
    camera.proc.exitCode === null &&
    !camera.proc.killed
  );
}

// --------------------------------------------------
// THƯ MỤC HLS
// --------------------------------------------------

function cameraDirectory(id) {
  return path.join(ROOT, id);
}

function playlistPath(id) {
  return path.join(cameraDirectory(id), "index.m3u8");
}

function countSegments(id) {
  const dir = cameraDirectory(id);

  try {
    return fs.readdirSync(dir)
      .filter(name => /^segment_\d+\.ts$/.test(name))
      .length;
  } catch {
    return 0;
  }
}

// --------------------------------------------------
// HTTP HLS
// --------------------------------------------------

app.use("/hls", express.static(ROOT, {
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

      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
    }

    if (filePath.endsWith(".ts")) {
      res.setHeader("Content-Type", "video/mp2t");
      res.setHeader("Cache-Control", "public, max-age=2");
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
  }
}));

// --------------------------------------------------
// DỪNG ENCODER
// --------------------------------------------------

function stopCamera(id) {
  const camera = cameras.get(id);

  if (!camera) return;

  console.log(`[CAMERA ${id}] Stopping encoder`);

  try {
    if (camera.proc && camera.proc.exitCode === null) {
      camera.proc.stdin?.end();
      camera.proc.kill("SIGTERM");
    }
  } catch (error) {
    console.error(`[CAMERA ${id}] Stop error:`, error.message);
  }

  camera.stoppedAt = Date.now();
}

// --------------------------------------------------
// KHỞI ĐỘNG FFMPEG
// --------------------------------------------------

function startCamera(id) {
  stopCamera(id);

  // Chỉ giữ một encoder hoạt động để tiết kiệm CPU.
  let activeCount = 0;

  for (const [otherId, camera] of cameras.entries()) {
    if (otherId !== id && isRunning(camera)) {
      activeCount++;
    }
  }

  if (activeCount >= MAX_ACTIVE_ENCODERS) {
    for (const [otherId, camera] of cameras.entries()) {
      if (otherId !== id && isRunning(camera)) {
        stopCamera(otherId);
      }
    }
  }

  const dir = cameraDirectory(id);

  fs.rmSync(dir, {
    recursive: true,
    force: true
  });

  fs.mkdirSync(dir, { recursive: true });

  const playlist = path.join(dir, "index.m3u8");

  const segmentPattern = path.join(
    dir,
    "segment_%05d.ts"
  );

  const args = [
    "-hide_banner",
    "-loglevel", "warning",
    "-stats",

    // MJPEG nhận từ ESP32.
    "-f", "mjpeg",
    "-framerate", String(OUTPUT_FPS),
    "-i", "pipe:0",

    "-an",

    // Giảm tải CPU và bộ nhớ.
    "-vf",
    `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:flags=fast_bilinear,format=yuv420p`,

    "-r", String(OUTPUT_FPS),
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-profile:v", "baseline",
    "-level", "1.0",
    "-threads", "1",

    "-g", String(OUTPUT_FPS * HLS_SEGMENT_SECONDS),
    "-keyint_min", String(OUTPUT_FPS * HLS_SEGMENT_SECONDS),
    "-sc_threshold", "0",

    "-b:v", "100k",
    "-maxrate", "120k",
    "-bufsize", "200k",

    // HLS.
    "-f", "hls",
    "-hls_time", String(HLS_SEGMENT_SECONDS),
    "-hls_list_size", String(HLS_LIST_SIZE),

    "-hls_flags",
    "delete_segments+append_list+independent_segments",

    "-hls_segment_filename",
    segmentPattern,

    playlist
  ];

  console.log(`[FFMPEG] Starting encoder: ${id}`);
  console.log(`[FFMPEG ${id}] Output: ${OUTPUT_WIDTH}x${OUTPUT_HEIGHT} @ ${OUTPUT_FPS} FPS`);

  const proc = spawn(ffmpegInstaller.path, args, {
    stdio: ["pipe", "ignore", "pipe"]
  });

  const camera = {
    id,
    proc,
    dir,
    startedAt: Date.now(),
    lastFrameAt: 0,
    lastFrameSize: 0,
    frameCount: 0,
    totalBytes: 0,
    recoveredFrames: 0,
    encoderError: null,
    stoppedAt: null
  };

  cameras.set(id, camera);

  proc.stderr.on("data", chunk => {
    const message = chunk.toString().trim();

    if (message) {
      console.log(`[FFMPEG ${id}] ${message}`);
    }

    if (
      /error|failed|invalid|could not/i.test(message)
    ) {
      camera.encoderError = message.slice(0, 500);
    }
  });

  proc.stdin.on("error", error => {
    camera.encoderError = error.message;
    console.error(`[FFMPEG ${id}] Input error:`, error.message);
  });

  proc.on("error", error => {
    camera.encoderError = error.message;
    console.error(`[FFMPEG ${id}] Process error:`, error.message);
  });

  proc.on("exit", (code, signal) => {
    console.log(
      `[FFMPEG ${id}] Exited code=${code}, signal=${signal}`
    );

    if (code !== 0 && code !== null) {
      camera.encoderError =
        camera.encoderError || `FFmpeg exit code ${code}`;
    }
  });

  return camera;
}

// --------------------------------------------------
// ROOT
// --------------------------------------------------

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    version: "3.0.0",
    status: "ok",
    output: `${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`,
    fps: OUTPUT_FPS,
    endpoints: [
      "/health",
      "/api/camera/:id/start",
      "/api/camera/:id/frame",
      "/api/camera/:id/stop",
      "/api/camera/:id/status",
      "/hls/:id/index.m3u8"
    ]
  });
});

// --------------------------------------------------
// HEALTH
// --------------------------------------------------

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    cameras: [...cameras.keys()]
  });
});

// --------------------------------------------------
// START CAMERA
// --------------------------------------------------

app.post(
  "/api/camera/:id/start",
  express.json(),
  (req, res) => {
    if (!authorized(req)) {
      return res.sendStatus(401);
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "invalid camera id"
      });
    }

    startCamera(id);

    res.json({
      ok: true,
      cameraId: id,
      message: "HLS encoder started"
    });
  }
);

// --------------------------------------------------
// RECEIVE JPEG FRAME FROM ESP32
// --------------------------------------------------

app.post(
  "/api/camera/:id/frame",
  express.raw({
    type: [
      "image/jpeg",
      "application/octet-stream"
    ],
    limit: "300kb"
  }),
  (req, res) => {
    if (!authorized(req)) {
      return res.sendStatus(401);
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "invalid camera id"
      });
    }

    if (
      !Buffer.isBuffer(req.body) ||
      req.body.length < 4 ||
      req.body[0] !== 0xff ||
      req.body[1] !== 0xd8
    ) {
      return res.status(400).json({
        error: "expected JPEG frame"
      });
    }

    let camera = cameras.get(id);

    if (!isRunning(camera)) {
      camera = startCamera(id);
    }

    // Nếu FFmpeg bị nghẽn, bỏ frame mới thay vì
    // để bộ nhớ RAM tăng không giới hạn.
    if (camera.proc.stdin.writableLength > 512 * 1024) {
      return res.status(429).json({
        ok: false,
        error: "encoder busy, frame skipped"
      });
    }

    // Một số JPEG từ ESP32 thiếu EOI (FF D9).
    // Bổ sung EOI nếu chưa có để FFmpeg dễ giải mã.
    let jpeg = req.body;

    const hasEOI =
      jpeg.length >= 2 &&
      jpeg[jpeg.length - 2] === 0xff &&
      jpeg[jpeg.length - 1] === 0xd9;

    if (!hasEOI) {
      jpeg = Buffer.concat([
        jpeg,
        Buffer.from([0xff, 0xd9])
      ]);

      camera.recoveredFrames++;
    }

    try {
      camera.proc.stdin.write(jpeg);

      camera.lastFrameAt = Date.now();
      camera.lastFrameSize = jpeg.length;
      camera.frameCount++;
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

      res.sendStatus(202);

    } catch (error) {
      camera.encoderError = error.message;

      console.error(
        `[CAMERA ${id}] JPEG write failed:`,
        error.message
      );

      res.status(500).json({
        error: "JPEG write failed"
      });
    }
  }
);

// --------------------------------------------------
// CAMERA STATUS
// --------------------------------------------------

app.get("/api/camera/:id/status", (req, res) => {
  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).json({
      error: "invalid camera id"
    });
  }

  const camera = cameras.get(id);

  let playlistExists = false;
  let playlistSize = 0;

  try {
    const stat = fs.statSync(playlistPath(id));
    playlistExists = stat.isFile() && stat.size > 0;
    playlistSize = stat.size;
  } catch {
    // Playlist chưa được tạo.
  }

  const base = baseUrl(req);

  res.json({
    cameraId: id,

    encoderRunning: isRunning(camera),

    frameCount: camera?.frameCount || 0,
    lastFrameAt: camera?.lastFrameAt || null,
    lastFrameSize: camera?.lastFrameSize || 0,
    totalBytes: camera?.totalBytes || 0,

    recoveredFrames: camera?.recoveredFrames || 0,

    playlistExists,
    playlistSize,
    segmentCount: countSegments(id),

    encoderError: camera?.encoderError || null,

    output: `${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`,
    fps: OUTPUT_FPS,

    streamUrl:
      `${base}/hls/${id}/index.m3u8`
  });
});

// --------------------------------------------------
// STOP CAMERA
// --------------------------------------------------

app.post(
  "/api/camera/:id/stop",
  (req, res) => {
    if (!authorized(req)) {
      return res.sendStatus(401);
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "invalid camera id"
      });
    }

    stopCamera(id);

    res.json({
      ok: true,
      cameraId: id
    });
  }
);

// --------------------------------------------------
// 404
// --------------------------------------------------

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: "Not found",
    path: req.path
  });
});

// --------------------------------------------------
// SERVER ERROR
// --------------------------------------------------

app.use((error, _req, res, _next) => {
  console.error("[SERVER ERROR]", error);

  res.status(500).json({
    ok: false,
    error: "Internal server error"
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log("====================================");
  console.log(" T-CORP CAMERA GATEWAY v3.0.0");
  console.log("====================================");
  console.log(`Port: ${PORT}`);
  console.log(`HLS folder: ${ROOT}`);
  console.log(`FFmpeg: ${ffmpegInstaller.path}`);
  console.log(`Public URL: ${PUBLIC_BASE_URL || "Auto"}`);
  console.log(`Video: ${OUTPUT_WIDTH}x${OUTPUT_HEIGHT}`);
  console.log(`FPS: ${OUTPUT_FPS}`);
  console.log("Server started successfully");
});
