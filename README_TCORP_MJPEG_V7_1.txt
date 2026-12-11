T-CORP CAMERA V7.1 - HARDWARE JPEG + DIRECT MJPEG + BLYNK HTML WIDGET

FPS OPTIMIZATION
- OV2640 outputs JPEG directly (no RGB565 software JPEG conversion).
- Default resolution: QVGA 320x240.
- OV2640 JPEG quality: 16 (driver scale 10..63; lower means higher quality).
- Camera frame buffers: 2 in PSRAM; grab latest frame.
- Cloud upload interval target: 100 ms (10 FPS). Actual FPS depends on capture,
  Wi-Fi upload time, Render response time, and JPEG size.
- Start at QVGA. If stable, change currentFrameSize to FRAMESIZE_VGA and test.
  At VGA, expect a lower FPS than QVGA.

RENDER DEPLOY
1. Replace server.js and package.json in the existing Render service.
2. Keep CAMERA_API_KEY and PUBLIC_BASE_URL environment variables unchanged.
3. Deploy and check:
   https://tcorp-camera-server.onrender.com/health
   Expected version: 5.0.0-live-mjpeg
4. Status API now includes CORS headers for Blynk HTML Widget cross-origin fetch.

FIRMWARE
1. Open ESP32_S3_CAM_TCORP_RENDER_V7_1_MJPEG_FAST.ino.
2. Set BLYNK_AUTH_TOKEN and CAMERA_API_KEY.
3. Keep CAMERA_ID = TCORP_CAM_01.
4. Flash ESP32-S3-CAM N16R8. Open Serial Monitor at 115200 baud.
5. Watch [PERF] capture+JPEG and [CLOUD] HTTP 202 logs.

BLYNK HTML WIDGET
The supplied HTML file is a self-contained viewer. It uses the fixed Render URL
and camera ID, so it does NOT need a Blynk datastream assignment.

Blynk Console (recommended from PC):
1. Open Developer Zone -> Templates -> ESP32 CAMERA.
2. Open the HTML Widget editor / Widget Library (or add HTML Widget to dashboard).
3. Create a widget and open its Code tab.
4. Open BLYNK_TCORP_MJPEG_WIDGET.html in a text editor; copy the entire file.
5. Paste the complete HTML into the Blynk Code editor and Save.
6. Use Preview/Testing. External requests must be permitted; the widget fetches
   the Render status endpoint and loads the MJPEG image from Render.
7. Add HTML Widget to the Mobile Dashboard and select the saved widget from
   Widget Library. Resize it to near full width and at least 250-350 px height.

Blynk mobile app:
1. Update Blynk IoT app and enable Developer Mode.
2. Open the ESP32 CAMERA template's Mobile Dashboard, tap +, choose HTML Widget.
3. In widget settings choose the saved widget from Widget Library, or choose
   the .html file from the phone's file picker if offered by your app version.
4. Save/apply the template and open the device dashboard.

No V1 datastream is required by this particular HTML file. V1 may still be used
by firmware to publish the MJPEG URL as a text value, but the widget does not read it.
Existing V0, V2, V3, V4, V5 firmware telemetry/control remains available to
normal Blynk widgets. Configure those widgets separately as usual.

URLS
Dashboard: https://tcorp-camera-server.onrender.com/viewer/TCORP_CAM_01
MJPEG:     https://tcorp-camera-server.onrender.com/mjpeg/TCORP_CAM_01
Status:    https://tcorp-camera-server.onrender.com/api/camera/TCORP_CAM_01/status
Health:    https://tcorp-camera-server.onrender.com/health

TESTING
- Confirm /health reports 5.0.0-live-mjpeg.
- Confirm status API reports online=true and fps above 0 after camera starts.
- Confirm Serial Monitor shows HTTP 202.
- Increase quality/resolution only after QVGA is stable.

NOTE
Static review only. Compile in Arduino IDE and test on the actual ESP32-S3-CAM.
Actual FPS cannot be guaranteed without measuring the user's Wi-Fi and Render path.
