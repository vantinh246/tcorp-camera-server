
'use strict';

// T-Corp Camera Gateway v4.1.0
// Node.js 18+ / Express. ESP32 uploads one complete JPEG per POST request.

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

let ffmpegPath;
try {
  ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
} catch (_) {
  ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));

const PORT = Number(process.env.PORT || 10000);
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://tcorp-camera-server.onrender.com').replace(/\/$/, '');
const CAMERA_FPS = Math.max(1, Math.min(15, Number(process.env.CAMERA_FPS || 5)));
const HLS_TIME = Math.max(1, Number(process.env.HLS_TIME || 2));
const HLS_LIST_SIZE = Math.max(3, Number(process.env.HLS_LIST_SIZE || 6));
const MAX_JPEG_BYTES = Number(process.env.MAX_JPEG_BYTES || 2 * 1024 * 1024);
const HLS_ROOT = process.env.HLS_ROOT || path.join(os.tmpdir(), 'tcorp-hls');
const API_TOKEN = process.env.CAMERA_API_TOKEN || '';
const DEFAULT_CAMERA_ID = process.env.DEFAULT_CAMERA_ID || 'TCORP_CAM_01';

fs.mkdirSync(HLS_ROOT, { recursive: true });

const cameras = new Map();

function safeId(value) {
  const id = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  return id;
}

function authorized(req) {
  if (!API_TOKEN) return true;
  const supplied = req.get('x-camera-token') || req.query.token || '';
  return supplied === API_TOKEN;
}

function getCamera(id) {
  if (!cameras.has(id)) {
    const dir = path.join(HLS_ROOT, id);
    fs.mkdirSync(dir, { recursive: true });

    cameras.set(id, {
      id,
      dir,
      ffmpeg: null,
      encoderRunning: false,
      encoderError: null,
      frameCount: 0,
      totalBytes: 0,
      lastFrameAt: 0,
      lastFrameSize: 0,
      recoveredFrames: 0,
      queue: [],
      writing: false,
      playlistExists: false,
      playlistSize: 0,
      segmentCount: 0,
      output: 'HLS',
      fps: CAMERA_FPS,
      startedAt: 0,
      restartTimer: null
    });
  }

  return cameras.get(id);
}

function countSegments(dir) {
  try {
    return fs.readdirSync(dir)
      .filter(name => /^segment_.*\.ts$/.test(name)).length;
  } catch (_) {
    return 0;
  }
}

function refreshPlaylistState(cam) {
  const playlist = path.join(cam.dir, 'index.m3u8');

  try {
    const stat = fs.statSync(playlist);
    cam.playlistExists = stat.size > 0;
    cam.playlistSize = stat.size;
  } catch (_) {
    cam.playlistExists = false;
    cam.playlistSize = 0;
  }

  cam.segmentCount = countSegments(cam.dir);
}

function startEncoder(cam) {
  if (cam.ffmpeg && !cam.ffmpeg.killed) return;

  fs.mkdirSync(cam.dir, { recursive: true });

  for (const name of fs.readdirSync(cam.dir)) {
    if (name.endsWith('.ts') || name.endsWith('.m3u8')) {
      try {
        fs.unlinkSync(path.join(cam.dir, name));
      } catch (_) {}
    }
  }

  const playlist = path.join(cam.dir, 'index.m3u8');
  const segmentPattern = path.join(cam.dir, 'segment_%05d.ts');
  const gop = Math.max(2, CAMERA_FPS * HLS_TIME);

  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-fflags', '+genpts',
    '-f', 'mjpeg',
    '-framerate', String(CAMERA_FPS),
    '-i', 'pipe:0',
    '-an',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p',
    '-r', String(CAMERA_FPS),
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-f', 'hls',
    '-hls_time', String(HLS_TIME),
    '-hls_list_size', String(HLS_LIST_SIZE),
    '-hls_flags', 'delete_segments+append_list+independent_segments',
    '-hls_segment_filename', segmentPattern,
    playlist
  ];

  console.log(`[FFMPEG] Starting encoder: ${cam.id}`);

  cam.encoderError = null;
  cam.encoderRunning = true;
  cam.startedAt = Date.now();
  cam.playlistExists = false;
  cam.playlistSize = 0;
  cam.segmentCount = 0;

  const child = spawn(ffmpegPath, args, {
    stdio: ['pipe', 'ignore', 'pipe']
  });

  cam.ffmpeg = child;

  child.stderr.on('data', data => {
    const line = data.toString().trim();
    if (line) {
      console.log(`[FFMPEG ${cam.id}] ${line}`);
    }
  });

  child.on('error', err => {
    cam.encoderError = err.message;
    cam.encoderRunning = false;
    console.error(`[FFMPEG ${cam.id}] spawn error:`, err.message);
  });

  child.on('close', (code, signal) => {
    cam.encoderRunning = false;

    if (cam.ffmpeg === child) {
      cam.ffmpeg = null;
    }

    if (code !== 0 && code !== null) {
      cam.encoderError =
        `FFmpeg exited with code ${code}${signal ? ` (${signal})` : ''}`;
    }

    console.log(`[FFMPEG ${cam.id}] stopped code=${code} signal=${signal}`);
  });
}

function stopEncoder(cam) {
  if (cam.ffmpeg) {
    try {
      cam.ffmpeg.stdin.end();
    } catch (_) {}

    try {
      cam.ffmpeg.kill('SIGTERM');
    } catch (_) {}

    cam.ffmpeg = null;
  }

  cam.encoderRunning = false;
  cam.queue.length = 0;
  cam.writing = false;
}

function pumpQueue(cam) {
  if (cam.writing || !cam.queue.length) return;

  const child = cam.ffmpeg;

  if (
    !child ||
    child.killed ||
    !child.stdin ||
    child.stdin.destroyed ||
    !child.stdin.writable
  ) {
    cam.queue.length = 0;
    return;
  }

  cam.writing = true;

  const jpeg = cam.queue.shift();

  child.stdin.write(jpeg, err => {
    cam.writing = false;

    if (err) {
      cam.encoderError = `FFmpeg input write failed: ${err.message}`;
      console.error(`[CAMERA ${cam.id}] ${cam.encoderError}`);
    }

    if (cam.queue.length) {
      setImmediate(() => pumpQueue(cam));
    }
  });
}

function normalizeJpeg(input) {
  let data = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input || []);

  if (data.length < 4 || data.length > MAX_JPEG_BYTES) {
    return null;
  }

  const soi = data.indexOf(Buffer.from([0xff, 0xd8]));

  if (soi < 0) return null;

  if (soi > 0) {
    data = data.subarray(soi);
  }

  // Recover missing JPEG EOI marker.
  if (
    !(data[data.length - 2] === 0xff &&
      data[data.length - 1] === 0xd9)
  ) {
    data = Buffer.concat([
      data,
      Buffer.from([0xff, 0xd9])
    ]);
  }

  return data;
}

function statusFor(cam) {
  refreshPlaylistState(cam);

  const age = cam.lastFrameAt
    ? Date.now() - cam.lastFrameAt
    : null;

  return {
    cameraId: cam.id,
    encoderRunning: cam.encoderRunning,
    frameCount: cam.frameCount,
    lastFrameAt: cam.lastFrameAt,
    lastFrameAge: age,
    lastFrameSize: cam.lastFrameSize,
    totalBytes: cam.totalBytes,
    recoveredFrames: cam.recoveredFrames,
    playlistExists: cam.playlistExists,
    playlistSize: cam.playlistSize,
    segmentCount: cam.segmentCount,
    encoderError: cam.encoderError,
    output: cam.output,
    fps: cam.fps,
    streamUrl: `${PUBLIC_URL}/hls/${encodeURIComponent(cam.id)}/index.m3u8`
  };
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get('/', (_req, res) => {
  res.type('text').send('T-Corp Camera Gateway is running');
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'T-Corp Camera Gateway',
    version: '4.1.0'
  });
});

// --------------------------------------------------
// ESP32 UPLOAD JPEG FRAME
// --------------------------------------------------

app.post(
  '/api/camera/:cameraId/frame',
  express.raw({
    type: '*/*',
    limit: `${MAX_JPEG_BYTES}b`
  }),
  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized'
      });
    }

    const id = safeId(req.params.cameraId);

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid cameraId'
      });
    }

    const jpeg = normalizeJpeg(req.body);

    if (!jpeg) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid JPEG frame'
      });
    }

    const cam = getCamera(id);

    if (
      !cam.ffmpeg ||
      cam.ffmpeg.killed ||
      !cam.encoderRunning
    ) {
      startEncoder(cam);
    }

    // Limit queue memory usage.
    if (cam.queue.length >= 3) {
      cam.queue.shift();
      cam.recoveredFrames++;
    }

    cam.queue.push(jpeg);

    cam.frameCount++;
    cam.totalBytes += jpeg.length;
    cam.lastFrameAt = Date.now();
    cam.lastFrameSize = jpeg.length;

    if (cam.frameCount === 1) {
      console.log(
        `[CAMERA ${id}] First JPEG received: ${jpeg.length} bytes`
      );
    }

    if (cam.frameCount % 25 === 0) {
      console.log(
        `[CAMERA ${id}] Frames=${cam.frameCount}, LastJPEG=${jpeg.length} bytes`
      );
    }

    pumpQueue(cam);

    // Return immediately to ESP32.
    res.status(202).json({
      ok: true,
      cameraId: id,
      accepted: true,
      frame: cam.frameCount
    });
  }
);

// --------------------------------------------------
// OLD FIRMWARE UPLOAD ALIAS
// --------------------------------------------------

app.post(
  '/api/camera/:cameraId/upload',
  express.raw({
    type: '*/*',
    limit: `${MAX_JPEG_BYTES}b`
  }),
  (req, res, next) => {
    req.url = `/api/camera/${req.params.cameraId}/frame`;
    next();
  }
);

// --------------------------------------------------
// CAMERA STATUS
// --------------------------------------------------

app.get('/api/camera/:cameraId/status', (req, res) => {
  const id = safeId(req.params.cameraId);

  if (!id) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid cameraId'
    });
  }

  const cam = cameras.get(id);

  if (!cam) {
    return res.json({
      cameraId: id,
      encoderRunning: false,
      frameCount: 0,
      lastFrameAt: 0,
      lastFrameAge: null,
      lastFrameSize: 0,
      totalBytes: 0,
      recoveredFrames: 0,
      playlistExists: false,
      playlistSize: 0,
      segmentCount: 0,
      encoderError: null,
      output: 'HLS',
      fps: CAMERA_FPS,
      streamUrl: `${PUBLIC_URL}/hls/${encodeURIComponent(id)}/index.m3u8`
    });
  }

  res.json(statusFor(cam));
});

// --------------------------------------------------
// LIST CAMERAS
// --------------------------------------------------

app.get('/api/cameras', (_req, res) => {
  res.json({
    cameras: Array.from(cameras.values()).map(statusFor)
  });
});

// --------------------------------------------------
// START ENCODER
// --------------------------------------------------

app.post('/api/camera/:cameraId/start', (req, res) => {
  if (!authorized(req)) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized'
    });
  }

  const id = safeId(req.params.cameraId);

  if (!id) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid cameraId'
    });
  }

  const cam = getCamera(id);

  startEncoder(cam);

  res.json({
    ok: true,
    cameraId: id,
    encoderRunning: true
  });
});

// --------------------------------------------------
// STOP ENCODER
// --------------------------------------------------

app.post('/api/camera/:cameraId/stop', (req, res) => {
  if (!authorized(req)) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized'
    });
  }

  const id = safeId(req.params.cameraId);

  if (!id) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid cameraId'
    });
  }

  const cam = getCamera(id);

  stopEncoder(cam);

  res.json({
    ok: true,
    cameraId: id,
    encoderRunning: false
  });
});

// --------------------------------------------------
// HLS FILE SERVER
// --------------------------------------------------

app.get('/hls/:cameraId/:file', (req, res) => {
  const id = safeId(req.params.cameraId);
  const file = req.params.file;

  if (
    !id ||
    !/^(index\.m3u8|segment_[A-Za-z0-9_-]+\.ts)$/.test(file)
  ) {
    return res.status(404).json({
      ok: false,
      error: 'Not found',
      path: req.path
    });
  }

  const fullPath = path.join(HLS_ROOT, id, file);

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({
      ok: false,
      error: 'HLS file not ready',
      path: req.path
    });
  }

  res.set('Access-Control-Allow-Origin', '*');

  res.set(
    'Cache-Control',
    'no-store, no-cache, must-revalidate, proxy-revalidate'
  );

  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');

  res.type(
    file.endsWith('.m3u8')
      ? 'application/vnd.apple.mpegurl'
      : 'video/mp2t'
  );

  res.sendFile(fullPath);
});

// --------------------------------------------------
// CAMERA VIEWER
// --------------------------------------------------

app.get('/viewer/:cameraId', (req, res) => {
  const id = safeId(req.params.cameraId);

  if (!id) {
    return res.status(400).type('text').send('Invalid camera ID');
  }

  const streamUrl =
    `/hls/${encodeURIComponent(id)}/index.m3u8`;

  res.set('Cache-Control', 'no-store');

  res.type('html').send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp Camera: ${id}</title>

<style>
*{box-sizing:border-box}

body{
  margin:0;
  background:#17191f;
  color:#eee;
  font:15px Arial,sans-serif
}

.top{
  background:#22252d;
  padding:18px 22px;
  font-size:18px;
  font-weight:bold
}

.wrap{
  max-width:1100px;
  margin:38px auto;
  padding:0 16px
}

video{
  width:100%;
  max-height:72vh;
  background:#000;
  border-radius:8px;
  display:block
}

.status{
  margin-top:14px;
  padding:13px;
  border-radius:6px;
  background:#252a34;
  color:#ffc107
}

.status.ok{
  color:#00e68a
}

.buttons{
  display:flex;
  gap:10px;
  margin-top:15px
}

button{
  border:0;
  border-radius:5px;
  background:#087df0;
  color:#fff;
  padding:12px 20px;
  cursor:pointer
}

button:hover{
  background:#0068cf
}

.meta{
  margin-top:16px;
  color:#bbb;
  font-size:13px
}

@media(max-width:600px){
  .wrap{margin:18px auto}
  .top{font-size:16px}
}
</style>
</head>

<body>

<div class="top">
T-Corp Camera: ${id}
</div>

<main class="wrap">

<video
  id="video"
  controls
  autoplay
  muted
  playsinline>
</video>

<div id="status" class="status">
Đang kết nối camera...
</div>

<div class="buttons">
<button onclick="playStream()">Kết nối / Phát lại</button>
<button onclick="reloadStream()">Tải lại luồng</button>
</div>

<div class="meta">
Camera ID: ${id}<br>
Stream: HLS
</div>

</main>

<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>

<script>

const video = document.getElementById('video');
const statusBox = document.getElementById('status');

const streamUrl = ${JSON.stringify(streamUrl)};

let hls = null;
let retryTimer = null;

function message(text, ok = false) {
  statusBox.textContent = text;
  statusBox.className = 'status' + (ok ? ' ok' : '');
}

function playStream() {

  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  if (hls) {
    try {
      hls.destroy();
    } catch(e) {}

    hls = null;
  }

  video.pause();
  video.removeAttribute('src');
  video.load();

  if (
    video.canPlayType('application/vnd.apple.mpegurl')
  ) {
    video.src = streamUrl + '?t=' + Date.now();

    video.play()
      .then(() => {
        message('Đã kết nối HLS. Đang phát video.', true);
      })
      .catch(() => {
        message('Đã tải luồng. Nhấn nút phát nếu trình duyệt yêu cầu.');
      });

    return;
  }

  if (window.Hls && Hls.isSupported()) {

    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      liveSyncDurationCount: 3,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 8,
      levelLoadingMaxRetry: 8,
      fragLoadingMaxRetry: 8
    });

    hls.loadSource(streamUrl + '?t=' + Date.now());
    hls.attachMedia(video);

    hls.on(
      Hls.Events.MANIFEST_PARSED,
      () => {
        message('Đã tải HLS playlist. Đang phát video.', true);
        video.play().catch(() => {});
      }
    );

    hls.on(
      Hls.Events.ERROR,
      (_event, data) => {
        if (data.fatal) {
          message(
            'Lỗi phát video: ' +
            data.details +
            ' — đang thử kết nối lại'
          );

          retryTimer = setTimeout(playStream, 3000);
        }
      }
    );

    return;
  }

  message('Trình duyệt không hỗ trợ HLS.');
}

function reloadStream() {
  playStream();
}

async function poll() {

  try {

    const r = await fetch(
      '/api/camera/${id}/status?t=' + Date.now(),
      { cache: 'no-store' }
    );

    const s = await r.json();

    if (s.playlistExists && s.segmentCount > 0) {

      if (!video.src && !hls) {
        playStream();
      }

    } else {

      message(
        'Đang chờ HLS playlist... Encoder: ' +
        (s.encoderRunning ? 'RUNNING' : 'STOPPED') +
        ' | Frames: ' + s.frameCount +
        ' | Segments: ' + s.segmentCount
      );
    }

  } catch(e) {
    message('Không đọc được trạng thái camera.');
  }
}

playStream();
poll();

setInterval(poll, 4000);

</script>

</body>
</html>`);
});

// --------------------------------------------------
// DEFAULT VIEWER
// --------------------------------------------------

app.get('/viewer', (_req, res) => {
  res.redirect(
    `/viewer/${encodeURIComponent(DEFAULT_CAMERA_ID)}`
  );
});

// --------------------------------------------------
// 404
// --------------------------------------------------

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: 'Not found',
    path: req.path
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

const server = http.createServer(app);

server.listen(PORT, '0.0.0.0', () => {

  console.log('==================================');
  console.log('T-Corp Camera Gateway v4.1.0');
  console.log(`Port: ${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log(`FFmpeg: ${ffmpegPath}`);
  console.log(`Camera FPS: ${CAMERA_FPS}`);
  console.log(`HLS: ${HLS_TIME}s segments, ${HLS_LIST_SIZE} segments`);
  console.log('==================================');

  const cam = getCamera(DEFAULT_CAMERA_ID);
  startEncoder(cam);
});

// --------------------------------------------------
// GRACEFUL SHUTDOWN
// --------------------------------------------------

function shutdown() {

  console.log('Shutting down T-Corp Camera Gateway...');

  for (const cam of cameras.values()) {
    stopEncoder(cam);
  }

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
