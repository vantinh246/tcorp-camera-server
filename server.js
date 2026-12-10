
import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";

const app = express();
const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAMERA_API_KEY || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

const ROOT = path.join(os.tmpdir(), "tcorp-hls");
const cameras = new Map();

fs.mkdirSync(ROOT, { recursive: true });

app.disable("x-powered-by");

app.use("/hls", express.static(ROOT, {
  setHeaders(res, filePath) {
    if (filePath.endsWith(".m3u8")) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    } else if (filePath.endsWith(".ts")) {
      res.setHeader("Content-Type", "video/mp2t");
      res.setHeader("Cache-Control", "no-cache");
    }

    res.setHeader("Access-Control-Allow-Origin", "*");
  }
}));

function safeId(id) {
  return /^[A-Za-z0-9_-]{1,48}$/.test(id);
}

function authorized(req) {
  if (!API_KEY) return false;
  return req.get("authorization") === `Bearer ${API_KEY}`;
}

function stopCamera(id) {
  const item = cameras.get(id);

  if (item?.proc && !item.proc.killed) {
    item.proc.kill("SIGTERM");
  }

  cameras.delete(id);
}

function startCamera(id) {
  stopCamera(id);

  const dir = path.join(ROOT, id);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const playlist = path.join(dir, "index.m3u8");
  const segmentPattern = path.join(dir, "segment_%05d.ts");

  const args = [
    "-hide_banner",
    "-loglevel", "info",

    // ESP32 gửi 1 JPEG mỗi giây
    "-f", "mjpeg",
    "-framerate", "1",
    "-i", "pipe:0",

    "-an",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",

    // Keyframe mỗi 2 frame
    "-g", "2",
    "-keyint_min", "2",
    "-sc_threshold", "0",
    "-bf", "0",

    "-vf", "scale='min(640,iw)':-2",

    // Xuất HLS
    "-f", "hls",
    "-hls_time", "2",
    "-hls_list_size", "6",
    "-hls_flags", "delete_segments+independent_segments",
    "-hls_segment_filename", segmentPattern,

    playlist
  ];

  console.log(`[CAMERA ${id}] Starting FFmpeg...`);

  const proc = spawn(ffmpegInstaller.path, args, {
    stdio: ["pipe", "ignore", "pipe"]
  });

  proc.stderr.on("data", chunk => {
    console.log(`[FFMPEG ${id}] ${chunk.toString().trim()}`);
  });

  proc.on("error", err => {
    console.error(`[FFMPEG ${id}] Spawn error:`, err.message);
  });

  proc.on("exit", (code, signal) => {
    console.log(
      `[FFMPEG ${id}] exited code=${code}, signal=${signal}`
    );

    const current = cameras.get(id);

    if (current?.proc === proc) {
      cameras.delete(id);
    }
  });

  const camera = {
    proc,
    dir,
    playlist,
    startedAt: Date.now(),
    lastFrameAt: 0,
    frameCount: 0
  };

  cameras.set(id, camera);

  return camera;
}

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

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "tcorp-camera-server",
    cameras: [...cameras.keys()]
  });
});

app.post("/api/camera/:id/start", express.json(), (req, res) => {
  if (!authorized(req)) {
    return res.sendStatus(401);
  }

  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).json({ error: "invalid camera id" });
  }

  startCamera(id);

  res.json({
    ok: true,
    cameraId: id,
    message: "HLS encoder started"
  });
});

app.post("/api/camera/:id/frame", express.raw({
  type: ["image/jpeg", "application/octet-stream"],
  limit: "300kb"
}), (req, res) => {
  if (!authorized(req)) {
    return res.sendStatus(401);
  }

  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).json({ error: "invalid camera id" });
  }

  if (
    !Buffer.isBuffer(req.body) ||
    req.body.length < 4 ||
    req.body[0] !== 0xff ||
    req.body[1] !== 0xd8
  ) {
    return res.status(400).json({
      error: "expected JPEG frame body"
    });
  }

  let camera = cameras.get(id);

  if (
    !camera ||
    camera.proc.killed ||
    !camera.proc.stdin.writable
  ) {
    camera = startCamera(id);
  }

  if (camera.proc.stdin.destroyed) {
    return res.status(503).json({
      error: "FFmpeg input is closed"
    });
  }

  camera.lastFrameAt = Date.now();
  camera.frameCount++;

  camera.proc.stdin.write(req.body, err => {
    if (err) {
      console.error(`[CAMERA ${id}] Frame write error:`, err.message);
    }
  });

  res.sendStatus(202);
});

app.post("/api/camera/:id/stop", (req, res) => {
  if (!authorized(req)) {
    return res.sendStatus(401);
  }

  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).json({ error: "invalid camera id" });
  }

  stopCamera(id);

  res.json({ ok: true });
});

app.get("/api/camera/:id/status", (req, res) => {
  const { id } = req.params;

  if (!safeId(id)) {
    return res.status(400).json({ error: "invalid camera id" });
  }

  const camera = cameras.get(id);

  const playlist = path.join(ROOT, id, "index.m3u8");
  const playlistExists = fs.existsSync(playlist);

  let segmentCount = 0;

  const dir = path.join(ROOT, id);

  if (fs.existsSync(dir)) {
    segmentCount = fs.readdirSync(dir)
      .filter(name => name.endsWith(".ts")).length;
  }

  res.json({
    cameraId: id,
    encoderRunning: Boolean(camera && !camera.proc.killed),
    frameCount: camera?.frameCount || 0,
    lastFrameAt: camera?.lastFrameAt || null,
    playlistExists,
    segmentCount,
    streamUrl: PUBLIC_BASE_URL
      ? `${PUBLIC_BASE_URL}/hls/${id}/index.m3u8`
      : null
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`T-Corp Camera Gateway listening on ${PORT}`);
  console.log(`HLS directory: ${ROOT}`);
});
