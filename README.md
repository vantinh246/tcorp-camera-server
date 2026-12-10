# T-Corp Camera Gateway (prototype)

Node.js/Express gateway that accepts JPEG frames from ESP32 devices and uses FFmpeg to produce HLS.

## Render settings
- Build command: `npm install`
- Start command: `npm start`
- Instance: Free for prototype only

## Environment variables
- `CAMERA_API_KEY`: long random secret shared with the ESP32 firmware.
- `PUBLIC_BASE_URL`: Render service URL, e.g. `https://your-service.onrender.com`.
- `PORT`: supplied by Render automatically.

## Endpoints
- `GET /health`
- `POST /api/camera/:id/start` (Bearer API key)
- `POST /api/camera/:id/frame` (Bearer API key; raw JPEG body, `image/jpeg`)
- `POST /api/camera/:id/stop` (Bearer API key)
- `GET /api/camera/:id/status`
- `GET /hls/:id/index.m3u8`

Prototype limitations: Render Free can sleep and its filesystem is ephemeral. HLS output is temporary and this is not a 24/7 production streaming service. Protect the API key and do not expose camera streams publicly without access control.
