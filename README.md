# Fieldline football simulator

Fieldline uses a phone or laptop webcam to track a bright, soft football and estimate where it hits a flat target. The camera device also displays the impact map. The default target measures **80 × 51 inches**. Enter the actual width and height for your setup.

## Run

From this folder, run `npx serve .` and open <http://localhost:3000> in Chrome. Any static server that serves JavaScript modules with a JavaScript MIME type also works. The app has no build step or runtime package dependencies.

For Android, publish this folder at the root of a GitHub Pages site or project site and open its **HTTPS** URL in Chrome. All asset and worker URLs are relative. A plain HTTP LAN address on the phone cannot request camera access. Allow the browser to use the camera when prompted. Video processing runs on the device.

## Install on Justin’s Galaxy Z Fold7

1. In Chrome on the phone, open the [Android release](https://github.com/JustinWi/football-sim/releases/tag/android-latest) and download **Fieldline.apk** under **Assets**.
2. Open the download. If Android asks for permission, tap **Settings**, enable **Allow from this source** for Chrome under **Install unknown apps**, then return and tap **Install**.
3. Open **Fieldline → Camera → Enable camera** and allow camera access. Mount the phone in the orientation you’ll use, set the corners, and start Play. Use Samsung’s screen mirroring to cast the phone display as usual. By default, **Projector mode** fills the whole phone screen in landscape with the system bars hidden. Tap the target or press Back to exit.
4. A new GitHub-hosted build can have a different debug signature. If Android reports a signature conflict, export any throws you want to keep, uninstall Fieldline, and install the new APK. Uninstalling clears local calibration and settings.

### Cast to a TV (v1.7)

In **Projector mode**, tap **Cast** and pick the TV. With **Full screen** selected, the target fills the TV and the phone keeps running the camera and tracking hits. The first time you cast, tap **Set corners** again. Calibration depends on the screen shape. You can check the installed Android version at the bottom of **Settings**.

Builds with an empty receiver ID hide the Cast button. To enable it, register `https://justinwi.github.io/football-sim/cast/receiver.html` as a Custom Receiver in the Google Cast SDK console, then put its app ID in `fieldlineCastAppId` in `android/gradle.properties`.

**Picture only Cast** shows the target as a photo on TVs where Fieldline has not been set up, with about one second of lag. Full casting requires publishing the receiver or registering the TV’s serial number in the Cast SDK console. **Mirror screen** opens Android’s screen casting as a fallback.

### Calibration mode (v2.0)

In Android **Projector mode**, tap **Calibrate**. After each detection the screen shows “Throw N · X in” and the phone reads the distance aloud. Tap **OK** or wait six seconds to accept. Tap **Not a throw** or press volume-down to remove a phantom. For a missed throw, press volume-up or tap **Missed throw**, scrub back to impact, and tap the ball.

Drag a marker to its actual impact to correct that throw and fit later throws. **Reset fit** clears the corrections, as does saving new corners. Events and frame clips save automatically in `Download/Fieldline/calib-*`. To copy them to a computer, run `adb pull /sdcard/Download/Fieldline`.

### Camera and debug readings

- In **Camera** and **Calibrate**, look for sharp detail in the feed. The footer shows the native preview resolution.
- Rotate or unfold the phone. The image should stay upright, and a calibration tap should land on the feature you touched.
- After a detected throw, look for **240 fps throw** beside the speed when the decoded window measures at least 200 fps. **Play → Debug overlay** also shows the live rate.

Fieldline opens the fastest advertised rear camera and favors Main on a tie. It measures candidate configurations on that camera. At 120 or 240 fps it tries a dedicated preview first. If the preview is throttled, it can decode the recording stream into the live tracker. At 240 fps the recording paths keep about three seconds of H.264 in memory for a second pass over a detected throw. If the camera rejects the encoder or the throw has too few usable frames, the live estimate stays on screen.

| Reading | Meaning |
| --- | --- |
| fps live | Distinct camera buffers read back per second. In Play with tracking active, each delivered buffer runs through the Kotlin detector. |
| Settings → Camera diagnostics | Advertised sizes and ranges, preferred and chosen modes, sensor fps from capture timestamps, and fps delivered to the analysis pipeline. Inactive cameras retain their last reading for the session. |
| Exposure and ISO | Sensor-reported exposure duration and gain. **1.00 ms** is 1/1000 s. Auto exposure uses the chosen AE range. A fixed range limits the exposure to one frame period. For a shorter shutter on a regular camera with manual sensor controls, choose **Settings → Camera exposure → Manual** and set **Exposure (µs)**. Camera2 constrained high-speed sessions enforce auto exposure. A dash means the driver has yet to report the value. |
| Brightness / contrast | Average target brightness and color difference from the sampled ball. Set four corners to restrict the reading to the wall. |

**Review throws** and **Missed throw** use the same controls as the web app. During tracking the phone keeps about two seconds of downscaled pixels in memory. A mark saves up to 1.5 seconds before and one second after the impact or tap in app-private temporary storage. Review encodes the requested frame as JPEG. **Export throws** saves the session ZIP to **Downloads**. Export before closing the app to keep a session.

### Build the Android app

From `android/` run `sh gradlew testDebugUnitTest assembleDebug` (Windows: `.\gradlew.bat testDebugUnitTest assembleDebug`) with JDK 21, Android SDK platform 37, and Node 24. The first build downloads Gradle and Android build dependencies. Gradle bundles the five web assets from the repository root and generates Kotlin test inputs and expected results using `vision.js`. The APK is `app/build/outputs/apk/debug/app-debug.apk`. The Android workflow runs the web and Kotlin tests before replacing the release APK on qualifying pushes to main.

## Set up a throw

1. Mount the phone behind or beside the thrower with all four target corners visible. Keep the camera fixed and use even lighting. For the intended setup the thrower stands about 8–9 ft from the wall.
2. In **Camera**, choose **Enable camera**. The default requests the rear camera. Use **Camera source** to switch lenses or select a laptop webcam. If needed, choose **Pick ball color** and tap a brightly colored part of the ball in the live image. The × button clears the sample.
3. Enter the measured width and height under **Settings**, or use **Edit** in Target area. Use the dimensions of the surface you intend to hit.
4. In **Calibrate**, tap the top-left, top-right, bottom-right and bottom-left corners in that order. Drag a marker to adjust it. **Save calibration** starts Play. Calibration is saved locally per camera ID and feed aspect ratio. Recalibrate after moving or zooming the camera, or after changing the target boundaries. Browsers that withhold the camera ID can use calibration for the current session.
5. In **Play**, allow a moment for the empty scene to initialize. Throw one ball at a time. The camera view outlines the calibrated surface. The map flashes on impact and numbers the last ten hits. X is positive to the right, Y is positive upward, and distance is measured from the bullseye, all in inches. Debug overlay shows the selected motion blob, its recent track and the most recent estimated impact in the camera image. Play requests a screen wake lock while tracking on supported devices.

Settings, the optional hue and saved calibrations live in this browser’s local storage. Hit history is session-only. Changing cameras, recalibrating or changing target dimensions clears the history.

**Fix a throw.** Tap a marker on the projected target or the Play map. Choose **Not a throw** to exclude a false detection, or **Move** and tap where the ball hit. After three moved throws, the verdict line reports whether the detections are close or the errors suggest a shift, a scale mismatch, or a camera-angle issue. The exported session includes the corrections and verdict.

## Detection settings

| Setting | Default | Effect |
| --- | --- | --- |
| Width / height | 80 / 51 in | Sets the map proportions and converts normalized impact positions to inches. |
| Projector fill | Full screen | In Calibrate, choose 16:9 or 4:3 to letterbox the projected frame. |
| Motion threshold | 32 | Minimum change in any RGB channel (0–255) from the running background. Raise it if sensor noise triggers detections. |
| Background blend | 0.035 | Fraction of the current frame mixed into the background per processed frame. Higher values adapt faster. |
| Min. / max. area | 0.03% / 5.5% | Allowed connected-blob area as a percentage of the calibrated target’s camera pixels. |
| Min. / max. elongation | 1 / 4 | Allowed ratio of the blob’s major to minor spread, accounting for its orientation. |
| Hue tolerance | 24° | Maximum distance around the color wheel from a sampled hue. Applies when a color is set. |
| Hit cooldown | 1.5 s | Minimum interval between accepted hits. Tracking also latches a hit until the current track ends. |

After changing the fill or folding or unfolding the phone, set the corners again and re-measure the projected frame’s Width and Height.

## How impact is estimated

The app schedules work with `requestVideoFrameCallback` where available. A module worker handles background subtraction, optional hue filtering, connected components and track updates. Frames are analyzed at up to 320 pixels on the longest edge. Only one frame is in flight. Chrome can transfer video frames directly to the worker. A compatibility path sends downscaled pixels.

If more than 15% of the target changes at once or a frame contains more than three ball-sized blobs, the tracker ignores the frame and ends the current track. A pixel counts as moving only when it leaves the range its own frame-to-frame flicker already covers, and a hit needs a steady straight run of at least 25 ms arriving at the impact point. A reversal or sharp drop in image velocity marks the end of the incoming movement. When a moving track disappears for over 150 ms, its last visible position supplies the estimate. A four-point homography maps that camera position to the flat target.

A single webcam cannot measure contact depth. A catch, occlusion, shadow or change of direction in front of the wall can resemble a hit. Short or head-on trajectories can produce too little visible motion, and fast throws can pass between frames. An oblique view with a clear line of sight, a bright ball, and a plain, stationary background generally helps. The center of a blurred blob can differ from the physical contact point. Accuracy and frame timing depend on the camera, lighting and device.

## Test

With Node 24, run `node --test test/`. The suite covers perspective mapping, inch coordinates, noisy ellipse detection, motion and hue filtering, reversal, slowdown, disappearance and cooldown.
