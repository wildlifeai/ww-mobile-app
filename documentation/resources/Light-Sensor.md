# Light sensor: the AE registers and what to make of them

#### File: Light-Sensor.md
#### Author: Claude (Opus 5), reviewed by Victor Anton
#### 2 September 2026, revised the same day for the register-first flow

What the WW500's light sensor actually measures, what the app can read, how the app scores
it, and the traps in between. For the working history behind these decisions see
[`development reports/`](../development%20reports/); this file describes how it behaves now.

## What the sensor actually is

There is no light sensor. The HM0360's **auto-exposure registers** are the sensor. Five of
them are read after every capture and every light check:

| Register | Range | What it measures |
|---|---|---|
| AE Mean | 0-255 | Average scene brightness, the sensor's own number |
| Analog gain | 0-7 | Pre-ADC amplification. Higher means darker |
| Digital gain | 0-255 | Post-ADC amplification. Higher means darker |
| Integration time | lines | Exposure duration. Higher means darker |
| AE converged | Y/N | Whether the AE loop has settled |

The firmware turns these into one boolean, dark or bright, which drives the AE flash and
automatic camera switching. **The app does not depend on that boolean.** It reads the
registers and scores them itself, for reasons that follow.

## Two algorithms in the firmware, chosen at compile time

`lightSensor.c` carries both, selected by `#define AE_DECISION_GAIN_BASED`:

| | Mean-based (the original) | Gain-based (the default since September 2026) |
|---|---|---|
| Rule | Dark when the mean of 16 frames is below `op23` | Dark when AE has not converged, or analog gain is above 2 |
| Uses op23 | Yes | **No**. Tuning op23 does nothing |
| Hysteresis | `AE_HYSTERESIS`, 12 as shipped, 0 on the review branch (Seeed#204) | None |
| Sampling | 16 frames, 120 ms apart, about 2 s | One register read after a 500 ms settle |
| Evidence | 96.7% of 303 frames scored right at mean < 56 | 99.7% at analog gain > 2 |

Both come from the roadmap analysis in the Seeed repo (`_Documentation/AE_Light_Sensor_Roadmap.md`).
The app cannot see which one a device is running, and cannot change it. That is why the
app scores the registers by both rules and shows them side by side: the comparison happens
on identical inputs, with no reflash.

The app's rules live in [`src/utils/lightSensorRules.ts`](../../src/utils/lightSensorRules.ts)
and mirror the firmware's, with one omission: the mean-based firmware also forces DARK when
both gains sit at their ceiling. The ceilings are sensor registers the app never reads, so
that clause is not reproduced. In practice a railed frame scores dark on the mean anyway.

## The operational parameters

| OP | Name | Meaning |
|---|---|---|
| 13 | `FLASH_LED` | 0 off, 1 visible, 2 IR. Non-zero makes the light check run on captures. **The LED has to suit the active camera**, see below |
| 23 | `AE_DARK_THRESHOLD` | Mean-rule threshold. Ships at 65. **Ignored by the gain-based algorithm** |
| 24 | `AE_CHECK_INTERVAL` | Minutes between periodic checks while asleep. 0 disables. A deployment writes 30 for a light-sensor flash project and 0 for every other mode (18 December 2026) |
| 25 | `AE_FLASH_STATE` | The last decision. **Runtime state, not a setting** |
| 26 | `SLOT_SWITCH` | 1 = switch camera image automatically on the decision. **0 by default since #304, 1 for a light-sensor IR project on a camera with both images** |

> [!IMPORTANT]
> **Since 18 December 2026 a light-sensor project also gets the periodic check, every 30
> minutes.** The firmware arms the night IR for motion frames only after a DARK check, and
> checks only after a photo or on this timer. With the timer off, a quiet camera at dusk keeps
> its BRIGHT verdict, its motion sensor stays unlit, nothing triggers and no check ever follows.
> The interval is `LIGHT_CHECK_INTERVAL_MINUTES` in `projectFlash.ts`, written by `flashUpdates`.
>
> **A deployed camera runs no light check unless its project asks for one.** Since #304 the
> app's `FACTORY_DEFAULTS` hold op26 = 0 and op24 = 0, and every deployment diff-writes them,
> so `lightSensor_isRequired()` is false unless the project's flash mode is 1 (AE). Automatic
> day and night switching was on for practically every device before that, and each switch is a
> reboot into the other firmware image at the next sleep: with the gain-based rule carrying no
> hysteresis (Seeed#204), marginal light made cameras oscillate for a whole dusk.
>
> Since 15 December 2026 the day and night choice is carried by the flash columns. A project
> whose flash is the light sensor with the IR LED gets op26 = 1 and op24 = 30, written after the
> reset, on a camera whose `AI slots` shows one HM0360 and one RP3 image and whose AI firmware
> carries the switching guards of Seeed issue 326 (two agreeing decisions before a switch, op25
> aligned to the running image, no IR flash from the RP3). Other builds know op26 but switch on a
> single reading, and can be newer, so a date does not tell. The app recognises the guards in two
> ways: the build is one of `DAY_NIGHT_AI_BUILDS`, or its light check sends `level = N`, which came
> with the light level rule of Seeed PR 332 on top of the guards. For a build not listed, Start
> Monitoring runs one `AI light` before the reset to look for it. **A build that sends a level must
> carry the guards**, a contract with the Seeed repo. Every other camera keeps op26 = 0 and its
> image. The five-camera trial of 14 to 16 December 2026 is why: three
> colour cameras kept their image all night under an IR flash they cannot see, while the light
> decision itself changed state only at dusk and dawn. The rule is
> [`dayNightSwitch.ts`](../../src/utils/dayNightSwitch.ts), and the deployment log says when a
> project asks for switching and the camera cannot do it.

> [!WARNING]
> **op25 is stale far more often than it is wrong.** It only updates when the check runs,
> so with the flash off and auto-switch off it keeps whatever it last held, and the device
> will cheerfully report BRIGHT inside a dark box. Never read op25 to find out how bright
> it is now. Read a measurement you triggered.

### How the decision reaches the flash LED

op13 only chooses the LED. On every wake the firmware restores op25 into its `flashActive`
flag, and a capture lights the LED only when that flag is set; the check after the capture
then rewrites op25 for the next one. So a flash selected in the app fires on the next capture
only if the device's last decision was DARK, and in a lit room it never fires at all. There is
no "always flash" value in the app yet: the firmware's `ae_review` build (September 2026) adds
always-on and time-of-day modes as op34 `FLASH_MODE` with its window in op35 and op36.

Since #282 a deployment writes all four from the project. `projects.flash_mode` and
`projects.flash_led` (with `flash_window_start_minutes_utc` and `flash_window_minutes` for the
time-of-day window) are set on the website, sync to the app, and go to the device as op34,
op13, op35 and op36 after the reset. `lightSensor_isRequired()` in the firmware is true only
for mode 1 or op26 auto-switching, so in the other modes no light check follows a capture and
op25 stops moving: what this screen reads is then a record of the last check, not the gate.
This screen says so when it reads a mode other than 1.
When a flash does not fire, isolate it in three console commands before looking at the app:

| Command | Proves |
|---|---|
| `AI flash 50 500` | The white LED, its driver and the command path: lights it directly at 50% for 500 ms, ignoring op13 and op25 |
| `AI getop 34` | The gate on `ae_review` and later. 0 is off, 1 defers to the light verdict, 2 is always on |
| `AI getop 25` | The light verdict the AE mode uses. 0 means an AE-mode capture will not flash, whatever op13 says |
| `AI setop 34 2`, wait for `Sleep`, then `AI capture 1 500` | The capture path can fire it: this capture flashes whatever the light. On older firmware use `AI setop 25 1` instead |

Bench-proven on 3 September 2026; the record is in
[the capture flash thread](../development%20reports/2026-09-03_capture-flash-and-keep-awake/README.md).
The firmware side is `ledFlash.c` (`ledFlashSetFlashModeFromOpParam`, `ledFlashActivate`).

It was not always so. From November 2025 op13 chose the LED and every capture fired it for op12
milliseconds; from June 2026 op22 chose a mode (0 always on, 1 light-driven, more a time-of-day
window) and always-on was the default; firmware `d9d9d253` on 5 July 2026 removed the other modes
and made op13 light-driven only. The app's Off / White / IR selector was written for the earlier
meaning.

**How the bench screens arm it.** Capture Picture holds op34 at 2 (always on) for as long as it
is open, and the Motion Detection preview for each test that asks for a flash, and both write the
previous mode back on the way out, through [`flashHold.ts`](../../src/ble/session/flashHold.ts).
A flash chosen on those screens therefore fires whatever the room, which is what choosing it there means, and the project's mode
is back on the device before the next deployment. The hold is remembered on disk, so a dropped
link or a killed app restores it on the next visit. On firmware without op34 the older op25 = 1
write still applies, on Capture Picture only. The screens themselves are described in
[Capture-Picture.md](Capture-Picture.md).

The Light Sensor screen turns automatic switching (op26) off on entry, so a light check cannot
reboot the device into the other camera image in the middle of a session, **and puts the 1 it
found back when the screen closes**. Only a device found at 1 is turned off, so 1 is what goes
back: a deployment may have turned switching on, and a visit here must not end it. From #304
until 15 December 2026 it wrote `FACTORY_DEFAULTS`' 0 instead, which was harmless while no
deployment wrote 1. Before 5 September 2026 the screen put nothing back at all.

The same screen can set op34 directly, which is the honest way to answer "why is the flash not
firing" at the bench. That write goes straight through rather than being held and restored the
way Capture Picture holds it: changing the mode is the point of the control, and a deployment
writes the project's mode over it.

Only Start Monitoring turns automatic switching on, and only for a light-sensor IR project on a
camera holding both images. Connecting runs no reset (#268), and the deployment's reset writes
the `FACTORY_DEFAULTS` value, 0, before the configuration decides.

## The flash LED and the camera have to agree

The RP3 colour camera has an **IR-cut filter**, so it cannot see the IR LED at all. An IR
flash in front of it fires, drains the battery and produces black night frames. The HM0360
is mono and sees IR, which is what it is there for. White light works on both, but it is
what the colour camera is for and it is more likely to disturb wildlife.

| Project `flash_led` | Camera in the active slot | Result |
|---|---|---|
| `ir` | HM0360, black & white | Correct |
| `ir` | RP3, colour | **Broken.** Invisible to the sensor, black frames, wasted battery |
| `white` | RP3, colour | Correct |
| `white` | HM0360, black & white | Works, but wasteful |

With automatic switching off, a deployment keeps the camera it started on for its whole life,
so the pairing is fixed at deployment time. With it on, a light-sensor IR flash is right on
either camera at the start: the device runs the black & white image whenever it is dark.

Start Monitoring reads `AI slots`, names the camera in the deployment log and **warns** on a
mismatch (#321), except for a light-sensor IR flash with switching on. The app never switches
the slot itself. The check itself is
[`flashCameraMatch.ts`](../../src/utils/flashCameraMatch.ts), a pure function, so the rule is
written once and tested.

## The two messages the device sends

Both arrive unprompted and are parsed by passive subscription rather than as command
responses. They arrive in this order.

**1. The decision line**, sent only when a light check ran. Its wording depends on the
algorithm compiled in:

```
AE light check: mean AE=77 (min 75, max 80, 16 frames) thr=65, AGain=0, conv=Y, gain railed = N -> BRIGHT
AE light check: AGain = 3, conv=N -> DARK (change)
```

Older firmware spelled the fields out (`threshold = 65`, `analog gain = 4`,
`converged = no`, `(changed)`). All three wordings parse.

**2. The raw AE registers**, sent after every capture and every light check, on every
firmware, whatever the algorithm:

```
HM0360 AE regs:
  Integration time = 284 lines
  Analog gain = 4
  Digital gain = 255
  AE Mean = 24
  AEConverged?: N
```

**The register block is the measurement.** A measurement is complete when it arrives; the
decision line is recorded beside it when the firmware sent one, as the device's opinion.

> [!IMPORTANT]
> **Only the verdict is required from the decision line.** `parseLightCheck` in
> [`src/ble/protocol/lightCheck.ts`](../../src/ble/protocol/lightCheck.ts) anchors on
> `AE light check:` and `-> DARK|BRIGHT`; every other field is optional and each label is
> matched in both its spelled-out and abbreviated form. A version that required the mean
> and threshold turned the September 2026 rewording into a 15 second timeout and a false
> "hardware problem" alert, on a device that had answered correctly. Do not make any field
> but the verdict required again.

Two timing caveats when comparing the block against the decision line. The block is one
frame, read just before the light check runs. Against the mean-based algorithm it will not
match the 16-frame mean; against the gain-based one it is one frame earlier than the frame
the decision used. And the digital gain decode was wrong before 28 August 2026
(`0xfa >> 6` became `0xfc >> 2`), so that column in older exports is not comparable.

The `[LS]` prefix in serial logs is for humans and is not part of what the app receives.

## Measuring on demand

`AI light` runs a throwaway single-frame AE check. No image file, no flash, about a
second, and no file transfer, against roughly 13 to 50 seconds for a capture.

> [!WARNING]
> **`AI light` is two-phase, not request/response.** It replies `Checking light level...`
> immediately as an acknowledgement only, and the reading arrives afterwards as the two
> messages above. Waiting on the command's own reply for the answer will hang.
>
> This is deliberate. A blocking version **deadlocked over BLE**: the firmware's I2C
> receive state does not clear until the CLI replies, while the telemetry send needs that
> same link free. Do not ask for a synchronous variant.

`useLightSensor.measureNow()` implements this: it subscribes to the register block *before*
sending, then resolves on whichever arrives first, the complete block or a 15 second
timeout. The decision line is picked up by the same passive listener and never waited on.

The wait itself is [`ble/protocol/awaitAeRegisters.ts`](../../src/ble/protocol/awaitAeRegisters.ts),
shared since #304 with `deploymentPipeline.measureLight()`, which is how Start Monitoring reads
the light. One implementation, so the screen and the deployment cannot disagree about what a
complete block is.

The screen can also **stream**: one measurement every few seconds until stopped, light-only,
each row logged. A single empty tick is a missed row, since a dropped request (Seeed#202)
is exactly what a long run hits now and then; three in a row stops the stream and re-runs
the health check.

## What the app scores and logs

Every completed measurement is logged with the five registers, the app's verdict by each
rule, and the device's verdict when it sent one. The verdicts are in the log only; the
screen shows the level and the registers. The mean rule scores against the device's own
op23 with no hysteresis; the gain rule uses the firmware's constant. Nothing about the
rules is configurable on the screen, so two operators' logs are comparable.

The measurement completes when the register block arrives, and the `AI light` command is
watched only for failure. Its own promise resolves on the acknowledgement line but reaches
the hook late, by up to 1.3 s on a busy session, because the transport completes commands
through a timer that waits for a free JS thread. Awaiting the block directly took that off
every measurement.

The screen changes one thing on the device: **op26 is turned off on entry** if it was on.
Automatic switching reboots the device into the other camera image after a DARK verdict, which
a capture with the photo option or the periodic op24 check would trigger in the middle of a
run. The screen puts the 1 back on the way out, so a deployment that turned switching on keeps it.

The CSV keeps the original columns in their original order and appends `approach`,
`meanRuleDark`, `hysteresis`, `gainRuleDark` and `deviceLine`, so an old export and a new
one line up in the same spreadsheet.

## Traps

**A dropped request is silent.** If the camera system is disabled, or the image task is
busy, the request is discarded and nothing is sent to the app. You get the acknowledgement
and then nothing at all, no error. Both paths are
[Seeed#202](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/202). Until
that lands, a timeout is the only way the app learns anything went wrong.

**`setop 10 0` does not stop a running camera.** `cameraSystemEnabled` is loaded from op10
only when the image task starts, so a write takes effect at the next wake. `AI enable` and
`AI disable` change both. To switch the camera on now, write op10 **and** send `AI enable`.

**The decision line was truncated in transit** at 150 bytes, which is what
[Seeed#203](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/203)
records. The firmware's answer was to shorten the labels, which fixed the truncation and
changed the wording. Nothing in the app depends on the wording any more, and nothing should.

**The gain-based light check used to fire the flash LED.** `decideDarkBrightGainBased()`
woke the sensor into streaming without disabling the STROBE pin, which the previous sleep may
have armed for motion-detection illumination, so a check after a dark capture flickered the
LED. Fixed on `ae_review` at e8b7feb5 (3 September 2026): the check now saves, disables and
restores STROBE the way the mean-based path always did, and the settle delay dropped from
500 ms to 200 ms. On older firmware a fast flicker during a light check is this, not a fault
in the app's request.

**A camera fault is not the same as a camera switched off.** A hardware failure sets
self-test bit 8 and needs a physical fix; op10 = 0 sets no bit at all and the app can undo
it in two commands. [`useCameraReadiness`](../../src/hooks/useCameraReadiness.ts) keeps them
separate for that reason.

## Where the code is

| | |
|---|---|
| The app's rules | `src/utils/lightSensorRules.ts` |
| Decision-line parser | `src/ble/protocol/lightCheck.ts` |
| Hook: `AI light`, the register block, op13/23/24/25/26 | `src/hooks/useLightSensor.ts` |
| Hook: is the camera usable at all | `src/hooks/useCameraReadiness.ts` |
| Hook: persistent log and CSV export | `src/hooks/useLightSensorLog.ts` |
| Screen | `src/screens/Devices/LightSensorScreen.tsx` |
| Firmware | Seeed `ww500_md/lightSensor.c`, `prvLight()` in `CLI-commands.c` |
| Console equivalent | Seeed `_Tools/ae_stream.py`, on the Himax console port at 921600 |

## Still open

Which rule the **device** should run in the field, and whether that should be selectable
at runtime. Selecting it needs a new operational parameter, a cross-repo change to agree
rather than make; indices 32 and 33 are already spoken for. The app-side comparison exists
so that decision can be made on logged data rather than on a bench impression. Seeed#204
(move op23 off 65 and drop the hysteresis together) is part of the same decision.
