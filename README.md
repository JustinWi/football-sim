# Fieldline football simulator

Fieldline uses a phone or laptop webcam to track a bright, soft football and estimate where it hits a flat target. The camera device also displays the impact map. The default target measures **80 × 51 inches**. Enter the actual width and height for your setup.

## Run

From this folder, run `npx serve .` and open <http://localhost:3000> in Chrome. Any static server that serves JavaScript modules with a JavaScript MIME type also works. The app has no build step or runtime package dependencies.

For Android, publish this folder at the root of a GitHub Pages site or project site and open its **HTTPS** URL in Chrome. All asset and worker URLs are relative. A plain HTTP LAN address on the phone cannot request camera access. Allow the browser to use the camera when prompted. Video processing runs on the device.

## Install on Justin’s Galaxy Z Fold7

1. In Chrome on the phone, open the [Android release](https://github.com/JustinWi/football-sim/releases/tag/android-latest) and download **Fieldline.apk** under **Assets**.
2. Open the download. If Android asks for permission, tap **Settings**, enable **Allow from this source** for Chrome under **Install unknown apps**, then return and tap **Install**.
3. Open **Fieldline → Camera → Enable camera** and allow camera access. The Camera panel shows the negotiated mode and measured transfer rate. Mount the phone in the orientation you’ll use, set the corners, and start Play. Use Samsung’s screen mirroring to cast the phone display as usual. **Projector mode** fills the mirrored display with the target.
4. A new GitHub-hosted build can have a different debug signature. If Android reports a signature conflict, export any throws you want to keep, uninstall Fieldline, and install the new APK. Uninstalling clears local calibration and settings.

### Camera and debug readings

The app probes Camera2 for fixed 240 fps, then 120 fps, then the highest available regular mode (typically 60 or 30 fps). A short transfer check during setup lets it try the next mode if a high-speed surface opens but delivers too slowly. Both session types use one SurfaceTexture and the same OpenGL downscale so preview, calibration, detection and review use the same upright image. The screen stays awake. Flip to **Play → Debug overlay** to see the numbers alongside the track.

| Reading | Meaning |
| --- | --- |
| High-speed / Regular and fps | Camera2 session type and requested frame-rate range for this camera. |
| Measured fps | Distinct camera buffers read back per second. In Play with tracking active, each delivered buffer runs through the Kotlin detector. The preview and Chromecast refresh independently. |
| Exposure and ISO | Sensor-reported exposure duration and gain. **1.00 ms** is 1/1000 s. Adjust **Settings → Exposure (µs)** for regular cameras with manual sensor controls. Fieldline meters the scene, then raises ISO as needed within the sensor limits. Camera2 constrained high-speed sessions enforce auto exposure. A dash means the driver has yet to report the value. |
| Dropped | Camera frame numbers skipped between delivered buffers since opening this mode. **≈** marks an estimate from timestamp gaps when the driver’s capture and texture timestamps cannot be matched. |
| Brightness / contrast | Average target brightness and color difference from the sampled ball. Set four corners to restrict the reading to the wall. |

**Review throws** and **Missed throw** use the same controls as the web app. During tracking the phone keeps about two seconds of downscaled pixels in memory. A mark saves up to 1.5 seconds before and one second after the impact or tap in app-private temporary storage. Review encodes the requested frame as JPEG. **Export throws** saves the session ZIP to **Downloads**. Export before closing the app to keep a session.

### Build the Android app

From `android/` run `sh gradlew testDebugUnitTest assembleDebug` (Windows: `.\gradlew.bat testDebugUnitTest assembleDebug`) with JDK 21, Android SDK platform 37, and Node 24. The first build downloads Gradle and Android build dependencies. Gradle bundles the four web assets from the repository root and generates Kotlin test inputs and expected results using `vision.js`. The APK is `app/build/outputs/apk/debug/app-debug.apk`. The Android workflow runs the web and Kotlin tests before replacing the release APK on qualifying pushes to main.

## Set up a throw

1. Mount the phone behind or beside the thrower with all four target corners visible. Keep the camera fixed and use even lighting. For the intended setup the thrower stands about 8–9 ft from the wall.
2. In **Camera**, choose **Enable camera**. The default requests the rear camera. Use **Camera source** to switch lenses or select a laptop webcam. If needed, choose **Pick ball color** and tap a brightly colored part of the ball in the live image. The × button clears the sample.
3. Enter the measured width and height under **Settings**, or use **Edit** in Target area. Use the dimensions of the surface you intend to hit.
4. In **Calibrate**, tap the top-left, top-right, bottom-right and bottom-left corners in that order. Drag a marker to adjust it. **Save calibration** starts Play. Calibration is saved locally per camera ID and feed aspect ratio. Recalibrate after moving or zooming the camera, or after changing the target boundaries. Browsers that withhold the camera ID can use calibration for the current session.
5. In **Play**, allow a moment for the empty scene to initialize. Throw one ball at a time. The camera view outlines the calibrated surface. The map flashes on impact and numbers the last ten hits. X is positive to the right, Y is positive upward, and distance is measured from the bullseye, all in inches. Debug overlay shows the selected motion blob, its recent track and the most recent estimated impact in the camera image. Play requests a screen wake lock while tracking on supported devices.

Settings, the optional hue and saved calibrations live in this browser’s local storage. Hit history is session-only. Changing cameras, recalibrating or changing target dimensions clears the history.

## Detection settings

| Setting | Default | Effect |
| --- | --- | --- |
| Width / height | 80 / 51 in | Sets the map proportions and converts normalized impact positions to inches. |
| Motion threshold | 32 | Minimum change in any RGB channel (0–255) from the running background. Raise it if sensor noise triggers detections. |
| Background blend | 0.035 | Fraction of the current frame mixed into the background per processed frame. Higher values adapt faster. |
| Min. / max. area | 0.03% / 5.5% | Allowed connected-blob area as a percentage of the calibrated target’s camera pixels. |
| Min. / max. elongation | 1 / 4 | Allowed ratio of the blob’s major to minor spread, accounting for its orientation. |
| Hue tolerance | 24° | Maximum distance around the color wheel from a sampled hue. Applies when a color is set. |
| Hit cooldown | 1.5 s | Minimum interval between accepted hits. Tracking also latches a hit until the current track ends. |

## How impact is estimated

The app schedules work with `requestVideoFrameCallback` where available. A module worker handles background subtraction, optional hue filtering, connected components and track updates. Frames are analyzed at up to 320 pixels on the longest edge. Only one frame is in flight. Chrome can transfer video frames directly to the worker. A compatibility path sends downscaled pixels.

A reversal or sharp drop in image velocity marks the end of the incoming movement. When a moving track disappears for over 150 ms, its last visible position supplies the estimate. A four-point homography maps that camera position to the flat target.

A single webcam cannot measure contact depth. A catch, occlusion, shadow or change of direction in front of the wall can resemble a hit. Short or head-on trajectories can produce too little visible motion, and fast throws can pass between frames. An oblique view with a clear line of sight, a bright ball, and a plain, stationary background generally helps. The center of a blurred blob can differ from the physical contact point. Accuracy and frame timing depend on the camera, lighting and device.

## Test

With Node 24, run `node --test test/`. The suite covers perspective mapping, inch coordinates, noisy ellipse detection, motion and hue filtering, reversal, slowdown, disappearance and cooldown.
