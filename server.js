
'use strict';

// T-Corp Camera Gateway v4.4.0 - 3s delayed live HLS
// Node.js 18+ / Express. Keeps the v4.1.0 API paths compatible.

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
const HLS_TIME = Math.max(1, Number(process.env.HLS_TIME || 1));
const HLS_LIST_SIZE = Math.max(15, Number(process.env.HLS_LIST_SIZE || 30));
const HLS_DELETE_THRESHOLD = Math.max(15, Number(process.env.HLS_DELETE_THRESHOLD || 20));
const PLAYBACK_DELAY_SECONDS = Math.max(0, Number(process.env.PLAYBACK_DELAY_SECONDS ?? 3));
const MAX_JPEG_BYTES = Number(process.env.MAX_JPEG_BYTES || 2 * 1024 * 1024);
const HLS_ROOT = process.env.HLS_ROOT || path.join(os.tmpdir(), 'tcorp-hls');
const API_TOKEN = process.env.CAMERA_API_TOKEN || '';
const DEFAULT_CAMERA_ID = process.env.DEFAULT_CAMERA_ID || 'TCORP_CAM_01';
const MAX_PENDING_FRAMES = 1;

fs.mkdirSync(HLS_ROOT, { recursive: true });
const cameras = new Map();

function safeId(value) {
  const id = String(value || '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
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
      id, dir, ffmpeg: null, encoderRunning: false, encoderError: null,
      frameCount: 0, totalBytes: 0, lastFrameAt: 0, lastFrameSize: 0,
      recoveredFrames: 0, queue: [], writing: false, playlistExists: false,
      playlistSize: 0, segmentCount: 0, output: 'HLS', fps: CAMERA_FPS,
      startedAt: 0, recentFrameTimes: [], lastFrameIntervalMs: null,
      lastFfmpegExit: null
    });
  }
  return cameras.get(id);
}

function countSegments(dir) {
  try {
    return fs.readdirSync(dir).filter(n => /^segment_.*\.ts$/.test(n)).length;
  } catch (_) { return 0; }
}

function refreshPlaylistState(cam) {
  try {
    const st = fs.statSync(path.join(cam.dir, 'index.m3u8'));
    cam.playlistExists = st.size > 0;
    cam.playlistSize = st.size;
  } catch (_) {
    cam.playlistExists = false;
    cam.playlistSize = 0;
  }
  cam.segmentCount = countSegments(cam.dir);
}

function startEncoder(cam) {
  if (cam.ffmpeg && !cam.ffmpeg.killed && cam.encoderRunning) return;

  fs.mkdirSync(cam.dir, { recursive: true });
  for (const name of fs.readdirSync(cam.dir)) {
    if (name.endsWith('.ts') || name.endsWith('.m3u8') || name.endsWith('.tmp')) {
      try { fs.unlinkSync(path.join(cam.dir, name)); } catch (_) {}
    }
  }

  const playlist = path.join(cam.dir, 'index.m3u8');
  const segmentPattern = path.join(cam.dir, 'segment_%05d.ts');
  const gop = Math.max(1, Math.round(CAMERA_FPS * HLS_TIME));

  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-fflags', '+genpts',
    '-f', 'mjpeg', '-framerate', String(CAMERA_FPS), '-i', 'pipe:0',
    '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p', '-r', String(CAMERA_FPS),
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
    '-flush_packets', '1',
    '-f', 'hls', '-hls_time', String(HLS_TIME),
    '-hls_list_size', String(HLS_LIST_SIZE),
    '-hls_delete_threshold', String(HLS_DELETE_THRESHOLD),
    '-hls_flags', 'delete_segments+independent_segments+temp_file',
    '-hls_segment_filename', segmentPattern,
    playlist
  ];

  console.log(`[FFMPEG] Starting ${cam.id}: ${HLS_TIME}s segments, ${HLS_LIST_SIZE} playlist entries, GOP=${gop}`);

  cam.encoderError = null;
  cam.encoderRunning = true;
  cam.startedAt = Date.now();
  cam.playlistExists = false;
  cam.playlistSize = 0;
  cam.segmentCount = 0;

  const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  cam.ffmpeg = child;

  child.stderr.on('data', data => {
    const line = data.toString().trim();
    if (line) console.log(`[FFMPEG ${cam.id}] ${line}`);
  });

  child.on('error', err => {
    cam.encoderError = err.message;
    cam.encoderRunning = false;
    console.error(`[FFMPEG ${cam.id}] spawn error: ${err.message}`);
  });

  child.on('close', (code, signal) => {
    cam.encoderRunning = false;
    cam.lastFfmpegExit = { code, signal, at: Date.now() };
    if (cam.ffmpeg === child) cam.ffmpeg = null;
    if (code !== 0 && code !== null) {
      cam.encoderError = `FFmpeg exited with code ${code}${signal ? ` (${signal})` : ''}`;
    }
    console.log(`[FFMPEG ${cam.id}] stopped code=${code} signal=${signal}`);
  });
}

function stopEncoder(cam) {
  if (cam.ffmpeg) {
    try { cam.ffmpeg.stdin.end(); } catch (_) {}
    try { cam.ffmpeg.kill('SIGTERM'); } catch (_) {}
    cam.ffmpeg = null;
  }
  cam.encoderRunning = false;
  cam.queue.length = 0;
  cam.writing = false;
}

function pumpQueue(cam) {
  if (cam.writing || !cam.queue.length) return;

  const child = cam.ffmpeg;
  if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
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
    if (cam.queue.length) setImmediate(() => pumpQueue(cam));
  });
}

function normalizeJpeg(input) {
  let data = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (data.length < 4 || data.length > MAX_JPEG_BYTES) return null;

  const soi = data.indexOf(Buffer.from([0xff, 0xd8]));
  if (soi < 0) return null;
  if (soi > 0) data = data.subarray(soi);

  if (!(data[data.length - 2] === 0xff && data[data.length - 1] === 0xd9)) {
    data = Buffer.concat([data, Buffer.from([0xff, 0xd9])]);
  }
  return data;
}

function receivedFps(cam) {
  const cutoff = Date.now() - 10000;
  cam.recentFrameTimes = cam.recentFrameTimes.filter(t => t >= cutoff);

  return cam.recentFrameTimes.length > 1
    ? Number(((cam.recentFrameTimes.length - 1) / 10).toFixed(2))
    : 0;
}

function statusFor(cam) {
  refreshPlaylistState(cam);

  return {
    cameraId: cam.id,
    encoderRunning: cam.encoderRunning,
    frameCount: cam.frameCount,
    receivedFps: receivedFps(cam),
    lastFrameAt: cam.lastFrameAt,
    lastFrameAge: cam.lastFrameAt ? Date.now() - cam.lastFrameAt : null,
    lastFrameIntervalMs: cam.lastFrameIntervalMs,
    lastFrameSize: cam.lastFrameSize,
    totalBytes: cam.totalBytes,
    recoveredFrames: cam.recoveredFrames,
    pendingFrames: cam.queue.length + (cam.writing ? 1 : 0),
    playlistExists: cam.playlistExists,
    playlistSize: cam.playlistSize,
    segmentCount: cam.segmentCount,
    encoderError: cam.encoderError,
    lastFfmpegExit: cam.lastFfmpegExit,
    output: cam.output,
    fps: cam.fps,
    hlsTime: HLS_TIME,
    hlsListSize: HLS_LIST_SIZE,
    streamUrl: `${PUBLIC_URL}/hls-delayed/${encodeURIComponent(cam.id)}/index.m3u8`,
    rawStreamUrl: `${PUBLIC_URL}/hls/${encodeURIComponent(cam.id)}/index.m3u8`,
    playbackDelaySeconds: PLAYBACK_DELAY_SECONDS
  };
}

app.get('/', (_req, res) => {
  res.type('text').send('T-Corp Camera Gateway is running');
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'T-Corp Camera Gateway',
    version: '4.4.0',
    hlsTime: HLS_TIME,
    hlsListSize: HLS_LIST_SIZE,
    playbackDelaySeconds: PLAYBACK_DELAY_SECONDS,
    cameraFps: CAMERA_FPS
  });
});

app.post('/api/camera/:cameraId/frame',
  express.raw({ type: '*/*', limit: `${MAX_JPEG_BYTES}b` }),
  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }

    const id = safeId(req.params.cameraId);
    if (!id) return res.status(400).json({ ok: false, error: 'Invalid cameraId' });

    const jpeg = normalizeJpeg(req.body);
    if (!jpeg) return res.status(400).json({ ok: false, error: 'Invalid JPEG frame' });

    const cam = getCamera(id);
    if (!cam.ffmpeg || cam.ffmpeg.killed || !cam.encoderRunning) startEncoder(cam);

    const now = Date.now();
    if (cam.lastFrameAt) cam.lastFrameIntervalMs = now - cam.lastFrameAt;

    if (cam.queue.length >= MAX_PENDING_FRAMES) {
      cam.queue.shift();
      cam.recoveredFrames++;
    }

    cam.queue.push(jpeg);
    cam.frameCount++;
    cam.totalBytes += jpeg.length;
    cam.lastFrameAt = now;
    cam.lastFrameSize = jpeg.length;
    cam.recentFrameTimes.push(now);
    cam.recentFrameTimes = cam.recentFrameTimes.filter(t => t >= now - 10000);

    if (cam.frameCount === 1) {
      console.log(`[CAMERA ${id}] First JPEG received: ${jpeg.length} bytes`);
    }

    if (cam.frameCount % 25 === 0) {
      console.log(`[CAMERA ${id}] Frames=${cam.frameCount}, RX_FPS=${receivedFps(cam)}, JPEG=${jpeg.length}, dropped=${cam.recoveredFrames}`);
    }

    pumpQueue(cam);

    return res.status(202).json({
      ok: true,
      cameraId: id,
      accepted: true,
      frame: cam.frameCount,
      receivedFps: receivedFps(cam),
      droppedFrames: cam.recoveredFrames
    });
  }
);

// Compatibility alias retained for older firmware.
app.post('/api/camera/:cameraId/upload',
  express.raw({ type: '*/*', limit: `${MAX_JPEG_BYTES}b` }),
  (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }

    const id = safeId(req.params.cameraId);
    if (!id) return res.status(400).json({ ok: false, error: 'Invalid cameraId' });

    const jpeg = normalizeJpeg(req.body);
    if (!jpeg) return res.status(400).json({ ok: false, error: 'Invalid JPEG frame' });

    const cam = getCamera(id);
    if (!cam.ffmpeg || cam.ffmpeg.killed || !cam.encoderRunning) startEncoder(cam);

    const now = Date.now();
    if (cam.lastFrameAt) cam.lastFrameIntervalMs = now - cam.lastFrameAt;

    if (cam.queue.length >= MAX_PENDING_FRAMES) {
      cam.queue.shift();
      cam.recoveredFrames++;
    }

    cam.queue.push(jpeg);
    cam.frameCount++;
    cam.totalBytes += jpeg.length;
    cam.lastFrameAt = now;
    cam.lastFrameSize = jpeg.length;
    cam.recentFrameTimes.push(now);
    cam.recentFrameTimes = cam.recentFrameTimes.filter(t => t >= now - 10000);

    pumpQueue(cam);

    return res.status(202).json({
      ok: true,
      cameraId: id,
      accepted: true,
      frame: cam.frameCount
    });
  }
);

app.get('/api/camera/:cameraId/status', (req, res) => {
  const id = safeId(req.params.cameraId);
  if (!id) return res.status(400).json({ ok: false, error: 'Invalid cameraId' });

  const cam = cameras.get(id);

  if (!cam) {
    return res.json({
      cameraId: id,
      encoderRunning: false,
      frameCount: 0,
      receivedFps: 0,
      lastFrameAt: 0,
      lastFrameAge: null,
      lastFrameIntervalMs: null,
      lastFrameSize: 0,
      totalBytes: 0,
      recoveredFrames: 0,
      pendingFrames: 0,
      playlistExists: false,
      playlistSize: 0,
      segmentCount: 0,
      encoderError: null,
      output: 'HLS',
      fps: CAMERA_FPS,
      hlsTime: HLS_TIME,
      hlsListSize: HLS_LIST_SIZE,
      streamUrl: `${PUBLIC_URL}/hls-delayed/${encodeURIComponent(id)}/index.m3u8`,
      rawStreamUrl: `${PUBLIC_URL}/hls/${encodeURIComponent(id)}/index.m3u8`,
      playbackDelaySeconds: PLAYBACK_DELAY_SECONDS
    });
  }

  res.json(statusFor(cam));
});

app.get('/api/cameras', (_req, res) => {
  res.json({ cameras: Array.from(cameras.values()).map(statusFor) });
});

app.post('/api/camera/:cameraId/start', (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });

  const id = safeId(req.params.cameraId);
  if (!id) return res.status(400).json({ ok: false, error: 'Invalid cameraId' });

  const cam = getCamera(id);
  startEncoder(cam);

  res.json({ ok: true, cameraId: id, encoderRunning: true });
});

app.post('/api/camera/:cameraId/stop', (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: 'Unauthorized' });

  const id = safeId(req.params.cameraId);
  if (!id) return res.status(400).json({ ok: false, error: 'Invalid cameraId' });

  stopEncoder(getCamera(id));
  res.json({ ok: true, cameraId: id, encoderRunning: false });
});

// Delayed-live playlist: exposes a rolling HLS window whose live edge trails
// the encoder by PLAYBACK_DELAY_SECONDS.
app.get('/hls-delayed/:cameraId/index.m3u8', (req, res) => {
  const id = safeId(req.params.cameraId);
  if (!id) return res.status(404).type('text').send('Invalid camera ID');

  const playlistPath = path.join(HLS_ROOT, id, 'index.m3u8');
  let raw;

  try {
    raw = fs.readFileSync(playlistPath, 'utf8');
  } catch (_) {
    return res.status(404).type('text').send('HLS playlist not ready');
  }

  const lines = raw.split(/\r?\n/);
  const mediaSeqLine = lines.find(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) || '#EXT-X-MEDIA-SEQUENCE:0';
  const mediaSeq = Number(mediaSeqLine.split(':')[1]) || 0;
  const targetLine = lines.find(line => line.startsWith('#EXT-X-TARGETDURATION:')) || '#EXT-X-TARGETDURATION:2';

  const entries = [];
  let pendingDuration = null;
  let pendingTags = [];

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number((line.split(':')[1] || '').split(',')[0]);
      pendingTags = [];
    } else if (pendingDuration !== null && line.startsWith('#')) {
      pendingTags.push(line);
    } else if (pendingDuration !== null && line.trim() && !line.startsWith('#')) {
      entries.push({
        duration: pendingDuration,
        uri: line.trim(),
        tags: pendingTags
      });
      pendingDuration = null;
      pendingTags = [];
    }
  }

  if (entries.length < 3) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.status(503).type('text').send('Waiting for enough HLS segments');
  }

  // Calculate delay using actual segment file modification times.
  const timedEntries = entries.map(item => {
    try {
      const st = fs.statSync(path.join(HLS_ROOT, id, path.basename(item.uri)));
      return { ...item, mtimeMs: st.mtimeMs };
    } catch (_) {
      return { ...item, mtimeMs: 0 };
    }
  });

  const newestMtime = Math.max(...timedEntries.map(item => item.mtimeMs));
  const targetMtime = newestMtime - PLAYBACK_DELAY_SECONDS * 1000;

  let endIndex = -1;

  for (let i = 0; i < timedEntries.length; i++) {
    if (timedEntries[i].mtimeMs > 0 && timedEntries[i].mtimeMs <= targetMtime) {
      endIndex = i;
    }
  }

  if (endIndex < 2) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.status(503).type('text').send('Buffering delayed live stream');
  }

  // Keep a rolling window ending at the delayed live edge.
  const startIndex = Math.max(0, endIndex - 5);
  const selected = timedEntries.slice(startIndex, endIndex + 1);

  const out = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    targetLine,
    `#EXT-X-MEDIA-SEQUENCE:${mediaSeq + startIndex}`,
    '#EXT-X-INDEPENDENT-SEGMENTS'
  ];

  for (const item of selected) {
    for (const tag of item.tags) out.push(tag);
    out.push(`#EXTINF:${item.duration.toFixed(3)},`);
    out.push(`/hls/${encodeURIComponent(id)}/${path.basename(item.uri)}`);
  }

  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.set('Content-Type', 'application/vnd.apple.mpegurl');
  res.send(out.join('\n') + '\n');
});

app.get('/hls/:cameraId/:file', (req, res) => {
  const id = safeId(req.params.cameraId);
  const file = req.params.file;

  if (!id || !/^(index\.m3u8|segment_[A-Za-z0-9_-]+\.ts)$/.test(file)) {
    return res.status(404).json({ ok: false, error: 'Not found', path: req.path });
  }

  const fullPath = path.join(HLS_ROOT, id, file);

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ ok: false, error: 'HLS file not ready', path: req.path });
  }

  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.type(file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
  res.sendFile(fullPath);
});

app.get('/viewer/:cameraId', (req, res) => {
  const id = safeId(req.params.cameraId);
  if (!id) return res.status(400).type('text').send('Invalid camera ID');

  const streamUrl = `/hls-delayed/${encodeURIComponent(id)}/index.m3u8`;

  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>T-Corp Camera: ${id}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#17191f;color:#eee;font:15px Arial}
.top{background:#22252d;padding:18px 22px;font-size:18px;font-weight:bold}
.wrap{max-width:1100px;margin:28px auto;padding:0 16px}
video{width:100%;max-height:72vh;background:#000;border-radius:8px;display:block}
.status{margin-top:14px;padding:13px;border-radius:6px;background:#252a34;color:#ffc107}
.status.ok{color:#00e68a}
button{margin:14px 8px 0 0;border:0;border-radius:5px;background:#087df0;color:#fff;padding:12px 20px;cursor:pointer}
</style>
</head>
<body>
<div class="top">T-Corp Camera: ${id}</div>
<main class="wrap">
<video id="video" controls autoplay muted playsinline></video>
<div id="status" class="status">Đang kết nối camera...</div>
<button onclick="playStream()">Kết nối / Phát lại</button>
<button onclick="playStream()">Tải lại luồng</button>
</main>

<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
<script>
const video=document.getElementById('video');
const box=document.getElementById('status');
const url=${JSON.stringify(streamUrl)};
let hls=null;

function msg(t,ok=false){
  box.textContent=t;
  box.className='status'+(ok?' ok':'');
}

function playStream(){
  if(hls){
    hls.destroy();
    hls=null;
  }

  video.pause();
  video.removeAttribute('src');
  video.load();

  const src=url+'?t='+Date.now();

  if(video.canPlayType('application/vnd.apple.mpegurl')){
    video.src=src;
    video.play()
      .then(()=>msg('Đang phát HLS',true))
      .catch(()=>msg('Đã tải luồng. Nhấn Play nếu cần.'));
    return;
  }

  if(window.Hls&&Hls.isSupported()){
    hls=new Hls({
      enableWorker:true,
      lowLatencyMode:false,
      liveSyncDuration:3,
      liveMaxLatencyDuration:7,
      maxLiveSyncPlaybackRate:1.0,
      backBufferLength:30,
      manifestLoadingTimeOut:12000,
      manifestLoadingMaxRetry:6,
      levelLoadingMaxRetry:6,
      fragLoadingMaxRetry:6
    });

    hls.loadSource(src);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED,()=>{
      msg('Đã tải playlist. Đang phát...',true);
      video.play().catch(()=>{});
    });

    hls.on(Hls.Events.ERROR,(_e,d)=>{
      if(d.fatal) msg('Lỗi HLS: '+d.details+' — nhấn Tải lại luồng');
    });
    return;
  }

  msg('Trình duyệt không hỗ trợ HLS.');
}

async function poll(){
  try{
    const r=await fetch('/api/camera/${id}/status?t='+Date.now(),{cache:'no-store'});
    const s=await r.json();

    if(!s.playlistExists){
      msg('Đang chờ playlist... Encoder '+(s.encoderRunning?'RUNNING':'STOPPED')+' | Frames '+s.frameCount);
    }
  }catch(e){
    msg('Không đọc được trạng thái camera');
  }
}

playStream();
poll();
setInterval(poll,5000);
</script>
</body>
</html>`);
});

app.get('/viewer', (_req, res) => {
  res.redirect(`/viewer/${encodeURIComponent(DEFAULT_CAMERA_ID)}`);
});

app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'Not found', path: req.path });
});

const server = http.createServer(app);

server.listen(PORT, '0.0.0.0', () => {
  console.log('==================================');
  console.log('T-Corp Camera Gateway v4.4.0');
  console.log(`Port: ${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log(`FFmpeg: ${ffmpegPath}`);
  console.log(`Camera FPS: ${CAMERA_FPS}`);
  console.log(`HLS: ${HLS_TIME}s segments, ${HLS_LIST_SIZE} source entries, ${PLAYBACK_DELAY_SECONDS}s delayed playback`);
  console.log('Queue policy: newest frame wins; max pending=1');
  console.log('==================================');
  startEncoder(getCamera(DEFAULT_CAMERA_ID));
});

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
