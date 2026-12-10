
'use strict';

// T-Corp Camera Gateway v4.2.0
// ESP32-S3-CAM OV2640 hardware JPEG
// VGA 640x480 -> H.264 -> HLS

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

const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  'https://tcorp-camera-server.onrender.com'
).replace(/\/$/, '');

const DEFAULT_CAMERA_ID =
  process.env.DEFAULT_CAMERA_ID || 'TCORP_CAM_01';

const CAMERA_FPS = Math.max(
  1,
  Math.min(10, Number(process.env.CAMERA_FPS || 3))
);

const HLS_TIME = Math.max(
  2,
  Number(process.env.HLS_TIME || 2)
);

const HLS_LIST_SIZE = Math.max(
  4,
  Number(process.env.HLS_LIST_SIZE || 6)
);

const MAX_JPEG_BYTES = Number(
  process.env.MAX_JPEG_BYTES || 2 * 1024 * 1024
);

const HLS_ROOT =
  process.env.HLS_ROOT ||
  path.join(os.tmpdir(), 'tcorp-hls');

const API_TOKEN = process.env.CAMERA_API_TOKEN || '';

const MAX_QUEUE = 2;

fs.mkdirSync(HLS_ROOT, { recursive: true });

const cameras = new Map();

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function safeId(value) {
  const id = String(value || '').trim();

  return /^[A-Za-z0-9_-]{1,64}$/.test(id)
    ? id
    : null;
}

function authorized(req) {

  if (!API_TOKEN) return true;

  const bearer = (
    req.get('authorization') || ''
  ).replace(/^Bearer\s+/i, '');

  const supplied =
    req.get('x-camera-token') ||
    bearer ||
    req.query.token ||
    '';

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
      width: 640,
      height: 480,

      startedAt: 0
    });
  }

  return cameras.get(id);
}

function refreshPlaylistState(cam) {

  const playlist = path.join(
    cam.dir,
    'index.m3u8'
  );

  try {

    const stat = fs.statSync(playlist);

    cam.playlistExists = stat.size > 0;
    cam.playlistSize = stat.size;

  } catch (_) {

    cam.playlistExists = false;
    cam.playlistSize = 0;
  }

  try {

    cam.segmentCount = fs.readdirSync(cam.dir)
      .filter(name => /^segment_\d+\.ts$/.test(name))
      .length;

  } catch (_) {

    cam.segmentCount = 0;
  }
}

// --------------------------------------------------
// FFMPEG ENCODER
// --------------------------------------------------

function startEncoder(cam) {

  if (
    cam.ffmpeg &&
    !cam.ffmpeg.killed &&
    cam.encoderRunning
  ) {
    return;
  }

  fs.mkdirSync(cam.dir, { recursive: true });

  for (const name of fs.readdirSync(cam.dir)) {

    if (
      name.endsWith('.ts') ||
      name.endsWith('.m3u8')
    ) {

      try {
        fs.unlinkSync(path.join(cam.dir, name));
      } catch (_) {}
    }
  }

  const playlist = path.join(
    cam.dir,
    'index.m3u8'
  );

  const segmentPattern = path.join(
    cam.dir,
    'segment_%05d.ts'
  );

  const gop = Math.max(
    2,
    CAMERA_FPS * HLS_TIME
  );

  const args = [

    '-hide_banner',
    '-loglevel', 'warning',

    '-fflags', '+genpts',

    // Incoming JPEG frame rate
    '-f', 'mjpeg',
    '-framerate', String(CAMERA_FPS),
    '-i', 'pipe:0',

    '-an',

    // H.264 encoding
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-threads', '1',

    '-pix_fmt', 'yuv420p',
    '-r', String(CAMERA_FPS),

    '-crf', '25',

    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',

    // HLS output
    '-f', 'hls',
    '-hls_time', String(HLS_TIME),
    '-hls_list_size', String(HLS_LIST_SIZE),

    '-hls_flags',
    'delete_segments+append_list+independent_segments',

    '-hls_segment_filename',
    segmentPattern,

    playlist
  ];

  console.log(
    `[FFMPEG] Starting ${cam.id}: 640x480 @ target ${CAMERA_FPS} FPS`
  );

  cam.encoderError = null;
  cam.encoderRunning = true;
  cam.startedAt = Date.now();

  cam.playlistExists = false;
  cam.playlistSize = 0;
  cam.segmentCount = 0;

  const child = spawn(
    ffmpegPath,
    args,
    {
      stdio: ['pipe', 'ignore', 'pipe']
    }
  );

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

    console.error(
      `[FFMPEG ${cam.id}] spawn error: ${err.message}`
    );
  });

  child.on('close', (code, signal) => {

    cam.encoderRunning = false;

    if (cam.ffmpeg === child) {
      cam.ffmpeg = null;
    }

    if (code !== 0 && code !== null) {

      cam.encoderError =
        `FFmpeg exited with code ${code}` +
        (signal ? ` (${signal})` : '');
    }

    console.log(
      `[FFMPEG ${cam.id}] stopped code=${code} signal=${signal}`
    );
  });
}

function stopEncoder(cam) {

  const child = cam.ffmpeg;

  cam.ffmpeg = null;
  cam.encoderRunning = false;
  cam.queue.length = 0;
  cam.writing = false;

  if (child) {

    try {
      child.stdin.end();
    } catch (_) {}

    try {
      child.kill('SIGTERM');
    } catch (_) {}
  }
}

// --------------------------------------------------
// FRAME QUEUE
// --------------------------------------------------

function pumpQueue(cam) {

  if (cam.writing || cam.queue.length === 0) {
    return;
  }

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

  const canContinue = child.stdin.write(
    jpeg,
    err => {

      cam.writing = false;

      if (err) {

        cam.encoderError =
          `FFmpeg input write failed: ${err.message}`;

        console.error(
          `[CAMERA ${cam.id}] ${cam.encoderError}`
        );
      }

      if (cam.queue.length) {
        setImmediate(() => pumpQueue(cam));
      }
    }
  );

  if (!canContinue) {

    child.stdin.once('drain', () => {

      if (cam.queue.length && !cam.writing) {
        pumpQueue(cam);
      }
    });
  }
}

// --------------------------------------------------
// JPEG VALIDATION
// --------------------------------------------------

function normalizeJpeg(input) {

  let data = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input || []);

  if (
    data.length < 4 ||
    data.length > MAX_JPEG_BYTES
  ) {
    return null;
  }

  const soi = data.indexOf(
    Buffer.from([0xff, 0xd8])
  );

  if (soi < 0) return null;

  if (soi > 0) {
    data = data.subarray(soi);
  }

  // Repair missing JPEG end marker.
  if (
    !(
      data[data.length - 2] === 0xff &&
      data[data.length - 1] === 0xd9
    )
  ) {

    data = Buffer.concat([
      data,
      Buffer.from([0xff, 0xd9])
    ]);
  }

  return data;
}

// --------------------------------------------------
// STATUS
// --------------------------------------------------

function statusFor(cam) {

  refreshPlaylistState(cam);

  return {

    cameraId: cam.id,

    encoderRunning: cam.encoderRunning,

    frameCount: cam.frameCount,

    lastFrameAt: cam.lastFrameAt,

    lastFrameAge: cam.lastFrameAt
      ? Date.now() - cam.lastFrameAt
      : null,

    lastFrameSize: cam.lastFrameSize,

    totalBytes: cam.totalBytes,

    recoveredFrames: cam.recoveredFrames,

    playlistExists: cam.playlistExists,

    playlistSize: cam.playlistSize,

    segmentCount: cam.segmentCount,

    encoderError: cam.encoderError,

    output: cam.output,

    width: cam.width,
    height: cam.height,

    fps: cam.fps,

    streamUrl:
      `${PUBLIC_URL}/hls/${encodeURIComponent(cam.id)}/index.m3u8`
  };
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get('/', (_req, res) => {

  res.type('text').send(
    'T-Corp Camera Gateway v4.2.0 is running'
  );
});

app.get('/health', (_req, res) => {

  res.json({

    ok: true,

    service: 'T-Corp Camera Gateway',

    version: '4.2.0',

    target: {
      width: 640,
      height: 480,
      fps: CAMERA_FPS
    }
  });
});

// --------------------------------------------------
// RECEIVE JPEG FRAME
// --------------------------------------------------

function receiveFrame(req, res) {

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

  // Drop old queued frames if encoder is slow.
  if (cam.queue.length >= MAX_QUEUE) {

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

  if (cam.frameCount % 30 === 0) {

    console.log(
      `[CAMERA ${id}] Frames=${cam.frameCount}, ` +
      `JPEG=${jpeg.length} bytes, dropped=${cam.recoveredFrames}`
    );
  }

  pumpQueue(cam);

  return res.status(202).json({

    ok: true,

    cameraId: id,

    accepted: true,

    frame: cam.frameCount
  });
}

app.post(
  '/api/camera/:cameraId/frame',
  express.raw({
    type: '*/*',
    limit: `${MAX_JPEG_BYTES}b`
  }),
  receiveFrame
);

// Compatibility with older firmware.
app.post(
  '/api/camera/:cameraId/upload',
  express.raw({
    type: '*/*',
    limit: `${MAX_JPEG_BYTES}b`
  }),
  receiveFrame
);

// --------------------------------------------------
// CAMERA STATUS API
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

      width: 640,
      height: 480,

      fps: CAMERA_FPS,

      streamUrl:
        `${PUBLIC_URL}/hls/${encodeURIComponent(id)}/index.m3u8`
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
// START ENCODER API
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

  startEncoder(getCamera(id));

  res.json({
    ok: true,
    cameraId: id,
    encoderRunning: true
  });
});

// --------------------------------------------------
// STOP ENCODER API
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
    !/^(index\.m3u8|segment_\d+\.ts)$/.test(file)
  ) {

    return res.status(404).json({
      ok: false,
      error: 'Not found',
      path: req.path
    });
  }

  const fullPath = path.join(
    HLS_ROOT,
    id,
    file
  );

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
 max-width:1200px;
 margin:30px auto;
 padding:0 16px
}
video{
 width:100%;
 max-height:78vh;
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
.status.ok{color:#00e68a}
.buttons{
 display:flex;
 gap:10px;
 margin-top:15px;
 flex-wrap:wrap
}
button{
 border:0;
 border-radius:5px;
 background:#087df0;
 color:#fff;
 padding:12px 20px;
 cursor:pointer
}
.meta{
 margin-top:16px;
 color:#bbb;
 font-size:13px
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
<button onclick="playStream()">
Kết nối / Phát lại
</button>

<button onclick="playStream()">
Tải lại luồng
</button>
</div>

<div class="meta">
Camera ID: ${id}<br>
Stream: HLS · VGA 640×480 · target ${CAMERA_FPS} FPS
</div>

</main>

<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>

<script>

const video=document.getElementById('video');
const box=document.getElementById('status');

const url=${JSON.stringify(streamUrl)};

let hls=null;
let retry=null;

function msg(text,ok=false){

 box.textContent=text;

 box.className='status'+(ok?' ok':'');
}

function playStream(){

 if(retry){
  clearTimeout(retry);
  retry=null;
 }

 if(hls){
  hls.destroy();
  hls=null;
 }

 video.pause();
 video.removeAttribute('src');
 video.load();

 if(video.canPlayType('application/vnd.apple.mpegurl')){

  video.src=url+'?t='+Date.now();

  video.play()
   .then(()=>msg('Đang phát HLS.',true))
   .catch(()=>msg('Đã tải luồng. Nhấn nút phát nếu cần.'));

  return;
 }

 if(window.Hls&&Hls.isSupported()){

  hls=new Hls({

   enableWorker:true,

   lowLatencyMode:false,

   liveSyncDurationCount:3,

   maxBufferLength:12,

   manifestLoadingTimeOut:15000,

   manifestLoadingMaxRetry:8,

   levelLoadingMaxRetry:8,

   fragLoadingMaxRetry:8
  });

  hls.loadSource(url+'?t='+Date.now());

  hls.attachMedia(video);

  hls.on(
   Hls.Events.MANIFEST_PARSED,
   ()=>{
    msg('Đã kết nối HLS. Đang phát video.',true);
    video.play().catch(()=>{});
   }
  );

  hls.on(
   Hls.Events.ERROR,
   (_event,data)=>{

    if(data.fatal){

     msg(
      'Lỗi phát video: '+data.details+
      ' — đang kết nối lại'
     );

     retry=setTimeout(playStream,3000);
    }
   }
  );

  return;
 }

 msg('Trình duyệt không hỗ trợ HLS.');
}

async function poll(){

 try{

  const r=await fetch(
   '/api/camera/${id}/status?t='+Date.now(),
   {cache:'no-store'}
  );

  const s=await r.json();

  if(s.playlistExists&&s.segmentCount>0){

   if(!video.src&&!hls){
    playStream();
   }

  }else{

   msg(
    'Đang chờ HLS... Encoder: '+
    (s.encoderRunning?'RUNNING':'STOPPED')+
    ' | Frames: '+s.frameCount+
    ' | Segments: '+s.segmentCount
   );
  }

 }catch(e){

  msg('Không đọc được trạng thái camera.');
 }
}

playStream();
poll();

setInterval(poll,4000);

</script>

</body>
</html>`);
});

// Default viewer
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
  console.log('T-Corp Camera Gateway v4.2.0');

  console.log(`Port: ${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL}`);
  console.log(`FFmpeg: ${ffmpegPath}`);

  console.log(`Input target: 640x480 @ ${CAMERA_FPS} FPS`);

  console.log(
    `HLS: ${HLS_TIME}s segments, playlist ${HLS_LIST_SIZE}`
  );

  console.log('==================================');
});

// --------------------------------------------------
// SHUTDOWN
// --------------------------------------------------

function shutdown(){

  console.log('Shutting down T-Corp Camera Gateway...');

  for(const cam of cameras.values()){
    stopEncoder(cam);
  }

  server.close(()=>{
    process.exit(0);
  });

  setTimeout(()=>{
    process.exit(0);
  },5000).unref();
}

process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
