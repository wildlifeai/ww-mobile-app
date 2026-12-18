# Capture Picture

#### File: Capture-Picture.md
#### Author: Claude (Fable 5.1), reviewed by Victor Anton
#### 3 September 2026

The Engineer Console flow that takes one picture with the connected WW500 and shows it. This
page is how it behaves now; how it got here is in the
[capture flash and keep-awake thread](../development%20reports/2026-09-03_capture-flash-and-keep-awake/README.md).

## What is on the screen

| Part | Code |
|---|---|
| Camera mode: Colour or Black & White, one per firmware slot (the hi-res colour mode went with the firmware's op32 in September 2026) | [`CameraModeSelector`](../../src/components/device/CameraModeSelector.tsx), [`useCameraSwitch`](../../src/hooks/useCameraSwitch.ts) |
| Flash: Off, White, IR (op13) and brightness (op9) | [`FlashSelector`](../../src/components/device/FlashSelector.tsx) |
| Capture Image, the step list for the latest run, the picture, a gallery | [`CapturePictureSection`](../../src/screens/Devices/components/CapturePictureSection.tsx), [`CaptureSteps`](../../src/screens/Devices/components/CaptureSteps.tsx) |
| The screen's own logic: settings, hold, step state | [`useCapturePicture`](../../src/screens/Devices/hooks/useCapturePicture.ts), [`useCaptureSteps`](../../src/screens/Devices/hooks/useCaptureSteps.ts), [`captureSteps.ts`](../../src/utils/captureSteps.ts) |
| The capture itself, shared with the deployment camera view and the Light Sensor screen | [`useCapturePreview`](../../src/hooks/useCapturePreview.ts) |
| Holding the device awake | [`keepAwake.ts`](../../src/ble/session/keepAwake.ts) |
| Holding the flash armed | [`flashHold.ts`](../../src/ble/session/flashHold.ts) |

## One capture, in order

1. Read the op array (cached per wake). Write op9 and op13 only if they differ from the chosen
   values. The flash is already armed by the visit's op34 hold, taken when the screen opened
   (see the flash section). Write 0 to op7 and op11 when either is on, so the camera's own
   time-lapse or motion photos cannot take the moment of this one; the values go back after
   step 4, or after a failure, and a link dropped first leaves them owed to the scanner's next
   connection (`capturePause`, #684).
2. Wait for the device to sleep, when step 1 or anything earlier wrote a setting the device has
   not woken with yet (`sleepState.appliedSinceWrite`). The firmware applies the flash LED,
   brightness and camera settings when it wakes, so the capture's wake is what makes a changed
   setting real, and the motion detector is programmed on the way into this sleep. With nothing
   owed the capture goes at once.
3. `AI capture 1 500`. The device wakes, takes the frame (about 50 ms), runs its light check,
   writes the file and announces `Captured 1 images. Last is X.JPG`.
4. `AI txfile X.JPG` straight away. Under the hold the device is still awake and its Save State
   is 3 s away, so nothing races the file handle. Without a hold the flow waits for a sleep here,
   unless op8 already keeps the device awake 2 s or more, as a deployed project's does.
5. Packets arrive at the connection interval's rate and are reassembled and saved; the step list
   counts down. On Android the app asks for the fast interval before the capture and again on
   the camera's reply to `txfile`, and gives it back when the transfer ends; why twice is in
   [`connectionPriority.ts`](../../src/ble/protocol/connectionPriority.ts). The Focus Test and
   the Device Check hold it for their whole run instead (`holdFastInterval`), because the camera
   asks for its 195 ms interval after every download and every command after it slows down.

Measured on the bench on 10 October 2026 with WILD-DJZQ, BLE 0.30.57, a Pixel 7 and photos of
19 to 23 KB:

| What was measured | Result |
|---|---|
| Transfer at 15 ms, the interval the app asks for | 2.0 to 2.3 s, about 9.7 KB/s |
| Transfer at 30 ms, what Android gives the camera's own request when the app asks nothing | 3.2 to 3.8 s, 5.1 to 6.1 KB/s |
| Tap to picture, settings unchanged, camera asleep at the tap | 3.9 s |
| Tap to picture when the op array had to be read from the camera first (a wake, then a wait for sleep) | 8.5 s |

Until BLE 0.30.55 the nRF printed every packet to its console and the transfer ran at about
1.1 KB/s whatever the link ([ww-hardware #34](https://github.com/wildlifeai/ww-hardware/issues/34)).

## The hold

While the screen is open the device's inactivity timeout (op8) is raised to 3 s and put back on
exit. If the link dropped first, the original is kept on disk and put back the next time this
screen takes a hold on that device; nothing is written at connect time, because connecting and
the Engineer Console must change nothing on the device (the exceptions are two scanner writes,
[listed in 05](../onboarding/05-DEVICE-FLOWS.md#motion-detection-and-time-lapse-put-back-on-connection)). op8 is a
field setting written to CONFIG.TXT, so the restore matters.

3 s is deliberate. It covers the gap between `Captured` and `txfile` (under a second). Longer
holds delay everything the firmware applies at wake: a 20 s hold, tried first, kept a camera
switch from ever resetting while the app polled for it and would have kept a changed flash
from reaching the next capture. op8 itself is read at wake, so a write only changes the next
awake window.

## The flash

op13 only chooses the LED. Whether it fires on a capture is `ledFlashIsActive()` in the
firmware: op13 non-zero **and** the flash mode's own arming test. Since firmware `d9d9d253`
(5 July 2026) that test was the device's last light verdict in op25, which the check after every
capture rewrites, so in a lit room nothing selected in the app would flash. The `ae_review`
build replaced it with op34 `FLASH_MODE`: 0 off, 1 AE (the old behaviour, and what the firmware
ships), 2 always on, 3 time of day. The full chain, the history and the three console commands
that isolate a non-firing flash are in [Light-Sensor.md](Light-Sensor.md), "How the decision
reaches the flash LED".

**The screen holds the flash armed for the visit.** Opening it writes op34 = 2 and closing it
writes the previous mode back, through [`flashHold.ts`](../../src/ble/session/flashHold.ts),
the same shape as the op8 keep-awake hold: the original is kept in memory and on disk, so a
dropped link or a killed app restores it on the next visit rather than leaving a camera
flashing every capture in the field. A chosen flash therefore fires on every picture here,
whatever the light, which is what "flash this picture" means on a bench screen.

Firmware without op34 keeps the old path: no hold is taken and the screen forces op25 = 1 for
that picture, as it always did. The device decides which applies by how many parameters it
reports.

## Changing camera

`AI switchslot` flips the boot slot and the device resets on its way into its next sleep. The app
sends nothing until the Sleep signal arrives (budget 30 s, enough for a stale timer), then waits
for the Wake the reboot sends (15 s), then asks `slots` once. Polling before the sleep only
postpones the reset, because every command restarts the inactivity timer. About 9 s end to end.

If no Sleep comes at all, the device is usually stuck awake by a firmware race (an inactivity
event landing while the IF task is transmitting a reply); the polls then report `Active slot 0
running 'RP3'`, selector switched but the image not, and the only way out is a power cycle. Seen
once on 3 September 2026; see the thread's open items.

## The step list

Four steps, ticked on the device's own lines: flash settings, taking the picture (its detail
covers the wait for sleep), light check (with the verdict), transferring (with size and seconds
left, at a nominal 6 KB/s, the 30 ms rate, until 2 KB have arrived and at the measured rate
after). No new command is sent for any of it.

The list stays on screen once the run ends, done or failed, until the next capture starts: the
file name, the verdict and the transfer's size and time, or the failed step's reason, stay
readable. A failed capture or transfer also raises the `Capture failed` alert.

## Leaving the screen

Back stops the run at its next step: after the op read, after the wait for sleep, and before
`txfile`. Nothing is sent for a screen nobody is looking at, and the hold is released as before.
A transfer already streaming runs to its end, because the only way to stop it would be to send a
command, and a command sent into the stream is exactly what must not happen: the nRF forwards it
to the Himax at once, restarts its binary packet counter, and answers it only after the file has
finished. So the transport holds every command from `N bytes in` to the reassembler's finish
(`bleTransport.isStreaming`; a stream that goes quiet releases the queue after 10 s). A picture
from a transfer this screen did not start stays in the cache and is not shown.

Found on the bench on 3 September 2026: Back pressed while the flow was waiting for sleep, the
capture and its `txfile` went out 4 and 8 s later, a re-entry's `slots` landed mid-stream and was
answered 14 s late with `AI processor not responding` on the way, the reassembler counted 412
phantom gaps from two counter restarts, and the picture appeared on the new visit.

## Known limits

- Screen entry used to send four `AI getop -1` within a second, one per hook. The op cache now
  shares a fetch in flight (`opCache.fetchOnce`), so entry sends one; the hooks still each ask.
- Progress and time-remaining are computed three ways across the screens that capture
  (`captureProgress`, the Light Sensor screen's own estimate, `captureSteps`). `captureSteps` is
  the one with tests and should absorb the others.
- A transfer can end three ways (the reassembler's 3 s watchdog, the 30 s inactivity timer, the
  grace after `Finished sending`), spread over an EventEmitter3 the codebase guide already calls
  legacy.
