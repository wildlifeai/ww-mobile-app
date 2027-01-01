# BLE, the rules that keep it deterministic

#### File: .agents/skills/references/ble.md
#### Author: Claude, with Victor Anton
#### 19 September 2026

Read this before changing anything under `src/ble/`, or any hook or screen that talks to a
device. The contracts with the firmware are in
[cross-repo-contracts.md](cross-repo-contracts.md), and the failures that have already cost a
day are in [traps.md](traps.md).

## Where commands live

- **One source of truth.** Every command is a factory in `commandRegistry.ts` with its own
  matchers, timeout and retry policy. Never parse a device response anywhere else.
  `messageClassifier.ts` colours log lines for the UI and has **no protocol authority**.
- **Two write paths, deliberately separate.** `bleSession.execute()` for anything
  deterministic, meaning queued, matched and timed out. `writeRaw()` only for the Engineer
  Console's raw input line. The console does also run workflows from its Flows modal; the
  invariant is that the **typed input line** never enqueues, so typing can never interleave
  with a deployment's command sequence.
- **Defining a command does not make it visible.** `CommandReferenceModal` builds its list
  from a hand-maintained allowlist, a `pick([...])` per group, so a command can be fully
  defined in `COMMANDS`, work when typed, and never appear in the UI. `slots` and
  `switchslot` were unreachable that way until August 2026. A coverage test now fails CI if a
  `type: 'command'` entry belongs to no group. `FlowsReferenceModal` has the same shape and
  the same guard, `FlowsReferenceModal.coverage.test.ts`, for `type: 'process'` and
  `type: 'local'` entries.
- **A console command never fills in a value for the operator.** A `COMMANDS` entry whose
  `writeCommand` takes arguments declares them as `params`; the Commands list asks for each and
  sends nothing until they check out, and `useEngineerConsoleActions` refuses one that arrives
  without them. `md` used to default to level 0, which the firmware saves to op17 and which
  turns motion triggering off (#300). `src/components/__tests__/commandArgs.test.ts` fails when
  a command with `params` gains a default. A one-tap entry with fixed arguments, such as
  `capture_one`, builds its string from the registry, so the golden test pins its bytes.
- **`readRegex` and `expectedPattern` on `COMMANDS` entries are read by nothing.** They
  describe the reply for a human; the console writes raw and matches nothing. Fixing one changes
  no behaviour, and a reply that matters belongs in `commandRegistry.ts`.
- **`commandQueue` does not exist.** The queue is `bleTransportController.ts`. Old docs and
  comments still name the former.
- **Cancelling stops the command, and frees the queue at once.** Pass `signal` to
  `session.execute`. The transport aborts the task's own signal wherever it marks it cancelled,
  `clearAll()` included, and `runCommand` drops its listeners and timeout (#257). Before that a
  cancelled command lived on for its full timeout, two minutes for `aifirmware`, and a retryable
  one could write again after a disconnect. The flip side: a cancelled command that was already
  sent no longer holds the queue, so the next one can reach the nRF while the Himax is still
  answering. Cancel when giving up on the device, not to tidy away a poll about to finish.
- **"AI processor not responding" ends every `AI ` command (#613, #615).** The BLE
  processor sends exactly that line, no count and no reason, when an AI command it passed on had
  no reply in 10 s or could not be delivered, sets self-test bit 1 with it (`aiMonitor.c`), then
  sends on the next AI command it holds: the app's old 8 s retry of `AI ver` earned a second line
  10 s after the first. The registry's factories end any waiting `AI ` command on it at once with
  `AI_NOT_ANSWERING_MSG`, the way out in words, marked so `isAiNotResponding` knows it without
  matching text. Whether `runCommandPipeline` sends it again goes by the camera's BLE firmware,
  as this connection's last `ver` read it (`bleVersionCache`, filled at the pipeline's choke
  point by whichever flow sent `ver`, forgotten on disconnect and on a reading that does not
  parse; nothing is sent to learn it). On `MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG` (0.30.66,
  ww-hardware issues 98 and 99) or later the line means a hang and ends the command on the first
  (#644, 6 December 2026). Older, or not read yet: the line is not always a hang (the BLE's own
  `sdused`, an AI still booting after a reset, an unprompted line taken as the reply; Victor,
  5 December 2026), so a command that retries at all is sent once more and ends on the second.
  Captures and other `maxRetries: 0` commands end on the first on any firmware. Until it comes an
  `AI ` command waits:
  the BLE processor promises the reply or the line within 30 s, plus up to 10 s behind its own
  `sdused`, so `AI_REPLY_BACKSTOP_MS` (40 s) is the floor on every `AI ` timeout. Past it the write
  was dropped without a word (a busy nRF, a Sleep crossing on 0.30.63), and `runCommandPipeline`
  sends it again once at most (`isAiNoAnswerTimeout`). Never shorten it to "recover faster": a
  resend inside the BLE's own wait crosses the line. On BLE 0.30.64 and older the line that ends
  the BLE's own `sdused` also ends the app's command queued behind it, which the nRF then sends
  anyway; 0.30.65 says nothing for its own `sdused` (ww-hardware issue 98). A command the nRF answers itself
  never takes it. The app sends no `AI format`: the camera answers it only once the card is
  formatted, 12.5 to 16 s on the bench, past the line, and it stays a bench command (ww-hardware
  PR 100; Format SD card, #630, was taken out). With no AI command
  waiting the line is nobody's reply, as after the BLE processor's own `AI sdused`, and a late
  reply can follow it; the next self-test reading carries bit 1 to the health banner. Device
  Check (it fails the step it comes in, or the first step when it comes while the holds are
  taken, and skips the rest, see
  [Device-Check.md](../../../documentation/resources/Device-Check.md)), Firmware Status, Stop Monitoring
  (`endDeploymentSession` gives up on the camera) and the model load in Start Monitoring stop on it. A hung AI processor is awake, so a
  wake does nothing: the BLE processor's `reset`, then a disconnect, pulses /RST and cold-boots
  it, and the camera advertises again only after its middle button (firmware session,
  3 December 2026). Device Check's **Restart camera** does that, then connects with the
  console's own `connectDevice` (#654).
- **`Busy` ends any command but `ping`, and is never resent (#644).** From BLE 0.30.65
  (ww-hardware issue 98) every write ends with exactly one line: its reply, `AI processor not
  responding`, or `Busy`, the whole line, for a write the BLE processor did not take: a second
  command while one is waiting for the AI processor (a server op request, say), or a write that
  came before the last was read. Nothing was changed. The registry's factories end the command on
  it with `CAMERA_BUSY_MSG` (`isCameraBusy`) and `runCommandPipeline` never sends it again, as
  agreed on issue 98: no timed resend. `ping` keeps its own `Busy`, the LoRaWAN radio in use
  (`busyIsReply`). Any other command for which `Busy` is a real reply needs the same. A flow that
  catches an AI command's failure and carries on must let `Busy` through, as it does `AI processor
  not responding`: Firmware Status swallowed it and read "Version unknown" with an Update button
  (bench, 5 December 2026).
- **Reply patterns start with `^` and match the firmware's own line (#615).** The camera sends
  lines nobody asked for at any time, `Failed to join.` every 11 to 27 s from a camera that
  cannot join, and `setop` used to fail on `/Failed/` anywhere in a line. The lines each pattern
  matches are in [cross-repo-contracts.md](cross-repo-contracts.md); the golden test feeds every
  command the unasked lines and holds one firmware line per pattern.

## Connecting, sleeping, waking

- **Connecting changes nothing on the device.** The Engineer Console connects and shows a
  terminal; every write to the device happens inside a flow the user opened, after they
  navigated to it. Never add a write to `useBle.connectDevice`, the console screen or the
  heartbeat path. A deferred sleep-timer restore was briefly wired into the connect path on
  3 September 2026 and removed the same day for this reason. It now waits for the next hold.
  Two exceptions, both from the scanner only, never from the console, Device Check or an update.
  Decided on 6 December 2026 (#601): connecting to a camera whose deployment is open in a project
  that records GPS reads `AI getgps`, and sends `AI setgps` with the deployment's point when the
  two are more than 1 m apart (`ble/workflows/cameraGps.ts`). It runs after the scanner's own
  checks and before End Deployment opens, so nothing else is writing. And since #684: op7 and
  op11 that a photo turned off and a dropped link left owed are written back first, before the
  scanner's checks, and only while the camera still reads 0 (`restoreCapturePauseOnConnect` in
  `ble/session/capturePause.ts`, the capture pause below). With nothing owed it sends nothing.
- **The device sleeps aggressively.** Deep Power Down after about 1000 ms of inactivity, and
  the BLE link drops after 60 s with nothing sent either way. The heartbeat pings after 30 s of
  air silence, `HEARTBEAT_IDLE_MS`: at 58 s a JS timer running late lost the link six times in
  one session (#312). Only air traffic restarts it, because only that restarts the nRF's timer,
  and the RSSI read it falls back to while paused never reaches the nRF at all. After *any*
  disconnect assume the device is asleep and not advertising until woken by button, motion or
  timer, and budget minutes: after a timeout disconnect on 4 September 2026 the nRF did not
  advertise again for two and a half, and a connect attempt inside that gap simply timed out.
  The heartbeat is a JS timer, and React Native pauses JS timers while another activity is in
  front: a permission prompt or the phone camera for the Site Photo is enough to drop the link
  after 60 s (#571). So is the phone's screen turning off, which a wait with nothing to tap
  invites: Update software's check holds it on (`useSoftwareUpdate`). A screen that sends the person out of the app must expect to come back
  disconnected; Start Monitoring shows it and offers Reconnect in place.
- **Ending a deployment does not wait on a sleeping camera.** While monitoring, the Himax may not
  answer the wake at all, and every step then sat out its timeout and retries: about 40 s under a
  "Disconnecting" spinner (#293). `session/endDeploymentSession.ts` probes once, skips every later
  `AI` command after the first timeout, caps the lot at 20 s, and lets `ping` and `dis` through
  because the nRF answers them. The 20 s start at the first `AI` command, so a wait on the nRF
  goes before it: the final LoRaWAN check-in (#557) comes ahead of the bulk fetch for that reason.
  The operator is told the camera was left running. Reuse it for any other flow whose device
  steps are optional.
- **A stale scan entry will hang you.** Auto-connect only trusts a device seen in the current
  scan session, the `lastSeen` gate. A just-disconnected device lingers in cache and
  connecting to it hangs until timeout.
- **`waitForSleep` returns immediately when the device is already asleep**, tracked in
  `ble/protocol/sleepState.ts`. This is not an optimisation, it is a correctness fix: once the
  op cache stopped the capture path from waking the device, the wait sat out its full 5000 ms
  timeout waiting for a Sleep signal that had already been sent. `startCapture` to `capture`
  went from 2.03 s to 5.03 s to **0.13 s**. Note that *unknown* is not treated as awake, so a
  first-ever wait still waits.
- **Order the commands so the wake works for you.** The device announces its self-test when it
  wakes, so a command that wakes it, such as `getop -1`, answers the next question for free.
  Sending `selftest` first instead means it goes out about 200 ms *before* the broadcast that
  would have made it unnecessary. That ordering bug survived a code review and was only
  visible in a merged app, nRF and Himax log.

## Operational parameters

- **Read ops through `session.getOps()`, not `execute(getops)`.** `AI getop -1` returns every op
  the firmware reports
  ([the index](../../../documentation/onboarding/04-ENGINEER-CONSOLE.md#op-parameter-index)),
  and almost every hook wants one or two, so the array is cached per device for one wake
  window, in `ble/protocol/opCache.ts`. A `setop` patches the one value the device confirmed;
  the array is dropped on **Wake** and on disconnect, because the device rewrites its own
  parameters while asleep: automatic day and night switching moves the active slot, and the AE
  check writes op25. A bench run counted **18 fetches for six photos** before this, and
  dropping the array on `setop` cost a wake on every capture that changed a setting.
  Verification paths, `configVerification` and `deploymentPipeline`, deliberately still read
  fresh. Concurrent misses are not coalesced yet: screen entry still sends four `getop -1` in a
  second, an open item.
- **Stored op values can be stale, so check what keeps them updated.** The clearest case is the
  light decision, op25. The firmware only runs its AE check when something consumes the result,
  meaning the flash mode is AE (op34 is 1) or auto camera switch is on (op26 is 1). **Since #304
  both are off on a deployed camera unless the project chose the AE flash** (a light-sensor IR
  project on a camera with both images also gets op26 = 1, since 15 December 2026, when its AI build is
  listed in `DAY_NIGHT_AI_BUILDS` or its light check sends `level = N`; any other build stays off), so op25
  stale is the normal case, not the edge one: the device happily reports BRIGHT inside a dark box and no
  amount of waiting changes it. Read the AE mean streamed during a capture *you* triggered
  rather than the stored decision, and never phrase a stored verdict as a measurement. The
  deployment log made exactly that mistake before #304. Before surfacing any op as "current",
  establish what writes it and when.
- **op33 means three things, so ask `mdBlockThresholdOf`.** On the firmware of Seeed PR #276
  it is the motion wake threshold (1 to 255, default 4) and op17 takes 1 to 3 only; before it,
  op33 is reserved and reads 0; before ae_review it was MD_BLOCK_NUM_MAX. That firmware refuses
  op17 = 0 and op33 = 0 with `Error: <value> is not a valid value for op <n>.`, which `setop`
  now fails on at once without a retry. The same firmware stops sending a motion grid for image
  1 of a burst, and the motion test uses the same check to know its first grid is image 2's
  (#499).
- **One flash brightness, on op9 (photos) and op22 (motion frames), and it is not in the project.**
  Start Monitoring writes the screen's choice to both, 50 by default, when the project's flash is
  on; the reset writes 50 to both. The firmware's own op9 default is 5, too dim at night in the
  December 2026 field trial. It is per start and device only; a setting that should follow the
  project needs a `projects` column.
- **`setop` stores; the device applies at wake.** The flash LED and brightness, op13 and op9,
  are read in `setupLEDFlash()` when the device wakes, the camera settings when the image task
  starts, a camera switch resets at the next sleep, and op8 itself sets the timer of the *next*
  awake window. So a flow that changes a setting must let the device sleep before the capture
  that should use it, which is why the pre-capture `waitForSleep` runs whenever
  `sleepState.appliedSinceWrite(deviceId)` is false. The pipeline notes every command off its
  `APPLIED_NOW` list as a write, so a new command counts as one until shown otherwise; add a
  command there only when the firmware acts on it at once. The wait must send nothing, because every command restarts the timer. A
  20 s hold with `slots` polling, tried on 3 September 2026, meant a camera switch never reset.
  The HM0360's motion rate, op11, is programmed on the way into that sleep. The motion test got
  its sleep for free from `md`'s 5 s timeout until #272 started skipping `md`, so it now waits
  for one explicitly before the capture (#274).
  Whether the firmware should apply on `setop` instead is Charles's decision in Seeed #209.
- **op8 is a field setting, so go through `ble/session/keepAwake.ts`.** It is written to
  CONFIG.TXT, and a device left raised stays awake that long after every motion capture in the
  field. `acquire` raises op8, 3 s for Capture Picture and the interval plus 2 s for the motion
  test, and records the original on disk; `release` puts it back; and anything a dropped link
  left owed is restored the next time a flow takes a hold on that device. Nothing is written at
  connect time. Never `setop 8` from a screen and never keep the original only in a ref, which
  the motion test did until #271. The one exception is a deployment, which sets op8 as the
  field value (above 1000 for a burst, #317) and calls `keepAwake.forget` first, so no hold or
  owed restore from before it can write the old value back. `acquire(..., { exact: true })` also
  brings a longer value down for the visit and puts it back, for a flow that needs the device to
  sleep soon as well as to stay awake: the Device Check waits for a sleep several times, and a
  bench unit left at 60 s made each wait time out. Every way out of a flow must release its holds, failures
  included: a hold left in memory makes the next `acquire` a no-op. While `keepAwake.holds(deviceId)` the capture path sends `txfile` straight after
  `Captured` instead of paying a wake: 22 s to 13 s for the same picture.
- **op11 is a field setting too, and the motion test holds it through
  `ble/session/mdIntervalHold.ts`** at the test interval (#274). Raised on a stopped camera it
  turns motion capture back on, so it differs from keepAwake in three ways: the owed record goes
  to disk before the raise, since a write whose reply is lost may have landed; the test's cleanup
  pays a restore left owed as well as releasing its own hold; and a deployment calls `forget`
  before writing op11, because it writes the same 1000 ms the Start Monitoring card tests at and
  an owed restore cannot tell the two apart. Any other flow that writes op11 to a value a test
  could hold needs the same `forget`. With the detector armed through the setup sleep, a motion
  wake can take and report a capture of its own first, so the test counts grids and ends only
  after its own `About to capture` (bench, 1 October 2026), and only on a `Captured N` with its
  own N: a camera busy with a motion wake's capture refuses the test's yet still answers `About
  to capture`, so a shorter `Captured` resets the frames and sends the capture once more (#704).
  op18, the test mode bits, goes through the same class as `testModeBitsHold` (#705): a link
  dropped mid-test used to leave the camera saving no photos with nothing owed. The test's
  clean-up runs to the end before a new test on that camera writes anything, since Run Again
  pressed at once interleaved the two (#704).
- **The motion test's flash is held too: op34 through `flashHold`, op13 and op9 through
  `ble/session/flashLedHold.ts` (#387).** op13 and op9 are the camera's own photo settings, and
  a plain `setop` left a test's LED and brightness on the card for good. op13 also decides
  whether the camera flashes while it sleeps: `image_sleepNow()` arms the HM0360's STROBE, which
  lights op21's LED on every motion frame, when op11 is non-zero, op21 names an LED and
  `ledFlashIsActive()` is non-zero, and that returns op13, read live, whenever the flash is armed.
  The mode is only read at wake (`setupLEDFlash()`), and the wake a flash test ends in read op34
  at always-on, so the cleanup must put op13 back inside that wake, before the sleep, or a camera
  with op11 set flashes through it with no link (#383; the code says so, the bench has not yet).
  Putting op34 back does not help that sleep, and on a camera whose own op13 is an LED (deployed
  with a flash) nothing the app writes in that wake does: the sleep strobes until the next wake
  re-reads op34. Applying the mode on `setop` is the firmware question in Seeed #209.
  flashLedHold works like mdIntervalHold: the owed record goes to disk before the writes, the
  test's cleanup pays what a dropped test left owed on op13, op9 and op34 with or without a flash
  of its own, and a deployment calls `flashHold.forget` and `flashLedHold.forget` first, because
  the project's LED can be the one a test held. Its `restorePending` also checks the device still
  reads the value the hold wrote, so a choice made since in Capture Picture or Device Settings
  stands. Capture Picture writes op13 and op9 as settings, on purpose, and holds only op34.
- **The app runs ahead of the firmware on op indices, deliberately, and one index changed
  meaning.** Guard on the array length before touching a high index, the way
  `useCapturePicture` does for the white balance gains, rather than reading it and hoping. op32
  was `CAM_RESOLUTION` (the hi-res switch) before ae_review and is `LORAWAN_PING_MINUTES` since
  October 2026, so anything that writes it checks the table reaches op34 first, as the reset and
  `configureLorawan` do. `getop` now has a `failureRegex` for the out-of-range error and it is
  non-retryable: without it a rejection matched neither success nor failure and burned 8 s,
  then retried, which silently broke a whole flow for 16 s at a time.
- **The nRF strips the op array out of the Sleep broadcast.** The Himax sends every op value on
  every sleep and the nRF logs them as `AI processor sends stats`, then forwards six bytes: the
  word `Sleep`. The app never sees the numbers, so there is nothing to parse and the cache
  above is the only app-side answer. Getting them forwarded is a firmware ask, and it would
  delete the cache.
- **A long console flow holds the fast link, not each download.** The camera asks for its
  195 ms interval when a photo download ends, and Android applies it, so a flow that only asks
  around each download runs every command between at about 0.55 s (Device Check, 15 December
  2026). `holdFastInterval` keeps it for the flow: the pipeline asks again before every command
  while a hold is on, and `releaseFastInterval` leaves the link fast. A new multi-photo flow
  takes a hold the way the Focus Test and the Device Check do.
- **A deployment op belongs in a builder, not inline in `configure`.** The reset skips every op
  `configuredOps` (`hooks/useDeploymentConfiguration.ts`) names, so the configure step writes it
  once. `configuredOps` is built from the same functions configure writes from
  (`captureMethodUpdates`, `flashUpdates`, `burstUpdates`, `thresholdUpdates`,
  `lorawanUpdates`); a write added inline would be reset to factory and never written back.
  `useDeploymentConfiguration.writeOnce.test.ts` checks the end table is the same with and
  without the skip. The start also asks for the 15 ms link at the tap and again after a model
  copy, and reads the camera's ops alongside the server check (bench, 15 December 2026: 9.0 s
  down to 2.5 to 4.4 s).
- **The deployment reset does not touch op5.** `RESET_PRESERVED_OPS` keeps `NUM_PICTURES`
  alongside the counters, so a device left at 2 pictures per trigger by an earlier BMP
  deployment stays at 2 through every reset. Both deployment flows write op5 themselves for
  that reason. op18 is not preserved and is 0 after the reset. Noted on 21 September 2026
  while retiring the BMP option, where "the reset handles it" was true for one of the two
  parameters and wrong for the other. op6 is not preserved either: the reset sets 500, and
  since #317 Start Monitoring writes op5 and op6 from the project, through
  `utils/projectBurst.ts`, with op5 doubled when the raw BMP is recorded and op8 raised to
  op6 + 1000 when op5 is above 1. op16, the model threshold, is reset to 18 too, so a value
  set from the console does not survive a deployment; since #342 both deployment flows write
  it from the project's `detection_threshold_pct`, through `utils/projectDetectionThreshold.ts`.

## Captures, light and telemetry

- **`useCapturePreview` is the capture path, do not hand-roll one.** It carries the op10 and
  op18 pre-flight that re-enables a camera left disabled by a stopped deployment, the Save
  State and DPD waits that stop `txfile` racing FatFS and corrupting the file handle (the
  post-capture one is skipped while `keepAwake.holds(deviceId)` or op8 is 2 s or more, the
  pre-capture one runs while a write is owed a wake, because that wake applies it), and the reassembly that turns binary
  packets into an image URI with byte-level progress. Use it whenever a screen needs an image. What
  Capture Picture does around it is in
  [Capture-Picture.md](../../../documentation/resources/Capture-Picture.md). The Device Check
  and the Focus Test are the exceptions: the check takes about 25 photos and keeps four, and the
  focus test must take each photo straight after its `AI vcm`, so both capture through the
  registry inside one keepAwake hold and download with `workflows/downloadPhoto.ts`. Anything
  else capturing that way needs the same op10/op18 pre-flight and the hold.
- **A capture can fail or be refused, and the command layer says so (#476).** AI firmware from
  Seeed PR #275 on abandons a capture with `Capture failed after N of M images: <reason>` and
  no `Captured`; `capture` and `captureBurst` fail on it (`CAPTURE_FAILED_LINE`) with the
  camera's line as the error message, never retried. Between a cold boot and the first sleep the
  same firmware answers `AI capture` and `AI light` with
  `Error: no captures until after the first sleep.`, and once it is on its way to sleep, with
  `Error: going to sleep, try again.` (Seeed #296's fix). Since Seeed #207 `setop`, `setdid`,
  `setgps` and `md` give the second one too, and their `^Error:` patterns catch it. Both are
  `SLEEP_REFUSAL`. A new command that captures, or that changes a saved setting, adds both to
  its `failureRegex` (`^Error:` does), and a flow that follows the text stream instead, as the
  motion test does, ends on the failure line itself. A flow that restarts the AI processor
  (`AI reset`, a camera switch) and captures next sends `AI dpd` after the boot's `Wake` and
  waits for its `Sleep`, as the Device Check does (#653): the refusal's resend waits for the
  camera's own sleep, 8 to 10 s on the bench (WILD-RKDD, 5 December 2026).
  An `AI capture` that lands in the camera's own motion or timelapse burst is answered
  `About to capture ...` and then dropped, with only the unprompted
  `IMAGE task unhandled event 'Image Event Start Capture' in '<state>'` (WILD-DKOB, 6 December
  2026). The firmware keeps this: [Seeed issue 321](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/321)
  was closed as not planned on 7 December 2026. `capture` and `captureBurst` end on it as a
  sleep refusal (`CAPTURE_DROPPED_LINE`), so they go again after the burst's Sleep. Dropped
  three resends running, or with no Sleep, they end on `CAPTURE_DROPPED_MSG`, 15 s after the
  first send on the bench. With continuous motion every Sleep is followed by another motion
  wake within 100 ms, so the resend alone never gets through: the capture pause below is what
  lets it.
- **The app's photos run with motion detection and time-lapse off (#684).** A flow that sends
  `AI capture` runs it inside `withCapturePause` (`ble/session/capturePause.ts`): read op7 and
  op11, write 0 to whichever is not 0 (the record on disk first, per camera), run the flow, and
  write the saved values back, failures included. op11 is programmed on the way into a sleep
  (above), so the next Sleep is the one that leaves the detector off, no motion wake follows
  it, and the resend after it is taken. No waits. `useCapturePreview` (Camera View, Capture
  Picture, the Light Sensor screen), the Device Check, the focus test and the light check's
  photo fallback in Start Monitoring use it. The motion test does not, since it needs op11 on,
  and the Device Check's motion step raises op11 inside the check's pause through
  `mdIntervalHold`, whose release puts the pause's 0 back. A flow that writes op7 or op11 for
  good calls `forgetCapturePause` first, as for `mdIntervalHold`: a deployment, Stop
  Monitoring's quiesce, Reset to Defaults and the Device Check's reset.
  A write back the link dropped is paid on the scanner's next connection (above), or by the
  next pause on that camera.
- **A request refused on the way to sleep is sent again after each Sleep, three times at most,
  and nowhere but in `deviceSleep.ts` (Victor, 4 December 2026).** The AI processor refuses
  some requests between starting to prepare for sleep and sending `Sleep`, queues none of
  them, and handles the next message normally once it has slept (Charles Palmer's update
  advice, Seeed `dev` 9a217a24). `isSleepRefusal` in `commandRegistry.ts` names the refusals:
  a command that ended on `SLEEP_REFUSAL`, `aifirmware`'s
  `Error: cannot read '<path>' for CRC check (<n>)` (its `sleepRefusalRegex`, the card
  unmounted for the sleep, nothing written to flash), and a `FILE_START` answered
  `ftx err 6`. `sleepRefusalResends` does the rest for both `runCommandPipeline` and
  `runFileTransferPipeline`: a Sleep heard since the request went out, which can arrive with
  the refusal, or the next one within `SLEEP_REFUSAL_WAIT_MS`, then `SLEEP_SETTLE_MS`, then the
  same request; up to `SLEEP_REFUSAL_MAX_RESENDS` (3), outside the retry budget and the file
  transfer's session retries. Never on a timer: with no Sleep the refusal stands, and a
  refusal is never retried by the budget either. Any other reply to a resend ends it as before.
  Once more was not enough, because the resend wakes the processor and can meet the same window
  again, and a resend that crosses the camera's final self-test is refused too (Seeed #305).
  An `ftx err 6` is not always a card problem. It blames the card only when the last final
  self-test reading (`selfTestCache.getLastFinal`) has bit 11 set, and then the transfer fails
  at once, with no restart, because a missing card refuses every time: the error is
  `noSdCard`, which `isSleepRefusal` leaves out. Otherwise it is a sleep refusal, and the last
  one says the camera went to sleep (#602). Not the latest reading: each restart wakes the
  camera, which sends its provisional reading before the refusal and its final one after it.
- **`AI firmware`'s replies are read in `commandRegistry.ts`, never by the update flow.**
  `aifirmware` resolves `{ kind: 'installed' }` and ends on the other kinds of
  `AiFirmwareReply`, `crc_mismatch`, `failed` with the firmware's error code, and
  `cannot_read`, which comes only once the resends after Sleep are used up.
  `aiFirmwareRefusal(error)` reads which from a mark the command puts on its error, so a
  caller never matches the error's text (Victor, 4 December 2026). A test's fake camera answers
  through the command itself, `command.collect(line)` then `command.getResult()`, as the
  `useFirmwareUpdate` tests do: an error thrown with the right text but no mark reads as nothing.
- **Two transfers in a row go back to back, with nothing between.** AI firmware before Seeed PR
  312 goes back to its op8 sleep timer (1 to 2 s) as soon as a transfer ends, so a second file's
  `FILE_START` has to follow the first's `ftx ack end` at once, or meet a processor on its way to
  sleep. The AI update (#627) downloads both images and reads `ver` first, and passes the
  reading as `bleFirmwareVersion` so the second transfer sends no `ver` of its own. Firmware with
  PR 312 stays awake 10 s after a transfer.
- **The focus lens forgets its position when the AI processor sleeps.** `AI vcm` only holds
  while the processor is awake, because the camera powers off with it, so a photo at a lens
  position must follow its `vcm` inside one keepAwake hold. Below about 256 the lens does not
  move at all (bench, 6 October 2026). The Device Check judges focus by JPEG size, see
  [Device-Check.md](../../../documentation/resources/Device-Check.md). The Focus Test (#614)
  follows each `vcm` with its photo and that photo's transfer, which keeps the processor awake to
  the next position, and takes its hold before the camera switch or a sleep: op8 only sets the
  timer of the next wake.
- **To measure light, do not take a photo.** `AI light` is about a second, no JPEG, no flash and
  no transfer, against 13 to 50 s for a capture. It is **two-phase**, because the command's reply
  is only an acknowledgement and the reading arrives afterwards as unsolicited telemetry, so the
  caller subscribes before sending. A blocking version of this deadlocked the firmware over BLE;
  do not ask for a synchronous one. The wait is
  [`protocol/awaitAeRegisters.ts`](../../../src/ble/protocol/awaitAeRegisters.ts), shared by
  `useLightSensor.measureNow` and `deploymentPipeline.measureLight` so the screen and the
  deployment cannot disagree on what a complete reading is. The deployment took a capture here
  until #304, which cost 21 s on the bench the day it was replaced. See
  [Light-Sensor.md](../../../documentation/resources/Light-Sensor.md).
- **`AI dir` lists the firmware's current folder, which is not always the photo folder.** Writing
  a photo moves it into `/MEDIA/<deployment>/IMAGES.NNN`, but saving CONFIG.TXT after any op
  change moves it to MANIFEST, and `dir` takes no path. Read sizes from `dir` only straight after
  the photos, or take one photo's size from the `N bytes in FILE` reply to `txfile`, which changes
  into the photo folder itself (bench, 6 October 2026).
- **Ask what the device already tells you before adding a poll.** Self-test bits arrive
  unprompted after *every* wake, and the light decision after every light check. A September
  2026 bench run counted 25 `Error bits` lines received against 6 `selftest` commands sent.
  Polling costs a DPD wake and, worse, can display a stale answer while a fresher one goes
  unread. That exact bug made a healthy camera look broken until the device was power-cycled.
  Passive subscriptions are listed in
  [BLE_Architecture.md](../../../documentation/resources/BLE_Architecture.md).
- **A three-way bench log is three different viewpoints, not one.** The Himax and nRF console
  legs show what those processors did; only the `app` leg shows what reached the phone. Reading
  a firmware console line and assuming the app got it is how a parser for that Sleep broadcast
  almost got built. Confirm against the `app` leg before designing on it. To keep a bench
  finding fixed, replay its excerpt in Jest, as [tooling.md](tooling.md) describes.
