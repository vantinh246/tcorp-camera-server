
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
  process.env.PUBLIC_BASE_URL || ""
).replace(/\/+$/, "");

const ROOT = path.join(os.tmpdir(), "tcorp-hls");

const cameras = new Map();

const FPS = 10;
const HLS_TIME = 2;
const MAX_FRAME_SIZE = 300 * 1024;

fs.mkdirSync(ROOT, { recursive: true });

app.disable("x-powered-by");

/* =========================================
   AUTHENTICATION
========================================= */

function authorized(req) {
  if (!API_KEY) return false;

  const value = req.get("authorization") || "";
  const expected = `Bearer ${API_KEY}`;

  return value.length === expected.length &&
    Buffer.from(value).equals(Buffer.from(expected));
}

/* =========================================
   CAMERA ID VALIDATION
========================================= */

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

/* =========================================
   JPEG VALIDATION
========================================= */

function normalizeJPEG(input, id) {
  if (!Buffer.isBuffer(input)) {
    throw new Error("Frame body is not a Buffer");
  }

  if (input.length < 4) {
    throw new Error("JPEG frame too small");
  }

  // JPEG Start Of Image: FF D8
  if (input[0] !== 0xFF || input[1] !== 0xD8) {
    throw new Error("JPEG missing SOI marker");
  }

  // JPEG End Of Image: FF D9
  const hasEOI =
    input[input.length - 2] === 0xFF &&
    input[input.length - 1] === 0xD9;

  if (hasEOI) {
    return input;
  }

  console.warn(
    `[JPEG WARNING] ${id}: missing EOI, size=${input.length}, appending FF D9`
  );

  // Attempt recovery when the EOI marker is missing.
  return Buffer.concat([
    input,
    Buffer.from([0xFF, 0xD9])
  ]);
}

/* =========================================
   HLS STATIC FILE SERVER
========================================= */

app.use("/hls", express.static(ROOT, {
  setHeaders(res, filePath) {
    res.setHeader("Access-Control-Allow-Origin", "*");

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
  }
}));

/* =========================================
   STOP CAMERA
========================================= */

function stopCamera(id) {
  const camera = cameras.get(id);

  if (!camera) return;

  console.log(`[CAMERA] Stopping ${id}`);

  if (camera.proc && camera.proc.exitCode === null) {
    camera.proc.kill("SIGTERM");
  }

  cameras.delete(id);
}

/* =========================================
   START FFMPEG
========================================= */

function startCamera(id) {
  stopCamera(id);

  const dir = path.join(ROOT, id);

  fs.rmSync(dir, {
    recursive: true,
    force: true
  });

  fs.mkdirSync(dir, {
    recursive: true
  });

  const playlist = path.join(
    dir,
    "index.m3u8"
  );

  const segmentPattern = path.join(
    dir,
    "segment_%05d.ts"
  );

  const args = [
    "-hide_banner",
    "-loglevel", "warning",

    "-fflags", "+genpts",
    "-probesize", "32",
    "-analyzeduration", "0",

    "-f", "mjpeg",
    "-framerate", String(FPS),
    "-i", "pipe:0",

    "-an",

    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",

    "-pix_fmt", "yuv420p",

    "-vf", "scale='min(640,iw)':-2",

    "-r", String(FPS),
    "-g", String(FPS * HLS_TIME),
    "-keyint_min", String(FPS * HLS_TIME),
    "-sc_threshold", "0",

    "-flush_packets", "1",

    "-f", "hls",
    "-hls_time", String(HLS_TIME),
    "-hls_list_size", "4",

    "-hls_flags",
    "delete_segments+append_list+independent_segments+temp_file",

    "-hls_segment_filename",
    segmentPattern,

    playlist
  ];

  console.log(`[FFMPEG] Starting camera ${id}`);

  const proc = spawn(
    ffmpegInstaller.path,
    args,
    {
      stdio: ["pipe", "ignore", "pipe"]
    }
  );

  proc.stderr.on("data", chunk => {
    console.error(
      `[FFMPEG ${id}] ${chunk.toString().trim()}`
    );
  });

  proc.stdin.on("error", err => {
    console.error(
      `[FFMPEG INPUT ${id}] ${err.message}`
    );
  });

  proc.on("error", err => {
    console.error(
      `[FFMPEG PROCESS ${id}] ${err.message}`
    );
  });

  const camera = {
    proc,
    dir,
    playlist,

    startedAt: Date.now(),
    lastFrameAt: 0,

    frameCount: 0,
    totalBytes: 0,
    lastFrameSize: 0,

    jpegRecovered: 0
  };

  cameras.set(id, camera);

  proc.on("exit", (code, signal) => {
    console.error(
      `[FFMPEG EXIT ${id}] code=${code}, signal=${signal}`
    );

    const current = cameras.get(id);

    if (current?.proc === proc) {
      cameras.delete(id);
    }
  });

  return camera;
}

/* =========================================
   HOME
========================================= */

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    status: "ok",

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

/* =========================================
   HEALTH
========================================= */

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    cameras: [...cameras.keys()]
  });
});

/* =========================================
   START CAMERA API
========================================= */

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
        error: "Invalid camera ID"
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

/* =========================================
   RECEIVE JPEG FRAME
========================================= */

app.post(
  "/api/camera/:id/frame",

  express.raw({
    type: [
      "image/jpeg",
      "application/octet-stream"
    ],
    limit: MAX_FRAME_SIZE
  }),

  (req, res) => {
    if (!authorized(req)) {
      return res.sendStatus(401);
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "Invalid camera ID"
      });
    }

    let jpeg;

    try {
      jpeg = normalizeJPEG(req.body, id);
    } catch (err) {
      console.error(
        `[JPEG ERROR ${id}] ${err.message}`
      );

      return res.status(400).json({
        error: err.message
      });
    }

    let camera = cameras.get(id);

    if (
      !camera ||
      camera.proc.exitCode !== null ||
      !camera.proc.stdin.writable
    ) {
      camera = startCamera(id);
    }

    if (!camera.proc.stdin.writable) {
      return res.status(503).json({
        error: "FFmpeg input unavailable"
      });
    }

    camera.frameCount++;
    camera.lastFrameAt = Date.now();
    camera.lastFrameSize = jpeg.length;
    camera.totalBytes += jpeg.length;

    if (
      req.body.length !== jpeg.length
    ) {
      camera.jpegRecovered++;
    }

    camera.proc.stdin.write(jpeg, err => {
      if (err) {
        console.error(
          `[FRAME WRITE ERROR ${id}] ${err.message}`
        );
      }
    });

    if (camera.frameCount === 1) {
      console.log(
        `[CAMERA ${id}] First JPEG received: ${jpeg.length} bytes`
      );
    }

    if (camera.frameCount % 20 === 0) {
      console.log(
        `[CAMERA ${id}] Frames=${camera.frameCount}, ` +
        `LastJPEG=${jpeg.length} bytes`
      );
    }

    res.sendStatus(202);
  }
);

/* =========================================
   STOP CAMERA API
========================================= */

app.post(
  "/api/camera/:id/stop",
  (req, res) => {
    if (!authorized(req)) {
      return res.sendStatus(401);
    }

    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "Invalid camera ID"
      });
    }

    stopCamera(id);

    res.json({
      ok: true,
      cameraId: id
    });
  }
);

/* =========================================
   CAMERA STATUS API
========================================= */

app.get(
  "/api/camera/:id/status",
  (req, res) => {
    const { id } = req.params;

    if (!safeId(id)) {
      return res.status(400).json({
        error: "Invalid camera ID"
      });
    }

    const camera = cameras.get(id);

    const dir = path.join(ROOT, id);
    const playlist = path.join(
      dir,
      "index.m3u8"
    );

    let segmentCount = 0;

    if (fs.existsSync(dir)) {
      segmentCount = fs.readdirSync(dir)
        .filter(file => file.endsWith(".ts"))
        .length;
    }

    const playlistExists =
      fs.existsSync(playlist);

    const encoderRunning = Boolean(
      camera &&
      camera.proc.exitCode === null
    );

    const streamUrl = PUBLIC_BASE_URL
      ? `${PUBLIC_BASE_URL}/hls/${id}/index.m3u8`
      : null;

    res.json({
      cameraId: id,

      encoderRunning,

      frameCount: camera?.frameCount || 0,

      lastFrameAt: camera?.lastFrameAt || null,

      lastFrameSize: camera?.lastFrameSize || 0,

      totalBytes: camera?.totalBytes || 0,

      jpegRecovered: camera?.jpegRecovered || 0,

      playlistExists,

      segmentCount,

      streamUrl
    });
  }
);

/* =========================================
   ERROR HANDLER
========================================= */

app.use((err, req, res, next) => {
  console.error("[SERVER ERROR]", err.message);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    error: err.message || "Internal server error"
  });
});

/* =========================================
   START SERVER
========================================= */

app.listen(PORT, "0.0.0.0", () => {
  console.log("====================================");
  console.log(" T-CORP CAMERA GATEWAY");
  console.log("====================================");

  console.log(`Port: ${PORT}`);
  console.log(`HLS folder: ${ROOT}`);
  console.log(`FFmpeg: ${ffmpegInstaller.path}`);
  console.log(`Public URL: ${PUBLIC_BASE_URL || "NOT SET"}`);

  console.log("Server started successfully");
});
