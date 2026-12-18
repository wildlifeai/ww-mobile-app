# Traps that have already cost time

#### File: .agents/skills/references/traps.md
#### Author: Claude, with Victor Anton
#### 19 September 2026

Each of these cost someone at least a day. They are here so the next person spends minutes
instead. Device behaviour that is simply how the system works belongs in [ble.md](ble.md); this
file is the list of things that look like an app bug and are not, and the reverse.

## Hardware and firmware faces

- **Self-test bits are meaningless until the Himax is awake.** The nRF pre-sets *every*
  AI-processor bit, 8 to 15, at boot and clears them only when the Himax reports for itself, so
  a `selftest` run before `AI info` returns `0xFF00`-ish garbage in that range.
  `useBleInitialization` masks bits 8 to 15 for exactly this reason and runs a **second**
  `selftest` after waking the AI processor. The two are not duplicates, and neither is
  removable. Anything reading bits 8 or 9, the main camera and the HM0360, must reject the
  all-bits-set pattern or it will report five hardware failures on a healthy device.
- **Self-test bit 14 arrives only on firmware with Seeed PR #286, so nothing should wait for it.**
  The Himax sets it (`SELF_TEST_AI_NO_BLE`, Seeed PR #240) when the nRF has not read its first
  message in time after boot, and stops sending to the nRF. Before PR #286 the nRF's next command
  cleared it before anything was answered: on the bench on 30 September 2026 the AI console showed
  `selfTest 4000` for two minutes while the nRF reported `0000` (Seeed #246). PR #286 keeps it
  until a final reading has carried it, so a nRF that was only late learns of it on that wake. A
  Himax that lost the nRF for good still leaves only the preset above. The app names the bit
  (ww-hardware #56) as a warning that never blocks.
- **The first self-test of a warm wake is provisional, so never take it for the SD card.** Since
  Seeed PR #284 the Himax answers before its card is mounted. With the bit 15 fix (Seeed #290,
  branch `261106_lorawanPing`) that reading carries bit 15 (`AI_PROVISIONAL`), and the final one
  follows unasked, about 0.2 s after `Wake` with a card and 0.7 s without (bench, 7 November
  2026). `selfTestCache.getFresh` and `waitForFresh` skip it; a flow left with only a provisional
  reading must not pass bit 11 (#521). Firmware with PR #284 and no bit 15 sends only the early
  reading, so a missing card reads `0000` on a warm wake (bench, 8 November 2026). A Himax with
  the fix next to an older nRF leaves bit 15 set for the whole wake.
- **The device is woken only by a command, so nothing may wait for a Wake it will not cause.**
  The transport queue paused on Sleep and resumed only on Wake; when a Sleep landed while a
  slow JavaScript thread was still completing `slots`, during a screen mounting eight gallery
  images, every command behind it hung until the 60 s link timeout. The pause now lifts itself
  after `SLEEP_SETTLE_MS`. The same rule applies to any flow: a wait for Sleep is fine, a wait
  for Wake is only fine right after a reset the device scheduled itself.
- **`setop 10 0` does not stop a running camera.** `cameraSystemEnabled` is loaded from op10
  only when the image task starts, so the write lands at the next wake. `AI enable` and
  `AI disable` change both. To turn the camera on *now*, write op10 **and** send `AI enable`.
  The inverse of this trap is documented on the firmware side.
- **A slot switch does not check that the camera for that image answers, and `AI slots`
  will not tell you either.** On WILD-SIFK, 22 September 2026, `AI switchslot` to the RP3
  slot was accepted (`Switched to slot 1 ('RP3 (day/colour)'). Reset scheduled.`), the image
  booted, printed `Main camera not present at 0x1a` and `Camera system disabled.`, raised
  self-test bit 8, and `AI slots` reported it running RP3 all the same. The Dev Deployment
  Test's first camera-switch leg went on to transfer a model to a device that could not take
  a picture. The IMX708 is fitted: it stayed silent at 0x1a for the first four minutes and
  seven boots after the switch, then answered on every boot from 09:51:44, cause unknown
  (unfiled). `slots` reports labels, not hardware, so nothing before the switch can know; the
  dev deployment reads the post-boot self-test after the switch, and bit 8 switches back and
  aborts. Any other flow that switches slots needs the same check, and a warm wake reports
  0x0000 for a sensor that was missing at boot, so the check has to read the boot's own line.
- **`Firmware update OK. Executes at next reset.` means the next boot of any kind, a wake from
  sleep included.** `firmware` moves the boot selector and schedules nothing (`switchslot` schedules
  a reset, `firmware` does not), and leaving Deep Power Down runs the bootloader, which reads the
  selector. On WILD-DJZQ, 9 October 2026, an update stopped after image 1's OK and before the app's
  `AI reset` came up on image 1 at the camera's next wake (#374). That boot is warm, so the slot
  stays labelled `unknown`. Two things follow. An update cut short between its two images leaves
  the camera on the other camera, and nothing on the camera says so: `AI slots` labels name a
  camera, not a build. And a second `AI firmware` in the same wake as the first writes the slot
  the camera is running from, because `firmware` targets the slot opposite the selector, which has
  already moved. `AI slots`' "Active slot" is that selector, the slot that boots next. The pair
  update sends both images to the card first, then restarts the camera after each install and
  checks `AI slots` before each write, and the phone that ran it keeps a record so it can be
  finished; see
  [Himax-Firmware-Update.md](../../../documentation/resources/Himax-Firmware-Update.md#an-update-that-stopped-between-images).
- **A selected flash does not mean a flash.** op13 only picks the LED and op34 the mode, and
  op25, the last light verdict, gates the flash only in the light-sensor mode (op34 = 1). In
  that mode a lit room never fires the LED, whatever the app selected, and that is not an app bug.
  Isolate it with the console commands in
  [Light-Sensor.md](../../../documentation/resources/Light-Sensor.md#how-the-decision-reaches-the-flash-led)
  before touching the app. `AI flash 50 500` among them also stores 500 in op12, which the next
  sleep saves.
- **A sleeping camera whose LED blinks at the motion rate is its STROBE, armed by settings, not a
  fault.** On the way into Deep Power Down the firmware arms the HM0360's STROBE when op11 is
  non-zero, op21 names an LED and the flash is armed with op13 set, and from then on op21's LED
  lights every motion frame, op11 ms apart, with or without a link. #383 reported a camera that
  kept flashing after the app crashed during a motion test with the flash on, and in the code a
  test that dies before its cleanup leaves op34 at always-on, op13 at its LED and op11 at its
  interval. `AI getop -1` shows all four; the motion test now holds and restores them, see
  [ble.md](ble.md). Read from the code on 8 October 2026, not yet seen on the bench.
- **A camera that answers commands but never captures or sleeps after a `loadmodel` has halted on
  a model file it could not parse.** The Himax copies the file to flash, then prints `No valid
  TFLite model in flash`, `TFLM: model = NULL` and `HALTED` (Seeed #241), and the reply the app
  waits for never comes. On WILD-DJZQ, 8 October 2026, the file was a ZIP archive stored as the
  dev backend's model, and the live monitor showed 0 photos and 0 motion while people waved at
  the camera, which reads as a motion fault. The tell is `read /MANIFEST/7V1.TFL` on the Himax
  console printing `PK`; only a reset brings it back. Since #428 the deployment checks the
  phone's copy for `TFL3` before sending it and stops on a `loadmodel` that goes unanswered.
- **A capture or `AI light` in the same wake as `loadmodel` or `erasemodel` fails with `No frame`
  on the RP3.** Both handlers call `configure_image_sensor(CAMERA_CONFIG_STOP)`, which takes
  SENSOR_ENABLE low, and nothing powers the IMX708 again until the AI processor sleeps (Seeed
  #231). The HM0360 is unaffected. Start Monitoring kept the processor awake from the load to the
  light check, so on 7 December 2026 the check failed on WILD-SIFK, WILD-CAAE and WILD-C2LD and
  the deployment logged a stale light verdict. Since #686 `syncAiModel` returns true when it sent
  either command and `measureLight` then sends `AI dpd` and waits for `Sleep` first. Any new flow
  that captures after a model change needs the same.
- **A multi-image capture with a gap above op8 is cut short by the device** (Seeed #208).
  Images after the first never come, `Captured` is never sent, and the app receives `Sleep`
  instead. Keep any `capture N interval` below op8, and treat a `Sleep` during a capture as the
  end of it rather than waiting on the 30 s timeout. A deployed burst is the same capture: the
  firmware sleeps in `handleEventForWaitForTimer` when op8 runs out before op6, and its
  `config_file.md` says op6 must be less than op8. Since #317 Start Monitoring writes
  op8 = op6 + 1000 whenever op5 is above 1, so anything that writes op8 after the deployment
  (a hold's release, a restore owed to keepAwake) would cut every burst back to one picture.
- **A device that prints `IMAGE task unhandled event 'Image Event Inactivity' in
  'Uninitialised'` once a second is stuck awake, and only a power cycle brings it back.**
  Firmware race on `ae_review` e8b7feb5: the inactivity timer fired while the IF task was
  transmitting a reply, op8 at 1 s and a command about a second after the last, the image task
  reached the shutdown barrier alone, and every later inactivity event is unhandled. No console
  command clears it, since `AI reset` is consumed on the way into DPD. Do not spend time on the
  app side when you see it; the app's flows time out correctly against it. Filed as Seeed #205,
  reproduced on demand, and an ordinary wake-then-command can trigger it. Two more faces: once
  in the loop the nRF parks in SELFTEST and drops every app command, so the console goes silent
  as well, and a `setop` inside the same window is acknowledged with `Set OpParam N = V` and
  never saved (#207), so that reply is not proof a value survived a sleep.
- **A card put back into a running device stays missing until it is power cycled.** WILD-SIFK,
  22 September 2026: the SD card was pulled with the Himax in DPD and put back, the next warm
  boot printed `Mounting FatFS on SD card 	Card Ready` and then, 0.6 s later,
  `SD card initialisation failed (reason 3)`, FatFS `FR_NOT_READY` from `disk_initialize`. The
  card answers electrically but never reaches the identification state without a clean power
  ramp. Self-test bit 11 stays set on every wake after that, so the app is right to keep the
  blocker up, and repeating `selftest` will never clear it. Only a cold boot will. Expect the
  same in the field whenever anyone swaps a card without cutting power. Since #325 every message
  that reports bit 11 tells the operator to power cycle, using `SD_CARD_POWER_CYCLE_HINT` in
  `utils/deviceSelfTest.ts`; a new one should use it too. Bit 11 is also a card with no FAT32
  filesystem, formatted exFAT on a PC or left blank by a format the AI watchdog cut short (Seeed
  #313), which no power cycle fixes: since #630 the messages say missing, unformatted or damaged
  (`SD_CARD_UNREADABLE`), and `SD_CARD_POWER_CYCLE_HINT` says to format it as FAT32 on a
  computer or use a new card. The app does not format cards: the camera's format outlasts the
  BLE processor's 10 s, and stays a bench command (ww-hardware PR 100). With no card mounted
  the AI processor has no card commands either (`info`, `dir`, `crc` are added only on a mount,
  Seeed `fatfs_task.c`): they answer `Unrecognised`, which is the card, not an AI fault. Bit 9
  is the same story: an HM0360
  that did not start at power-on (Seeed #57) survives an AI restart, since the sensor stays
  powered, so every bit 9 message leads with the power cycle (`HM0360_POWER_CYCLE_HINT`, #477).
- **A `join` can leave the BLE processor deaf until a power cycle.** WILD-JEI5, 3 December
  2026: Start Monitoring's LoRaWAN test sent `join`, the camera joined The Things Network, the
  credentials request that follows got no answer from the server's webhook, and the nRF ended in
  its RESET state (ww-hardware `stateMachine.c`, `handleEventsForReset`, ww-hardware #97). There
  it drops `ping`, `join`, the LoRaWAN config and `reset`: the next deployment's `setop 32 240`
  set no LoRaWAN and nothing said so. The app's side (#619): a camera with no DevEUI on its
  record is sent no `ping` or `join` (`testLorawan` takes the record's DevEUI) and is deployed
  with op32 0 (`deploymentLorawanOn`). A new path that sends `join` or turns op32 on goes
  through those two. A camera with a DevEUI can still end up there; that is the firmware's.
- **Ignore the battery percentage on a bench unit, it is reading the USB rail.** A WW500 powered
  over USB on the bench reports numbers like `Battery = 3076mV 2%` that say nothing about any
  cell, so a low reading there is not a reason to stop, charge anything or doubt a result.
  Raising it as a risk mid-run has wasted time more than once. On the bench, only treat the
  battery as real when the unit is deliberately running from a cell.
- **`AI md N` never answers over BLE before ww-hardware #60, and the wait the app then pays is
  the nRF, not the Himax.** BLE firmware with #60 (0.30.55) renames the motion wake to
  `Motion <time>`, announced as `Wake (Motion)`, and passes the reply on (bench, 8 October
  2026); the app accepts both wake names while cameras run either (#412). The Himax replies `MD sensitivity set to N` within 0.2 s, but the nRF's prefix table
  of Himax-originated messages matches it against `"MD "`, the motion-wake announcement, raises
  `Wake (MD)` while it is still waiting for that very reply, logs `UNHANDLED event Wake (MD) in
  PROCESSING` and drops it (ww-hardware #52; nRF 0.30.51, 23 September 2026). On the RP3 slot
  the command is refused with `Unrecognised` instead (Seeed #211), and that reply gets through.
  On the HM0360 build the level lands in op17 all the same, so since #272 the motion test skips
  the write when the op table it has just read already holds the level, and waits 2 s rather
  than 5 for `md`. That made Med and High, which a reset camera does not hold, the only levels
  that ever sent it, and every one ended in "may not have taken" on the HM0360 build or the
  refusal, in red, on the RP3 build; #385 reported an error on exactly those two levels. The
  test now writes the level with `setop 17`, which is acknowledged and which the HM0360 build
  applies at the next sleep and wake, and sends `md` only to learn whether the build applies a
  level at all: a lost reply is expected and not shown, and a refusal (`isMdRefusal`) is shown
  in the neutral colour and puts op17 back.
- **op19 is not the number of images on the card.** It counts the files in the current
  `IMAGES.NNN` folder, and the firmware starts a new folder at the first boot after it passes
  100 (`directory_manager.c`, `generateImageDirName`), setting op19 back to 0. The live
  monitor's Stored tile shows op19, so it climbs to about 101 and drops to 0, which testers
  reported as a counting bug (#192). op0, the image sequence number, is the running total, but
  it also counts captures whose save was skipped (op18 bit 3, an AE-check wake). A true count
  needs a firmware counter; until then do not present op19 as a total.
- **The nRF's bootloader is `WW500_DFU`, and it does not wait.** Bootloader 00.01.01 advertises
  `WW500_DFU`, not Nordic's `DfuTarg` (WILD-SIFK, 27 Nov 2026), so every name check goes through
  `isDfuBootloader`. A command written to it lands on the DFU control point and is refused
  (`Init command larger than expected` on the nRF console): never open an ordinary session to it.
  With valid firmware it restarts into it after two minutes without a flash, and that restart
  reports reset reason 10.

## Screens and navigation

- **Every expo-location request can open Google's "turn on Location Accuracy" dialog.** With
  Google Location Accuracy off, `getCurrentPositionAsync` and `watchPositionAsync` show it unless
  the call passes `mayShowUserSettingsDialog: false`, and a No, thanks fails the request. A hook
  that retries on failure then shows it again at once: the Map tab looped that way until #660
  (6 December 2026), and only Turn on got out. The Map tab now never asks, and
  `useGPSLocation` asks at most once per screen, on its first high-accuracy request. A new
  location request passes `false` unless it is that one.
- **The stack's header is `components/NavigationBar.tsx`, not the native one, so a header
  option it does not render is dropped without a warning.** `headerRight` was dropped that
  way until 21 September 2026 (#302): the screen set it, the type-check passed, and the phone
  showed nothing. `headerTitleAlign: 'left'` was ignored the same way. Both are honoured now;
  anything else (`headerTitle` components, `headerStyle`) still has to be added there before a
  screen can rely on it. Check the phone, not the option name.
- **Since React Navigation 7 (#636, December 2026) `navigate` pushes a screen that is already
  in the stack instead of going back to it.** A `navigate` whose target can be lower in the
  stack passes `{ pop: true }`; without it a drawer link or a `wildlifewatcher://` link pushed
  a second Home, with a second scanner. Which calls need it, and the launch crash a stale
  `initialRouteName` causes in 7, are in
  [01-TECHNOLOGY-STACK.md](../../../documentation/onboarding/01-TECHNOLOGY-STACK.md#navigate-goes-back-only-when-asked).
- **expo-linking's `parse` reads a custom scheme's first segment as the host, not the path.**
  `wildlifewatcher://reset-password` parses as host `reset-password` and path `null`, so
  `useDeepLinking` reads a custom scheme's host and path together; deciding on `path` alone
  left that link opening nothing (#666). A web link's host is the site, so it reads the path
  only. `useDeepLinking.test.ts` fakes `parse` and cannot show it; `linking.test.tsx` uses the
  real one.
- **The "Offline Mode" banner is drawn once, above the navigation, so never add one to a
  screen.** `OfflineAwareRoot` in `components/ui/OfflineIndicator.tsx` renders it under the status
  bar and puts the navigation in a nested `SafeAreaProvider`, which measures insets for its own
  frame: below the banner the top inset is 0, so headers, `SafeAreaView` and
  `useSafeAreaInsets().top` leave no second gap. Until September 2026 some screens placed the
  banner by hand and the stack header drew an "Offline" chip, and the bench saw one form on one
  screen and the other on the next. Take the top inset from `useSafeAreaInsets()`, never from
  `StatusBar.currentHeight`, or a screen will leave room for a status bar the banner sits under.
  A test fails if any other file renders `OfflineIndicator` or calls `useNetInfo`. A screen
  that has to know at a tap, such as Invite refusing to send offline, asks `isKnownOffline()` in
  `services/connectivityWatch.ts` at that moment instead of following the connection. A storage
  download has no time limit, so code deciding whether to try one asks `isKnownWithoutInternet()`,
  which also counts a connection NetInfo found reaches nothing.
- **A `KeyboardAvoidingView` under the header pads too little unless it is told where it
  starts.** It compares its frame, measured against its parent, with the keyboard's top in the
  window, so below the header (and offline, the banner too) it misses by their height. The end
  notes page lifted its buttons over 100 points short and the keyboard hid Confirm Stop on iOS,
  where Return in a multiline box adds a line and nothing closed it (#610, December 2026). Use
  `WWScreenView`, or give the avoider its top in the window as `keyboardVerticalOffset`
  (`measureInWindow`, as `DeploymentMonitorView` does) and close the keyboard on a tap outside.
- **A paper `Menu` that re-opens with the arrow up and nothing drawn is
  `patches/react-native-paper+5.14.5.patch`, not the screen.** Every `WWSelect` is a
  `react-native-paper-dropdown` over paper's `Menu`, and on Android (Fabric) the Menu's close
  path animated a fade on a value whose view was already unmounted; the completion callback
  did not come back, `prevRendered` stayed true, and the next open skipped `show()`. The
  symptom was three taps to re-open any dropdown right after a selection, on every screen,
  22 September 2026. The patch does the close bookkeeping at once and keeps one set of
  back-button and dimensions listeners. Metro loads paper from `src/`, so the patch carries
  `src/` and both `lib/` builds. If paper is upgraded, re-check the reopen before dropping it.
- **Nothing inside a paper `Dialog` may call `useNavigation`.** Paper's `Portal` renders at the
  `PaperProvider`, which wraps the `NavigationContainer` in `src/App.tsx`, so a popup has Redux and
  the theme but no navigation, and the hook throws "Couldn't find a navigation object". The
  `WWBleDisconnectedBanner` in Start Monitoring's Camera View popup sent the app back to the
  scanner on 26 October 2026. Call the hook outside the dialog and pass a callback in;
  `CameraViewAction.test.tsx` guards that popup.
- **An `Alert.alert` confirmation returns at once, and RTK Query's `refetch()` throws once its
  screen has gone.** Archiving a project showed "Update Failed" from May to September 2026
  (#191): the save returned before the user answered, Edit Project went back underneath the
  alert, and Continue wrote the project and then called `refetch()` on the unmounted query,
  which throws `Cannot refetch a query that has not been started yet.` Wrap a confirmation in a
  promise and await it before anything navigates, and do not refetch after a mutation whose
  `invalidatesTags` already covers the query.
- **An "unmounted" ref must be cleared on mount, not only set on unmount.** Fast Refresh and
  StrictMode run an effect's cleanup and then the effect again, so a ref only ever set to `true`
  leaves a mounted hook believing it is gone. `useFirmwareUpdate` did that on 1 October 2026:
  after a hot reload with the screen open, an update transferred image 1, sent the flash command
  and then stopped without a word, the screen frozen on "Sending" and the reset never sent.
- **A field for someone else's email address must not be an email-type field, or Android offers
  the phone's saved logins.** Invite Member's address field opened Google Password Manager's
  saved-password sheet on the first tap after each launch (#363), and picking one would have
  invited the wrong person. `autoComplete="off"`, `importantForAutofill="no"` and
  `textContentType="none"` were not enough on a Pixel (1 October 2026): Android still asked
  Google to fill a `keyboardType="email-address"` field marked "no". Only the plain keyboard
  stopped it, so the field has all four; test a change on a fresh launch, because once the sheet
  has been dismissed the session stops offering and every variant looks fixed.

- **A screen left in the stack under a flow keeps rendering, and the Engineer Console is
  under every flow it opens.** Until 22 September 2026 `BleConsoleOutput` rebuilt its whole
  history, every line a touchable with three texts in a plain ScrollView, on every BLE line.
  By the thousandth line each line cost the JS thread about 1.3 s: the nRF sent `Wake`,
  `Error bits` and `Set OpParam` within 0.8 s of a `setop` and the app received them 1.3 s
  apart, so one `setop` took 6 s and a dev deployment start took 90 s for commands the device
  answered in under a second. It is a FlatList of memoised rows now, capped at 500 entries,
  and the console effect finds new lines by identity rather than by count, which had gone
  silent once the Redux log hit its 1000-entry trim. The same cost was #273, the app a minute
  behind the device during a motion test: re-measured on 23 September 2026 with the fix in,
  the app received each frame 0.07 to 0.65 s after the Himax printed it and "Captured" 0.25 s
  after it was sent, at 1 s and at 0.5 s intervals. Before blaming the device or BLE for a
  slow flow, measure the gap between consecutive `RAW_RX` lines in logcat: the device's
  replies are timestamped on the nRF console, the app's arrivals in logcat.

## File transfer

- **The File Transfer Test's loopback benchmark cannot pass on BLE firmware 0.30.48.** The nRF
  drops the echo unless an image stream is open, ww-hardware #36, so thirty timeouts in a row
  is the firmware, not the phone or the link. The 500 KB upload on the same screen is the
  working link measurement: 5.2 KB/s on 4 September 2026.
- **An image transfer at about 1.1 KB/s is the camera's BLE firmware, not the app.** Before
  BLE 0.30.55 the nRF hex-dumped every 241-byte packet to its 115200 baud console and flushed
  the log before each BLE send, so a 12 KB image took 10 s whatever the link (ww-hardware #34).
  Since then the connection interval sets the rate, five to nine times that; the figures are in
  [Capture-Picture.md](../../../documentation/resources/Capture-Picture.md).
- **The transfer window only works on nRF firmware 0.30.47 and later, and the app refuses
  anything older.** On pre-FIFO firmware (0.23.x on ww-hardware `main`) the surplus packets are
  dropped with a log-only warning, an in-flight-ack race resets the AI state machine to SLEEP,
  and the transfer hangs to the 15 s silence timeout with **no `ftx err`** (Charles Palmer,
  5 September 2026, #289). Since #289 the pipeline reads `ver` before `FILE_START` and refuses
  below `MIN_BLE_FIRMWARE_FOR_TRANSFER`, so "This camera's BLE firmware is ..., and sending
  files to it needs ..." is the gate working, not a bug: DFU the nRF and retry. When `ver` goes
  unanswered it streams anyway, and "The camera acknowledged N of the M packets sent, then went
  silent" is the likely old-firmware face. The rules are in
  [File-Transfer-Protocol.md](../../../documentation/resources/File-Transfer-Protocol.md#the-ble-firmware-floor).
- **Nothing may be sent while an image is streaming in, and a flow must stop when its screen
  goes.** The nRF forwards any command to the Himax at once, restarts its binary packet
  counter, and the reply comes only when the file has finished: a `slots` sent mid-stream drew
  `AI processor not responding`, 412 phantom sequence gaps and a reply 14 s late, on
  3 September 2026, ww-hardware #33, reproduced on demand. The transport holds the queue from
  `N bytes in` to the reassembler's finish, `bleTransport.isStreaming`; do not work around it
  with a direct write. The Engineer Console's typed line is that direct write by design, which
  is why it can reproduce #33 and why nothing should be typed during a transfer. The stream was
  there because a capture chain kept running after Back: `useCapturePreview` and
  `useCapturePicture` check a mounted ref before each command, and a screen shows only the
  picture it asked for. Any new multi-step flow needs the same check.
- **`ftx err 1` after a failed transfer.** The nRF's session is still open; every new
  `FILE_START` is rejected until the link drops. Disconnect and reconnect to clear. On iOS with
  BLE firmware below 0.30.48 the transfer dies mid-file and re-creates this state, so fix the
  firmware rather than retrying.
- **8.3 filenames, uppercase.** The transfer validator rejects anything else *before* sending,
  so a lowercase extension means the file silently never reaches the SD card. Maximum 12
  characters, because a firmware truncation bug makes 13 or more fail confusingly later.

## Builds, versions and the shell

- **Debug and store builds now coexist, but only on Android and only for debug.**
  `android/app/build.gradle` sets `applicationIdSuffix '.expo'` on the debug buildType, so a
  local build installs as `com.wildlife.wildlifewatcher.expo` alongside the Play Store app
  instead of colliding with it. `src/debug/res/values/strings.xml` renames it "Wildlife Watcher
  (Dev)" so the two are distinguishable in the launcher. **This is a gradle-level fix, not the
  `APP_VARIANT` logic in `app.config.ts`.** That logic is still dead on Android, because
  `android/` is committed and prebuild never regenerates it. The two now agree on `.expo` by
  hand; change one and you must change the other. Two things it does **not** cover. **EAS
  `preview` and `staging` builds are release-type, so they keep the production applicationId
  and still collide with the store app**, which means the uninstall-and-lose-the-database
  problem is unchanged for anything handed to a tester. Separating those needs the EAS
  keystore's SHA-1 registered against `.expo` in the Google Maps key, or maps break in those
  builds. And `.expo` is not in the website's `assetlinks.json`, so App Links to
  `wildlifewatcher.ai/reset-password` will not open a debug build.
- **`npm run android:local` ends in an error after a good install.** Expo CLI takes the package
  name from `app.config.ts`, which has no `.expo` suffix, so once Gradle has installed the debug
  app it fails with `No development build (com.wildlife.wildlifewatcher)` and takes Metro down
  with it. The app on the phone is fine. Start Metro on its own
  (`npx expo start --dev-client --port 8081`), run `adb reverse tcp:8081 tcp:8081`, and open the
  app with the dev-client link alone:
  `adb shell am start -a android.intent.action.VIEW -d "wildlifewatcher://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081" com.wildlife.wildlifewatcher.expo`.
  Starting `MainActivity` first and sending the link a moment later crashed the dev launcher in
  September 2026. In Git Bash, prefix `adb shell` commands that carry a path or a URL with
  `MSYS_NO_PATHCONV=1`, or MSYS rewrites them.
- **A file changed under a running dev build does not always reach it.** Metro serves the
  checkout it runs in and usually pushes an edit with Fast Refresh, but on 8 October 2026 a file
  copied into that checkout never arrived and a bench run used the old code. Before trusting a
  result, check the run's log for a line only the new code writes. To force the new code, open
  the developer menu (`adb shell input keyevent 82`) and tap Reload; that restarts the JS and
  drops the Bluetooth link, so the camera has to be found again. Sending the dev-client link to
  an app that is already open only brings it to the front, it does not reload.
- **A new native library is missing from every binary built before it.** Metro serves the new
  JS to an old dev client all the same. `@react-native-google-signin/google-signin` looks up its
  native module as it loads (`TurboModuleRegistry.getEnforcing`), so importing it at the top of
  a file would crash such a build at launch. `signInWithGoogle` requires it at the tap and treats
  a failure as "not set up in this build" (#350, 1 October 2026). Do the same for the next
  native library, until every build in use carries it.
- **An Expo SDK or native library upgrade can break every iOS build, and CI will not say so.**
  Pull requests build Android only; iOS builds once a week. The SDK 55 upgrade (16 December
  2026) moved react-native-maps from 1.20.1 to 1.27.2, which dropped the `react-native-google-maps`
  pod, and every iOS build failed at pod install for two days until a tester needed one. Before
  merging such an upgrade, run one iOS EAS build (`preview` is enough) and wait for it to pass
  the Install pods phase. The maps setup that replaced it is in
  [Maps.md](../../../documentation/resources/Maps.md#expo-config).
- **Installing on Windows**: plain `npm install` works since October 2026, when the npm package
  `maestro` (an AWS tool, not mobile Maestro) and its shell postinstall left the project. If an
  install still aborts in a postinstall, `npm install --ignore-scripts` then `npx patch-package`:
  skipping `postinstall` alone leaves `patches/` unapplied, which breaks the native build later.
- **Publishing traps live in `documentation/resources/publishing_guide.md`**, not here: Play
  Store installs blocked invisibly by device checks, the five `eas.json` profiles and the one
  that also submits, a failed submission that shows nothing in the web console until re-run
  from the CLI, and store identifiers that must match EAS's credential records rather than
  memory. Read that guide before dispatching a build or a submission.
- **A version bump is five files, and `package-lock.json` is one of them.** It is refreshed
  only by `npm install`, so it is the one left behind. Because `android/` is tracked, EAS reads
  the *native* values and ignores `app.config.ts`. The files are listed in
  [publishing_guide.md](../../../documentation/resources/publishing_guide.md#release-process),
  and `npm run version:check` catches a miss.
- **`supabase gen types` needs auth and lies about failing.** It requires `npx supabase login`
  or `SUPABASE_ACCESS_TOKEN`, and on failure it **exits 0** while printing a JSON error blob to
  stdout. Any `cmd > file` capture therefore writes the error into the file. The script now
  generates to a temp file, checks the content looks like types, and only then renames. Keep
  that shape if you touch it.
- **Every text file is LF, enforced by `.gitattributes` since 21 September 2026.** Before
  that, 53 files were committed CRLF and one was mixed, and `core.autocrlf` normalised on
  `git add`, so any edit to one of them showed as a whole-file rewrite: `deploymentPipeline.ts`
  changed 88 lines and diffed 796. If a diff is about the size of the file, check endings
  before reading it. Binary types are declared, so `.apk`, `.tfl` and images are never
  touched.
- **An IR flash is invisible to the colour camera.** The RP3 has an IR-cut filter, so a
  project set to the IR flash on a device running the colour slot fires the LED, drains the
  battery and records black night frames. Nothing coupled the two until #321, and it matters
  more since #304 stopped the device switching slots on its own: whatever camera is active at
  deployment time is the one the whole deployment uses. The rule is
  [`utils/flashCameraMatch.ts`](../../../src/utils/flashCameraMatch.ts) and Start Monitoring
  warns; it deliberately does not switch the slot.
- **Never redirect straight onto a tracked file.** The shell truncates the target *before* the
  command runs, so a failure destroys the committed version. This wiped
  `src/types/database.types.ts`, 169 KB down to a 217-byte error blob, and only surfaced two
  steps later as a confusing `schema:generate` crash.
- **Agent worktrees under `.claude/worktrees` start from `main`, not `dev`.** `main` is the
  default branch, so an agent given worktree isolation begins at `origin/main`. Check
  `git log -1` and reset to the intended base before editing. Inside one, `npm test` finds 0
  tests on Windows, because Jest reads the `\.` of `\.claude` in `<rootDir>` as a glob escape:
  pass the five `testMatch` globs from `jest.config.js` with `<rootDir>` swapped for `**`, as
  `npx jest --testMatch "**/src/**/__tests__/**/*.{js,jsx,ts,tsx}" ...`, and check that
  `--listTests` counts every test file on disk. `--testMatch` takes every argument after it as
  another glob, so a file path appended after it runs the whole suite; to run one file, make its
  name the glob, or filter with `--testPathPattern "<name>|<name>"`, a flag, which it does not
  swallow (28 November 2026), or put `--` between the globs and the paths (30 November 2026). In the main checkout Jest also picks
  up the worktrees' copies of every test, so add `--modulePathIgnorePatterns=<rootDir>/.claude/`
  **after** any test paths: the option swallows the paths that follow it and silently turns
  them into ignore patterns. An isolated agent may not run git against another worktree
  (`git -C`, `GIT_DIR` and `GIT_WORK_TREE` are refused), so to carry another worktree's
  uncommitted work over, copy its changed files into your own worktree checked out at the same
  base commit and take the diff there (30 September 2026).
- **A worktree's `node_modules` is usually a junction to the main checkout's.** Unlink it on its
  own (`cmd /c rmdir <worktree>\node_modules`) before `git worktree remove`. A recursive delete,
  such as PowerShell 5.1's `Remove-Item -Recurse`, can follow the junction and empty the real
  one. Inside an isolated agent worktree `cmd /c mklink /J` is refused, and PowerShell's
  `New-Item -ItemType Junction` works. Point the junction at an install whose
  `package-lock.json` matches the branch's: the main checkout is not always on a current branch.
- **A worktree with its own install still borrows the main checkout's packages.** Node, Jest and
  `tsc` walk up the folders looking for `node_modules`, so a module missing from the worktree's
  install resolves from the main checkout's instead of failing. RNTL 13 dropped
  `@testing-library/react-native/extend-expect`; the worktree loaded the main checkout's 12.9
  copy and passed, while a clean install failed every suite with "Cannot find module" (27
  November 2026). After a dependency change that removes or moves a file, check that
  `node -p "require.resolve('<module>')"` points inside the worktree, or verify in a copy outside
  the checkout (`git ls-files -co --exclude-standard` through `tar`, then `npm ci`).
- **R8 optimisation breaks Expo's options objects unless Expo's Kotlin layer is kept.** Release
  builds optimise since #513. Without `-keep class expo.modules.kotlin.** { *; }` in
  `proguard-rules.pro`, every Expo call that takes an options object failed, in release builds
  only: the phone's location ("Failed to get current location") and saving a photo downloaded
  from the camera ("The 3rd argument cannot be cast to type ...WritingOptions",
  NullPointerException). Keeping kotlin-reflect did not help. Jest, `tsc` and debug builds
  cannot see this, and release builds drop the app's own logs (`logger.ts` logs only in
  `__DEV__`), so test any R8 or keep-rule change on a phone. For that, a local release build
  with `applicationIdSuffix '.expo'` on the release buildType installs over the dev app (same
  debug key, data kept), and `npx expo run:android --variant release --no-bundler` loads
  `.env.development` so it points at cloud dev; never commit the suffix (20 November 2026).
- **A release build inside `.claude/worktrees` fails in CMake with "Filename longer than 260
  characters".** The object paths embed the absolute path of each autolinked C++ source, and
  CMake stops shortening them once the folder path passes its limit. A debug build at the same
  depth still fits. Add `externalNativeBuild { cmake { arguments "-DCMAKE_OBJECT_PATH_MAX=259" } }`
  to `defaultConfig` for the local build only, or build from a shorter path; a `subst` drive at
  the project root breaks Expo autolinking, which cannot find `package.json` at a drive root.
  A junctioned `node_modules` makes it worse (sources outside the tree), so copy it for real.
