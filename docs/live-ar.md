# Live tabletop AR in Slipway

Keep a Quick Look link for Safari, older builds and devices without world tracking.
In the top-level page, show a live button only when the handler exists.

```js
const ar = window.webkit?.messageHandlers?.slipwayAR
if (ar) {
  button.hidden = false
  button.onclick = () => ar.postMessage({widthMM: 1506})
  window.addEventListener('slipwayAROpened', () => {
    // Keep controls visible in the reduced viewport. Send again on edits.
    ar.postMessage({boxes: [[0, 185, 4.5, 1494, 370, 9, 0xf5d399]]})
  })
  window.addEventListener('slipwayARClosed', restorePage)
}
```

Each update replaces the full list of up to 2,000 boxes. Send center X, Y, Z,
then size along each axis in millimetres, then numeric RGB. Centers must be
within ±10,000 mm and sizes from 0.1 to 10,000 mm. The origin is the
midpoint of the rear edge. Positive axes run right, up and toward the front.
Throttle input to animation frames. Updates preserve the camera, anchor and offsets.

Start the camera and stand in front of the table. Aim the crosshair at a
clear spot inside the tabletop and tap **Set height**. Aim at the rear left
corner and tap **Mark left**, then aim at the rear right corner and tap
**Mark right**. You can also tap the corners directly. If you skip Set height,
the first corner needs a detected surface. The right corner always uses the
left corner’s height, even outside the area ARKit has mapped.

Expected widths from 100 to 10,000 mm are supported. A difference over 20 mm
warns without scaling. **Redo right** keeps the left marker and clears manual
adjustments. **Angle** pivots around the nominal left end in 0.1° steps.
Plus brings the right end toward you. Swipe the bar for millimetre nudges.
Lock hides adjustments. Reset clears height and placement while tracking
continues. Closing or navigating away ends the session.

For a device check, compare both ends with a ruler, change controls while locked,
walk around the table, reset and recalibrate. Check denied camera access and
Quick Look after closing. Millimetre increments describe virtual offsets only.

## Diagnosing a freeze

In the inbox, open Settings and choose Live AR report. Copy the report after
relaunching. It stays local until you share it. The bounded log records main
thread responsiveness, frame age, tracking state, placement steps, available
memory and app lifecycle events. It excludes camera images and page contents.
A different six-character process code indicates a new launch. MetricKit may
supply delayed app-wide hang or crash summaries, which need to be correlated
with the time of the AR session. Clear removes the saved log.

For a comparison, turn on Test with one box in Settings and reopen Live AR.
This keeps the camera and alignment path but substitutes a single backboard
for the design. Turn it off afterwards to restore normal rendering.

## Rendering and memory

Slipway groups boxes by color in one flat-shaded mesh. On iOS 18 and later
the mesh reserves space for 2,000 boxes once, then updates vertex data and
material ranges in place. iOS 17 rebuilds a single mesh. Grounding shadows
are disabled. During rapid changes the renderer takes the latest pending
design every 80 ms. The page should still throttle bridge messages.

The report shows available memory separately from the app's physical
footprint, both sampled in MiB. Compare readings before placement, after
placement and during edits. A warning followed by a new process code suggests
memory pressure. Only a termination report can confirm why the process ended.
