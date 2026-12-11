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
  const value = req.get("authorization") || "";
  return value === `Bearer ${API_KEY}`;
}
function stopCamera(id) {
  const item = cameras.get(id);
  if (item?.proc && !item.proc.killed) item.proc.kill("SIGTERM");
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
    "-hide_banner", "-loglevel", "warning",
    "-f", "mjpeg", "-framerate", "1", "-i", "pipe:0",
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-g", "2", "-keyint_min", "2", "-sc_threshold", "0",
    "-tune", "zerolatency", "-pix_fmt", "yuv420p",
    "-vf", "scale='min(640,iw)':-2",
    "-f", "hls", "-hls_time", "2", "-hls_list_size", "4",
    "-hls_flags", "delete_segments+append_list+independent_segments",
    "-hls_segment_filename", segmentPattern, playlist
  ];
  const proc = spawn(ffmpegInstaller.path, args, { stdio: ["pipe", "ignore", "pipe"] });
  proc.stderr.on("data", chunk => console.error(`[ffmpeg:${id}] ${chunk}`));
  proc.on("exit", (code, signal) => {
    console.log(`ffmpeg ${id} exited code=${code} signal=${signal}`);
    const current = cameras.get(id);
    if (current?.proc === proc) cameras.delete(id);
  });
  cameras.set(id, { proc, dir, startedAt: Date.now(), lastFrameAt: 0 });
  return cameras.get(id);
}

app.get("/", (_req, res) => {
  res.json({
    service: "T-Corp Camera Gateway",
    status: "ok",
    endpoints: ["/health", "/api/camera/:id/start", "/api/camera/:id/frame", "/api/camera/:id/stop", "/hls/:id/index.m3u8"]
  });
});
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "tcorp-camera-server", cameras: [...cameras.keys()] });
});

app.post("/api/camera/:id/start", express.json(), (req, res) => {
  if (!authorized(req)) return res.sendStatus(401);
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ error: "invalid camera id" });
  startCamera(id);
  res.json({ ok: true, cameraId: id, message: "HLS encoder started" });
});

app.post("/api/camera/:id/frame", express.raw({
  type: ["image/jpeg", "application/octet-stream"],
  limit: "300kb"
}), (req, res) => {
  if (!authorized(req)) return res.sendStatus(401);
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ error: "invalid camera id" });
  if (!Buffer.isBuffer(req.body) || req.body.length < 4 ||
      req.body[0] !== 0xff || req.body[1] !== 0xd8) {
    return res.status(400).json({ error: "expected JPEG frame body" });
  }
  let camera = cameras.get(id);
  if (!camera || camera.proc.killed || !camera.proc.stdin.writable) camera = startCamera(id);
  camera.lastFrameAt = Date.now();
  camera.proc.stdin.write(req.body, err => {
    if (err) console.error(`frame write failed for ${id}:`, err.message);
  });
  res.sendStatus(202);
});

app.post("/api/camera/:id/stop", (req, res) => {
  if (!authorized(req)) return res.sendStatus(401);
  const { id } = req.params;
  if (!safeId(id)) return res.status(400).json({ error: "invalid camera id" });
  stopCamera(id);
  res.json({ ok: true });
});

app.get("/api/camera/:id/status", (req, res) => {
  const { id } = req.params;
  const c = cameras.get(id);
  res.json({
    cameraId: id,
    encoderRunning: Boolean(c && !c.proc.killed),
    lastFrameAt: c?.lastFrameAt || null,
    streamUrl: PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}/hls/${id}/index.m3u8` : null
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`T-Corp Camera Gateway listening on ${PORT}`);
});
