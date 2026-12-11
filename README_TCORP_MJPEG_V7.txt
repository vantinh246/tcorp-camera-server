T-CORP CAMERA V7.0 - DIRECT MJPEG + BLYNK HTML WIDGET

FILES
1) server.js
   Replace the current backend entry file in the existing Render project.
2) package.json
   Replace package.json (or ensure start script is `node server.js` and express is installed).
3) ESP32_S3_CAM_TCORP_RENDER_V7_0_MJPEG.ino
   Open in Arduino IDE and set BLYNK_AUTH_TOKEN and CAMERA_API_KEY.
4) BLYNK_TCORP_MJPEG_WIDGET.html
   Upload this file as an HTML Widget in the Blynk template/mobile dashboard.

RENDER ENVIRONMENT
CAMERA_API_KEY = same secret used in the ESP32 firmware
PUBLIC_BASE_URL = https://tcorp-camera-server.onrender.com
PORT = provided automatically by Render; do not hardcode it

The new backend does not use FFmpeg, HLS, .m3u8 or .ts files. It accepts each
JPEG at POST /api/camera/TCORP_CAM_01/frame and immediately fans it out through
GET /mjpeg/TCORP_CAM_01. It stores only the latest JPEG frame in memory and
skips frames for slow viewers instead of queueing old frames.

URLS
Dashboard: https://tcorp-camera-server.onrender.com/viewer/TCORP_CAM_01
MJPEG:     https://tcorp-camera-server.onrender.com/mjpeg/TCORP_CAM_01
Status:    https://tcorp-camera-server.onrender.com/api/camera/TCORP_CAM_01/status
Health:    https://tcorp-camera-server.onrender.com/health

BLYNK MOBILE SETUP
- Update the Blynk IoT app so HTML Widget is available.
- In the ESP32 CAMERA template's Mobile Dashboard, add an HTML Widget.
- Upload/select BLYNK_TCORP_MJPEG_WIDGET.html as the widget file.
- Assign V1 (String) if the editor requires a datastream; V1 reports the MJPEG URL.
- Keep V0 online, V2 local IP, V3 Wi-Fi RSSI, V4 Wi-Fi reset push button, V5 FPS.
- Remove the old Video Stream widget from V1: the standard Blynk Video Stream
  widget expects M3U8/MP4 and cannot render multipart MJPEG directly.

FIRMWARE SETTINGS
- Keep CAMERA_ID = TCORP_CAM_01.
- Paste the same CAMERA_API_KEY configured in Render.
- Paste the device Blynk Auth Token into BLYNK_AUTH_TOKEN.
- Existing Wi-Fi provisioning, saved Wi-Fi, local MJPEG port 81, camera GPIO,
  status pins and V4 Wi-Fi reset behavior are retained from V6.0.

TEST
1) Deploy Render backend and wait for deploy to finish.
2) Open /health. It should report version 5.0.0-live-mjpeg.
3) Flash the V7.0 firmware.
4) Serial Monitor should show HTTP 202 for accepted JPEG frames.
5) Open the Dashboard URL; check FPS, frame age and viewer count.
6) Open Blynk mobile dashboard and test the HTML Widget.

NOTE
The firmware and backend were statically reviewed; this environment does not
have Arduino CLI/Arduino IDE or the user's Render/Blynk account, so an actual
hardware compile, cloud deployment and phone-app playback test remain to be done.
