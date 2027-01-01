# Device Flows: Scanner Routing, Deployment, and Retrieval

> BLE connection mechanics (scanners, auto-connect trust rules, failure signatures) live in [06-BLE-CONNECTIONS.md](./06-BLE-CONNECTIONS.md).

User-facing device workflows covering the full deployment lifecycle: connect → configure → monitor → retrieve. For BLE commands, OP parameters, and hardware testing tools, see [04-ENGINEER-CONSOLE.md](./04-ENGINEER-CONSOLE.md).

---

## Part 1: Scanner Routing (Automated Device Association)

**Components:** `DeviceDiscoveryScreen.tsx`, `ScannerRoutingDialog.tsx`, `useDeviceDiscovery.ts`
**Entry:** Scanner tab (default landing page, auto-scans only when the scanner tab is active via `isActiveTab`)

> [!IMPORTANT]
> The old `PrepareAndTestScreen` has been **removed**. Device configuration and metrics snapshots are captured directly when a user starts a deployment via the `ScannerRoutingDialog`.

### Flow

```mermaid
flowchart TD
    A["Scanner auto-discovers BLE device"] --> B["Auto-connect to first device"]
    B --> R["Find the camera: this phone, the server, or register it"]
    R --> C{"Active Deployment?"}
    C -- Yes --> D{"User has project access?"}
    D -- Yes --> E["Route → End Deployment"]
    D -- No --> F["Show 'Access Denied' dialog"]
    C -- No --> G{"User has projects?"}
    G -- No --> H["Show 'No Projects' dialog"]
    H --> I["Route → Create Project"]
    G -- Yes --> J["Look up last project used"]
    J --> L["Route → Start Deployment"]
```

### A camera this phone has not met

A camera is its Bluetooth address (#685). Android reports the address as the peripheral id.
An iPhone does not: Core Bluetooth gives each iPhone its own id for the same camera, and a row
found by that id split each camera across several rows. So on every connection an iPhone reads
the DevEUI with `get deveui` and works the address out from it (`utils/cameraAddress.ts`): a
credentialed camera's DevEUI is its address, least significant byte first, with `FEFF` after the
third byte. The firmware's default DevEUI, all zeros, no answer or a DevEUI set by hand give no
address. The advertised name is never the identity: an uncredentialed camera advertises plain
`WILD-`, and getting credentials can change the name.

The scanner, signed in, hands every connection to `resolveCamera` (`cameraRegistration.ts`):

1. **No one signed in:** only a row the phone already has is used. With none, "Not signed in",
   and the scanner disconnects.
2. **On the phone, by address**, then by DevEUI (a row an iPhone made under its own id before
   #685, until ww-backend gives it the address). On an iPhone, a row it made under its own id
   that still holds an open deployment, and that the server still shows, is kept for that
   deployment, so it can be ended.
3. **It asks the server** by address or DevEUI (`DeviceService.adoptFromServer`, #451), unless
   NetInfo says the phone is offline, and waits up to 5 s. A row this account may read is
   written to the phone under the server's id, with nothing queued, and the flow carries on
   with it. Every signed-in account but the demo one reads every live camera (ww-backend #346),
   so nothing found means an unregistered camera, or one whose row was deleted.
4. **Otherwise it registers the camera under its address** (`DeviceService.createDevice`),
   which queues its `CREATE`. In no organisation: a camera belongs to none (ww-backend #327), so
   a field user invited to one project registers the camera in their hand (#501). The `CREATE`
   carries the DevEUI as `device_eui` (#536). A refusal, no answer within 3 s, all zeros or the
   firmware's built-in default (`00:80:E1:01:01:01:01:01`, shared by every camera not given its
   own) registers the camera without one; a camera taken from the server in step 3 is asked only
   when its row has none (next section).
5. **An iPhone that gets no address** uses the row it resolved for this peripheral before (its
   map in `cameraPeripheralMap.ts`, kept on the phone and never sent), or a row it made under its
   own id before #685. With neither it registers nothing: "Cannot register this camera", asking
   for an Android phone or for the camera to get its LoRaWAN credentials, and the scanner
   disconnects (Victor, 15 December 2026).

Then an iPhone remembers the row for this peripheral, and moves any row it made under its own id
for this camera, which the server shows no more because ww-backend #474 merged it, onto the row
found (`rehomeDevice.ts`): its deployments and their queued changes follow, and the stale row
is deleted from the phone. That is how an iPhone locked out by the merge repairs itself.

### A camera whose record has no DevEUI

A camera registered before 0.0.72 has no DevEUI on its record, so the server cannot link its
LoRaWAN messages and Start Monitoring deploys it with LoRaWAN off (#619). When the scanner
connects to one, on the phone or taken from the server in step 3, it reads the DevEUI with the
same `get deveui` and the same rules (`fillDeviceEui` in `cameraRegistration.ts`, #620), saves it
on the record and queues a device `UPDATE`, which waits on the phone until a sync gets through;
the server fills a camera's empty DevEUI once (ww-backend #420). A failed read or save is logged
and the connection carries on.

### A camera whose DevEUI is not its record's

A record that has a DevEUI is never changed by the phone. The scanner still reads the camera's
with one `get deveui` per connection, on Android as on an iPhone, and compares the two (#743).
When the camera reports another one, the app says so in a notice, once per camera in each run of
the app, and the connection carries on: nothing is refused. The camera stays usable, but its
LoRaWAN messages may not reach its record, and only wildlife.ai can correct a record's DevEUI.
A refusal, no answer, all zeros or the firmware's default DevEUI is not a difference. The check
proves nothing about the camera itself, because a DevEUI follows from the address.

The Engineer Console connects without any of this, so a camera met only through it has no
device on the phone. The Dev Deployment Test runs the same `resolveCamera` when Start is pressed on
such a camera, and starts nothing if they give it no device (#480). Until then its deployment
was saved with no camera: never uploaded, and never found again by the scanner or the test's
Stop.

Who may read or register a camera is in [the
contract](../../.agents/skills/references/cross-repo-contracts.md). A camera registered here that
the server already has under another id is settled by the push
([03-DATA-AND-SYNC.md](./03-DATA-AND-SYNC.md#a-camera-the-server-already-has)).

### Motion detection and time-lapse put back on connection

The app takes its photos with motion detection (op11) and time-lapse (op7) off, and puts both
back after, because the AI firmware drops a capture that arrives during the camera's own burst
(#684, `capturePause` in [ble.md](../../.agents/skills/references/ble.md)). When the link drops
before they go back, the phone keeps the values it owes for that camera, and the scanner's next
connection to it writes them first, before the steps above (`restoreCapturePauseOnConnect` in
`ble/session/capturePause.ts`). A deployed camera left with motion detection off takes no
photos, which is why this is the second write a connection makes, beside
[the GPS check](#the-cameras-gps-on-connection).

It reads the op table, and writes an op back only while the camera still reads 0, so a value set
since (a deployment, Device Settings, the console) stands. With nothing owed it sends nothing. A
write that does not get through stays owed for the next connection. On a camera routed to End
Deployment the activity log then opens with "Motion detection and time-lapse put back after an
interrupted photo", or with "not put back" and the reason. A deployment, Stop Monitoring, Reset to
Defaults and the Device Check drop what is owed, because each writes op7 and op11 itself. A
connection from the Engineer Console or for an update does not go through the scanner, so it
leaves the values owed; the next photo on that camera pays them as well.

### ScannerRoutingDialog States

The states are `ScannerRoutingState` in
[ScannerRoutingDialog.tsx](../../src/screens/Devices/components/ScannerRoutingDialog.tsx), each
with its dialog.

### Direct Deployment Routing

When a new device is found, if the user has at least one project, the system looks up their most recently used project (from past deployments) and seamlessly bridges directly to the `StartMonitoringScreen` without blocking the user.

---

## Part 2: Starting a Deployment

**Screen:** `StartMonitoringScreen.tsx` (`StartMonitoringDetailsStep`)
**Entry:** Scanner tab → auto-connect → ScannerRoutingDialog → "Start Deployment"

### Flow

```mermaid
flowchart TD
    A["Scanner → ScannerRoutingDialog"] --> B{"Device Routing"}
    B -- "Already deployed" --> C["End Deployment routing"]
    B -- "Ready / New" --> D["StartMonitoringDetailsStep Screen"]
    
    D --> E["Load Project & Device data"]
    E --> G["User fills form"]
    G --> H{"Software behind?"}
    H -- Yes --> I["Software update banner (optional)"]
    I --> G
    H -- No --> J{"Tap 'Start Monitoring'"}
    J --> K["Pipeline: Role check → Server check → AI Model → Time Sync → Snapshot → DB Record → Reset OPs → Configure"]
    K --> L["Live Monitor (DeploymentMonitorView)"]
    L --> M["User taps 'Disconnect'"]
    M --> N["Navigate to Home"]
```

### BLE Initialization

BLE initialization happens **upstream** in the Scanner connection flow, and the results reach this screen via the `initPayload` navigation parameter. Connecting is **read-only**: it sends six commands and writes nothing (since #268, Sep 2026; it used to send thirteen, including a factory reset), plus `get deveui` before them when the phone has no DevEUI for the camera ([Part 1](#a-camera-this-phone-has-not-met), #536, #620). A connection writes in two cases only: motion detection and time-lapse that an interrupted photo left off ([Part 1](#motion-detection-and-time-lapse-put-back-on-connection), #684), and on a camera with an open deployment, [its GPS](#the-cameras-gps-on-connection) (#601):

| Step | Commands | Notes |
|---|---|---|
| `useBleInitialization` | `selftest`, `setutc`, `battery` | There is **no SD card command**: SD status is bit 11 of the self-test bitmask, and battery level is bit 0 plus the `battery` command |
| AI wake | `AI info` | Up to 3 attempts; the Himax is asleep until something addresses it. The only Himax wake on connect |
| Post-wake health | none sent | The Himax broadcasts `Error bits = 0x....` on every wake (on the bench, 60 ms after `Wake`). The shared `selfTestCache` (`src/ble/protocol/selfTestCache.ts`) hears every such line; `useDevicePreDeploymentChecks` waits up to 1.5 s for the one that follows its `AI info` wake and only sends `selftest` if none came. On firmware with Seeed #290 a warm wake's first reading is provisional (bit 15, sent before the SD card is mounted) and the final one follows within 0.7 s; the wait is for the final one. If only a provisional reading arrives and `AI info` did not read the card, Start Monitoring warns that the card was not checked, without blocking (#521). The Capture Picture and camera-readiness checks read the same cache, so a console flow entered after a wake sends no `selftest` either |
| Version checks | `ver`, `AI ver` | Once each. The screen trusts this snapshot; it re-queries only on focus return after a firmware update or on pull-to-refresh |

> [!WARNING]
> **The pre-wake `selftest` and the post-wake broadcast answer different questions.** The
> first runs before the Himax is awake, and at that point the BLE processor still has every
> AI-processor bit (8-15) preset to 1; `useBleInitialization` masks the whole range as
> stale. Only the bits after `AI info` wakes the Himax can show real camera or SD card
> faults. Anything reading self-test bits must know which of the two it is looking at.

> [!NOTE]
> **A deployed device never reaches any of this.** `useDeviceDiscovery` checks
> `getActiveDeploymentForDeviceId` first and routes an active deployment straight to Stop
> Monitoring. Active means started with no end, the server's rule (`deploymentStatus.ts`,
> #681): a started deployment that has an end is ended, whatever its status says. That is the
> phone's own record; an open deployment the phone does not hold is asked of the server when
> the user taps Start Monitoring (#448, below).

**The factory reset happens once, in the Start Monitoring pipeline** (`pipeline.resetOps`, step 5 below), after the user has decided to deploy. It is the guarantee that nothing leaks from a previous deployment or an Engineer Console session (test-mode bits, extended inactivity timeout, flash overrides, intervals). A refused write there aborts the deployment; it is not a warning. The reset writes `FACTORY_DEFAULTS`, which since #304 holds `SLOT_SWITCH` (OP 26) = 0 and `AE_CHECK_INTERVAL` (OP 24) = 0, so **a deployment stays on the camera it started on** and schedules no periodic light wake. It was the other way round until then, and every camera the app had touched switched images on the light verdict. Since 15 December 2026 the one exception is a project whose flash is the light sensor with the IR LED, on a camera whose `AI slots` shows both images and whose AI build carries the switching guards (one of `DAY_NIGHT_AI_BUILDS`, or its light check sends `level = N`): the configuration writes OP 26 = 1 and OP 24 = 30 after the reset, so the camera runs black & white with the IR flash at night and colour by day (`dayNightSwitch.ts`). See [Light-Sensor.md](../resources/Light-Sensor.md).

On this screen:
- `isInitializing` is hardcoded to `false` (initialization is already complete)
- `initErrors` displays any warnings from the upstream checks (e.g., LoRaWAN connectivity). A fault is listed under "Hardware:" and the banner asks for a report; a minor line (a low battery, a card nearly full, `utils/initWarnings.ts`) is not, and a banner of minor lines only has **Dismiss**, which holds until a new line arrives. Until 26 October 2026 every line asked for a report, and people reported their batteries
- **Settings file damaged (self-test bit 12):** from BLE 0.30.64 the camera keeps bit 12 in every reading until it has been reported, by an acknowledged LoRaWAN uplink or by the app. Once the banner has shown it, the screen sends `selftest ack` with the reading the checks found, in the background and once per reading (`useSelfTestAck`). The line stays on the banner until the person leaves the screen; the reply, `Error bits = 0x....` after the clear, only goes to the log, and the next connection's reading has no bit 12. Older BLE firmware is sent nothing, `Unrecognised` counts as done, and the server is not told (Victor, 29 and 30 November 2026; #589). The Device Check does the same once its results are on screen
- `useBleSession` + `useBleActions` maintain the BLE heartbeat during form entry, but only while the app is in front. Out of the app (the Site Photo's phone camera, a permission prompt) the heartbeat stops, and after 60 s the camera drops the link
- **The link drops during setup:** the screen says so at the top (`CameraDisconnectedBanner`) and offers **Reconnect**: press the camera's middle button, then tap it, and `connectDevice` reconnects to the same camera. Project, notes, site photo, site name and camera height are kept. Until then Camera View, Test Motion Detection and LoRaWAN Signal are off, the battery and SD card popups say the camera is not connected and show their numbers as the last reading, and Start asks for Reconnect. Until #571 an alert came instead, often unseen behind the phone camera, and its OK left the screen and lost the form
- **BLE query optimization:** On screen mount, the firmware versions are resolved silently from `initPayload` rather than actively querying the connected device over BLE. Before #268 the hook re-queried the device whenever the snapshot looked outdated, which on a bench build was every time.
- **Focus state recheck:** When the screen regains focus (e.g., after the operator navigates back from a successful firmware update), the active BLE query `checkStatus()` is run to refresh the firmware status and clear the software update banner automatically. A call while a check runs joins that check rather than starting a second (#613).

### User Form

Since 26 October 2026 the screen has two kinds of box and as little text as possible, with no
card titles or subtitles. Put new explanation in a help text.

- **Input** (`FieldBox` in `components/ui/`): the title sits on the box's top border with a
  question mark right after it, which opens the field's help.
- **Action** (`ActionRow`): a quiet filled button, the neutral surface colour, with the action's
  name centred, a question mark after it, and what it found under the name once it has run, or a
  thumbnail at the right. No icon. Tapping it runs the action in a popup (`ActionDialog`) that the
  operator closes. Filled, so it never reads as an input; neutral, so Start Monitoring stays the
  one button that stands out.

Three panels (`FieldGroup`), a shade lighter than the screen, group what belongs together:
the Project box with its icons; Camera View, Test Motion Detection and LoRaWAN Signal; Notes with
Site Photo. Advanced settings sits below them, outside any panel.

From the top:

| Element | Kind | Notes |
|---------|------|-------|
| Project (`WWSelect`) | Input | Pick or switch the attached project. Dynamically recalculates capture method, sensitivity, and feature icons. It offers only the projects this account [may deploy into](./03-DATA-AND-SYNC.md#key-tables) (#450). When the scanner opened the screen on a project it may not deploy into, that project stays selected with the reason under the field, and Start says it again. Its help explains the feature icons. |
| Feature Icons Row | | Under the Project box, an icon with a word for each setting the project deploys: capture method and sensitivity, flash, pictures per trigger, LoRaWAN, GPS in images, AI model |
| Model readiness line | | Only when the project has a model: "Model ready on this phone", or "Model not downloaded: connect to download". Offline, a start with a model the phone lacks stops unless the camera already carries it (#333). Refreshes when the pre-download lands the files. |
| Camera View | Action | The Watcher's own picture, to aim it (`useCapturePreview`, the same capture as Capture Picture). Tapping takes the picture at once; the popup shows it with Take Another, and the row keeps it as a thumbnail. With nothing written since the camera last woke and op8 at 2 s or more, it captures and transfers without waiting for a sleep in between (see Capture-Picture.md). |
| Test Motion Detection | Action | Activity Detection projects only. Tapping starts a 20-photo test at the project's sensitivity, 19 frames since the first photo is the reference, at the motion interval the deployment writes; the popup shows the 16×16 grid live, and the row then says Motion seen or No motion (a frame counts only if it would have woken the camera, #500). The firmware runs the capture, so it cannot be stopped: Close leaves it running. |
| LoRaWAN Signal | Action | Only if `project.lorawan_required`. Tapping tests whether the network hears the camera, with no phone signal needed and no setting changed: `ping`, and a one-off `join` first when LoRaWAN is off or not joined; the camera's own lines then say whether the network answered and how strong its signal was at the camera. A failed attempt is not the result: the camera tries again by itself, and the test follows it to `Joined.`, an acknowledgement or `... failed after N retries`, the popup and the screen's warning saying "trying again (attempt N)" meanwhile; the popup can be closed, and the result shows on the row (#560). The row says Heard by the network, Weak signal, No gateway answered, Not heard, Busy or No answer, and the popup gives the RSSI and SNR. The screen runs the same test once per connection once the project is chosen, and warns unless the network heard the camera well; a warning never stops the start (#552). It also warns, connected or not, when the camera's record has no DevEUI, because its messages would then reach no project. Such a camera is not tested, from the row or the screen, and is sent neither `ping` nor `join`: the row says Not tested, and the screen adds that the network test was skipped (#619). A join can end with the BLE processor in its RESET state, which drops every command until a power cycle (WILD-JEI5, 3 December 2026, ww-hardware #97). Both read `src/ble/workflows/lorawanPing.ts` (#348) and share a test already under way; the nRF's lines are in the [console guide](04-ENGINEER-CONSOLE.md). Each test sends a real uplink, whose acknowledgement is one of the camera's 10 downlinks a day on The Things Network. Its messages arrive before the deployment starts, so they stay off the deployment; the deployment asks for its own first check-in at the end (step F). |
| Notes | Input | Free text: deployment conditions, observations, bait used. |
| Site Photo | Action | The phone's picture of the Watcher in place, so anyone in the project can find the camera again. Tapping opens the phone camera at once (no gallery since 26 October 2026), and the popup then lists the shots, up to five, with delete. They are stored on the deployment record. |
| Advanced settings | Plain row | Collapsed by default. Contents below. |

Inside Advanced settings:

| Element | Kind | Notes |
|---------|------|-------|
| Site Name | Input | Dropdown of the project's three past deployment sites nearest the phone, or free text for a new site. The nearest is selected by itself only when it is within 200 m of the phone; otherwise the field starts empty and "Select from nearby locations instead" opens the list (#572). Used as both `name` and `locationName` for the deployment record, "Automated Deployment" when left empty. |
| Camera Height (cm) | Input | Height of the lens from the ground |
| Flash brightness | Input | Only when the project's flash is on, in any mode, the light sensor (day/night) included. 5, 10, 25, 50, 75 or 100%, 50% each time the screen opens. Written as op9 (photos) and op22 (motion frames), the same value, for this deployment only: it has no project column. |
| Check Battery Level | Action | The row shows the level read at connection; tapping reads `battery` again. The popup warns at or below 30%. |
| Check SD Card | Action | The row shows the free space; tapping reads `aiinfo` again. The popup says nearly full at or below 10% free. |
| Check Software | Action | Up to date, Update available or Update not finished, for the camera as a whole (#529); no processors, no versions. Update software opens `SoftwareUpdateScreen`. |

**Software update banner** (conditional, #529)

| Element | Notes |
|---------|-------|
| Banner | "Software update available" or "Software update not finished", and **Update software**, nothing else, when `useSoftwareState` says so. A half-done update shows even when the AI processor does not answer, since across Seeed PR #284 that is the state it leaves. Optional: Start Monitoring is never blocked by it. |
| `SoftwareUpdateScreen` | Runs every step the camera needs (`utils/softwareUpdate.ts`): both AI images to the card and image 1 installed, the Bluetooth update, then image 2 installed from the card, or only the steps that are behind ([why that order](../resources/Himax-Firmware-Update.md#with-the-bluetooth-firmware-behind-too)). A transfer that fails changes nothing on the camera, and the next run sends only what the card lacks (#627). The check reads `battery`, `ver`, `AI ver` and `AI slots`, once each, for 30 s at most (`CHECK_TIMEOUT_MS`), with the phone's screen kept on. A camera that did not give both versions gets "The camera didn't answer" and **Try again**, never "up to date", unless this phone's record says an update is half done; one that disconnected gets **Reconnect**. It starts on its own once the camera is read; below 30% battery it asks once, "It's on USB power, update anyway", for every step. One bar across the whole update, with the update's own step line and log lines under it. A stop says "The update stopped. Tap Update software to finish.", and the button reads the camera again and does what is left. |

What counts as behind for the person deploying: older than the catalogue (Bluetooth by release number, AI by build time) or half done. A camera newer than the catalogue reads up to date. An update also reads up to date while its files are not on the phone or a camera's AI build is missing (#437). The per-processor screens, downgrades and single images are the Engineer Console's.

Project settings (capture method, sensitivity, timelapse interval, GPS image tagging, capture flash, pictures per trigger) are inherited from the selected project and displayed as feature icons. The user can switch projects at any time via the dropdown.

### Start Deployment Sequence

When the user taps "Start Monitoring", `handleStartDeployment` in `useStartDeployment.ts` executes a multi-step pipeline. Steps 1–2 and 5–6 are shared with the [Dev Deployment](../resources/Dev-Deployment-Guide.md) flow via `deploymentPipeline.ts`.

**First it asks the phone's roles** whether this account may deploy into the project (`startRefusal` in `deploymentAccess.ts`, #450, [the rule](./03-DATA-AND-SYNC.md#key-tables)). A viewer, an organisation manager with no role in the project, or a phone with no roles synced yet **stops the start** with "Cannot Start Monitoring" and the reason, before the server is asked or anything is written to the camera. It needs no connection. **A project with no capture method is refused the same way** (`captureMethodRefusal`, `utils/projectCaptureMethod.ts`, #561): it would write no capture settings, so the camera would never take a picture by itself.

**Then, before step 1, it asks the server about the camera** (`DeploymentService.checkServerForOpenDeployment`, #448). The server allows one open deployment per camera ([the contract](../../.agents/skills/references/cross-repo-contracts.md)), and the scanner only knows the phone's own. An open deployment on the server that this phone does not hold, or holds and has not ended, **stops the start** with "Already Deployed", naming its project, who started it when the server will say, and when; nothing has been written to the camera. A deployment this account may read (in its projects, in an organisation it manages, or everywhere for a `ww_admin`) is described in full. One in any other project is not readable, so the check then asks `camera_open_deployment` with the camera's Bluetooth id (ww-backend #346), which says whether it is deployed anywhere and in which project, and nothing else: no start date, no person (#502). One this phone has ended, the end not uploaded yet, is not in the way either way. Offline, on a failed read or after 10 s without an answer, it says so in the progress log and carries on. The camera's first `getops`, a read, goes out alongside the question when the location needs no question (below), and nothing is written until the server has answered: the server took 0.6 to 2.7 s on the bench on 15 December 2026, all of it time the camera waited. When the answer came more than 500 ms after the read (`EARLY_OPS_FRESH_MS`), the model sync reads again, for the window below.

**The start asks Android for the 15 ms link** (`requestFastInterval`) at the tap, and gives it back when it ends either way. The camera slows the link to 195 ms 20 s after connecting, so an operator who filled in the form first started at 0.35 s a command instead of 0.14 s: 9.0 s against 4.9 s for the whole start on the bench on 15 December 2026. It asks again after a model copy, because the camera's own request around the transfer wins otherwise: the settings after it ran at 0.4 s a command.

**Last, it checks the location** (#601). The phone asks for its location as the screen opens (with Google Location Accuracy off, Google's dialog asking to turn it on may come once per visit, and No, thanks keeps the fix the phone has, #660), and a deployment started without one has no place on the map (`DeploymentMarker` skips it) and, when the project records GPS in its images, photos stamped 0,0 (A under [Device Configuration](#device-configuration-usedeploymentconfiguration)). A fix within 30 m (`GOOD_FIX_METRES` in `utils/startLocation.ts`) starts as it is. **A worse fix, or one with no accuracy, opens "Where is the camera?"** (`StartLocationPicker`), a satellite map with the pin on the fix and how close the fix is. On #588 an indoor fix placed a deployment two blocks off. Use this location with the pin left where it was keeps the fix; a dragged pin starts there, on the deployment record and on the camera, and the record gets no altitude or accuracy, since neither belongs to the new point (the camera gets altitude 0). Back does not close the map: the start waits on its answer. **With no fix at the press**, the map opens at the phone's last known position, of any age, with **Start without location** as a second button. With no last known position either, or no location permission, it asks "No location" (Victor, 30 November 2026), and the message names the photos only for a project that records GPS in them. **Start without location** carries on with no coordinates. **Try again** asks the phone again, or waits for the request still on the way, and a fix it brings is checked like any other; without one the same question comes back. While "No location" or its Try again is open, `getLocation`'s own "Location Error" and "Permission Denied" alerts stay off (its `showAlert` option), so they never stack on it. Both questions come after every check above, so nobody answers one for a start that is refused anyway, and before the first camera command, because the `getops` that opens step 1 starts the AI processor's 1000 ms window for the model sync.

| Step | Action | Detail |
|------|--------|--------|
| 1 | AI Model Sync | Checks SD card (`dir`) for existing model files before downloading. Only transfers missing files via BLE. Issues `loadmodel` if OPs mismatch, never `erasemodel` first. Retries reference data sync if model not found locally, and **stops the deployment** if the project's model is still missing or has no firmware IDs (#290), or if it is on neither the camera (op14/op15) nor the card and its files cannot be had from the phone's cache or a download (#333), or if the transfer is refused because the camera's BLE firmware is below the [transfer floor](../resources/File-Transfer-Protocol.md#the-ble-firmware-floor) (#289), or if the phone's copy of the model is not a TFLite model, bytes 4 to 7 not `TFL3` (#428). Those four stops come before the deployment is created or anything is written to the device. It also stops when the camera never answers `loadmodel`, after the transfer, because a file the Himax cannot parse halts it (Seeed #241, #428). A failed transfer, or a `loadmodel` the camera refuses, stays a warning. The files are normally already on the phone: the [offline pre-download](./03-DATA-AND-SYNC.md#files-for-the-field) fetches them after each sync. Runs **before** time sync to stay within the firmware's 1000ms IMAGE task inactivity window. |
| 2 | Time Sync | `setutc`, see [BLE Command Reference](./04-ENGINEER-CONSOLE.md#ble-command-reference). Handled by BLE module (not AI processor). |
| 3 | Snapshot Data | Reads `battery`, `network` (if LoRaWAN is on for the deployment, [F](#device-configuration-usedeploymentconfiguration)), and both builds for the record: `ver` and `AI ver`, from the screen's latest reading, which it takes again after Update software, or the connection's when none is passed; unknown or still being read, the camera is asked (#559). `resolveFirmwareIds` (`deploymentPipeline.ts`) finds their catalogue rows, `ver` unpadded (#534); the LoRaWAN message carries no firmware version, so the record is where the website reads it. A build not in the phone's catalogue (it syncs only active rows) is left out |
| 4 | Create DB Record | `DeploymentService.createDeployment()` → `OutboxService` → `SupabaseSyncService` |
| 5 | Reset to Defaults | `pipeline.resetOps()` calls `executeResetToDefaults()`, shared workflow that intelligently resets parameters, skips tracking counters, and clears AI models. It leaves alone every op step 6 writes (`configuredOps` in `useDeploymentConfiguration.ts`, built from the same functions step 6 writes from), so each is written once: the bench on 15 December 2026 saw op6, op8, op16, op17 and op32 written twice on every start. |
| 6 | Configure Device | `pipeline.configureDevice()`, applies [capture method OPs](./04-ENGINEER-CONSOLE.md#capture-method-op-mapping), deployment ID, GPS, the project's capture flash, its pictures per trigger and its detection threshold (C, D and E under [Device Configuration](#device-configuration-usedeploymentconfiguration)). It configures against the op table **`resetOps` returned**, not the pre-reset snapshot |
| 6b | Raw BMP (retired) | The raw BMP option that sat here (OP 18 bit 1) was retired on 21 September 2026 and its code is commented out; OP 18 is not preserved, so the reset leaves it 0. Restoring it means passing `recordRawBmp` to step 6, which doubles OP 5 |
| 6c | Light Verdict and camera | Reads the op table and `AI slots`, and **only measures when something will consume the verdict** (OP 26 or OP 34 = 1). When it does, `pipeline.measureLight()` sends `AI light`, about a second and no photo. When step 1 sent `loadmodel` or `erasemodel`, it first sends `AI dpd` and waits for the camera's `Sleep`, because both switch the RP3 off until the next sleep and the check failed with `No frame` on every RP3 camera whose model was updated (Seeed#231, #686). Reports DARK/BRIGHT, **names the camera this deployment keeps**, and warns when the project's flash does not suit it (#321). Non-fatal |
| 6d | Model Verification | Reads OP 14/15 and says loudly whether the NN is armed, guarding silent modelless starts. Reuses the table 6c already read back rather than asking again: everything between the two is a read, so the second `getop -1` returned identical bytes and cost about 300 ms of every deployment, measured on the bench on 21 September 2026. Falls back to its own read when 6c got nothing. Non-fatal |
| 7 | Live Monitor | Transitions to `DeploymentMonitorView` (remains connected) at once; a fixed 1.5 s pause before it went on 15 December 2026 |
| 8 | Disconnect | User initiates manual disconnect (`dis`) |

> [!NOTE]
> Step 6c used to take a capture unconditionally, purely to refresh OP 25. With the light sensor off that refreshed nothing, and it cost 21 s on the bench on 20 September 2026 when the sensor refused to stream and the firmware swallowed the failure ([#269](https://github.com/wildlifeai/ww-mobile-app/issues/269), [Seeed#231](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/231)). Firmware built without `AI light` still falls back to a capture, because there only a capture runs a check.
>
> Since #321 the step also reads `AI slots` and compares the project's flash LED against the
> camera in the active slot. An IR flash in front of the RP3 colour camera is invisible to it,
> because of the IR-cut filter, so the LED drains the battery and the night frames are black.
> It **warns and never switches the slot** itself. With day/night switching on, a light-sensor
> IR flash is right on either camera, and nothing is said.
>
> Every line the progress dialog shows also goes to the logger, prefixed `[DeploymentLog]`. The dialog auto-transitions to the live monitor when the deployment finishes, so this is the only copy that survives a field report or a bench capture. A clean finish shows only the tick and the title; a finish with more to say, such as a camera that did not answer while a deployment ends, keeps the step and the log (#575).

> [!NOTE]
> Live monitoring after step 7 polls `AI getop 19` once a minute for the stored-image count; the poll is owned by `DeploymentMonitorView`'s single `useDeploymentMonitor` instance, which also feeds the activity log. Each poll wakes the Himax. It makes one attempt, and it stops while the deployment is ending, because it shares the queue with the end sequence (#293).

### OP Factory Reset (`pipeline.resetOps` / `executeResetToDefaults`)

Before applying deployment-specific configuration, the pipeline resets the device via `executeResetToDefaults`, the same shared workflow the Engineer Console's `RESET_TO_DEFAULTS` flow uses, but **not** with the same options.

`pipeline.resetOps()` passes `{ skipIdentityReset: true }`, so it leaves the deployment ID and GPS alone (the very next step, `configureDevice`, sets them). The Engineer Console's manual reset omits that flag and therefore also clears identity, it is the more aggressive of the two.

The shared steps: 

1. `AI getop -1`, [bulk fetch](./04-ENGINEER-CONSOLE.md#op-bulk-fetch-optimization-ai-getop--1) current OPs (also wakes device from DPD)
2. **Skips Tracking Counters**, ignores OPs like `NUM_PICTURES`, `NUM_NN_ANALYSES`, etc., so device lifetime history is preserved
3. **Keeps the AI model**, the pipeline passes `preserveModel: true`, so no `erasemodel` is sent and op14/op15 are left alone; model state belongs to the AI Model Sync step. The Engineer Console's reset omits the flag and does erase a loaded model
4. Diff against `FACTORY_DEFAULTS`, only writes values that differ to save BLE round trips. The pipeline also passes `leaveToCaller`, the ops `configureDevice` writes next (`configuredOps`), which the reset skips so each is written once
5. Clears Deployment ID and zeroizes GPS natively
6. **Returns the resulting op table**, the snapshot with every write applied, so the configure step that follows diffs against what the device now holds rather than what it held before the reset

### Device Configuration (`useDeploymentConfiguration`)

`configure()` performs a single `AI getop -1` bulk fetch at the start, then passes the cached result to each sub-step below. Only parameters that differ from the target value are actually written.

**A. Set Deployment ID:**
```
AI setdid <deployment-uuid>
AI setop 20 0    (reset IMAGES_FILE_INDEX counter)
AI setop 19 0    (reset IMAGES_COUNT counter)
AI setgps 45°30'0.00"_S_167°45'0.00"_E_320.50_Above   (if recordGpsInImages is enabled)
AI setgps 0°0'0.00"_N_0°0'0.00"_E_0.00_Above           (if recordGpsInImages is disabled / privacy mode)
```

`formatGPSString` owns this format everywhere, the reset's zeroing included. The firmware turns
underscores into spaces and needs six fields; the decimal `lat,lng,alt` sent here before #315 was
one token it discarded, while still answering `Device GPS set`.

A camera on its way to sleep refuses `setdid`, `setgps`, `setop`, `md`, `AI light` and
`AI capture` with `Error: going to sleep, try again.` and sets nothing (Seeed #207, #296). No step
here handles it: the command layer sends the same command again after each of the camera's
`Sleep`s, three times at most, and only then fails the step with the refusal. The same rule
covers ending a deployment and Update software's file transfers and `AI firmware`
([BLE_Architecture.md](../resources/BLE_Architecture.md), "Sent again after Sleep").

> [!IMPORTANT]
> The legacy OP-based deployment ID approach (`setop 20..27` with UUID chunks) has been removed, firmware no longer supports those parameters. OP 19 and OP 20 are now image directory counters.

**B. Configure Capture Method:** See [Capture Method OP Mapping](./04-ENGINEER-CONSOLE.md#capture-method-op-mapping).

**C. Configure Capture Flash:** the project's four flash columns, written as ops:

```
AI setop 13 <0 none | 1 white | 2 IR>       (FLASH_LED, from projects.flash_led)
AI setop 9 <5 to 100>                       (LED_BRIGHTNESS in percent, from Start Monitoring; only with an LED chosen)
AI setop 22 <the same>                      (MD_FLASH_BRIGHTNESS_PERCENT, so motion frames are lit like the photos)
AI setop 34 <0 off | 1 light sensor | 2 always on | 3 time of day>   (FLASH_MODE, from projects.flash_mode)
AI setop 35 <minutes after midnight UTC>    (time-of-day window start; 0 in every other mode)
AI setop 36 <minutes>                       (time-of-day window length; 0 in every other mode)
```

The mapping between column values and op values lives in one place,
[`src/utils/projectFlash.ts`](../../src/utils/projectFlash.ts). Mode `off` writes
op13 = 0 as well, because the firmware's `ledFlashIsActive()` gate also arms the
STROBE-driven IR that lights motion frames at night: a project that wants no
flash wants that closed too. Firmware that reports fewer than 37 parameters has
no flash mode, so only the LED and its brightness are written there.

A new project starts on `light_sensor` with the `ir` LED (`NEW_PROJECT_FLASH_MODE`, since 28
December 2026), the pair that asks for day/night switching. Existing projects keep what they
hold, and a row with no valid value still resolves to `off` (`DEFAULT_FLASH_MODE`).

The brightness is the one flash setting the project does not hold: it is chosen on
Start Monitoring, under Advanced settings, for each start, 50% unless changed
([`captureFlashBrightness.ts`](../../src/utils/captureFlashBrightness.ts)), and it goes to
op9 and op22 alike. Before 0.0.78 op9 stayed at the reset's 5, so every deployment took its
photos at 5%, too dim to light the scene at night in the December 2026 field trial. The
reset now writes 50 to both.

Until #282 no step wrote either parameter, so every deployment ran with the
flash off and no night IR. The reset before this step writes op13 = 0 and
op34 = 0, which is why step 6 must diff against the post-reset table: against
the older snapshot, a device that already held the project's flash before the
reset would have had both writes skipped and stayed dark.

Before writing, `configure()` calls `flashHold.forget` and `flashLedHold.forget`.
The Engineer Console's motion test holds op34, op13 and op9 when it tests with a
flash, and a test that dropped its link leaves their originals owed for the next
test to pay. The project's LED can be the one that test held, so without the
`forget` a later motion test would take the project's flash off a deployed camera.

**D. Configure Pictures per Trigger:** the project's two burst columns, for motion
and timelapse alike, and the OP 8 they need (#317):

```
AI setop 5 <1 to 10>       (NUM_PICTURES, from projects.photos_per_trigger; twice that with the raw BMP)
AI setop 6 <200 to 2000>   (PICTURE_INTERVAL in ms, from projects.photo_interval_milliseconds)
AI setop 8 <OP 6 + 1000>   (INTERVAL_BEFORE_DPD in ms, when OP 5 is above 1; otherwise it stays 1000)
```

The mapping lives in [`src/utils/projectBurst.ts`](../../src/utils/projectBurst.ts),
and the deployment log says `Pictures per trigger: 3, 1000 ms apart (awake 2000 ms)`,
or `Pictures per trigger: 1 (awake 1000 ms)`, where the awake figure is the OP 8
written. The project counts the JPEGs the user sees. With the raw BMP recorded the
firmware alternates JPEG and BMP through the same count, so OP 5 is doubled; Start
Monitoring records JPEG only since 21 September 2026. OP 5 is in
`RESET_PRESERVED_OPS`, so the reset leaves the card's old count, and OP 6 is reset
to 500, which is why both are written here.

OP 8 is raised because the firmware sleeps while it waits for the next picture once
OP 8 has run out, and the rest of the burst is lost
([Seeed#208](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/208),
`handleEventForWaitForTimer` in `image_task.c`; its `config_file.md` says OP 6 must
be less than OP 8). The capture method (B) writes 1000 first, and this step comes
after it so its value is the one that stays; each write is recorded in the table the
later steps compare against. Nothing after it in the deployment writes OP 8. The
cost is battery: the camera stays up a second past the interval after every
trigger. Before writing, `configure()` calls `keepAwake.forget`, so a hold still
open on the screen (the motion test) or a restore owed by a dropped link cannot
put 1000 back later. The Dev Deployment Test screen writes its own OP 5 and leaves
OP 6 at the reset's 500 and OP 8 at 1000.

**E. Configure Detection Threshold:** the project's `detection_threshold_pct`, as the
model's threshold (#342):

```
AI setop 16 <50 to 99>   (MODEL_THRESHOLD, projects.detection_threshold_pct unchanged)
```

The mapping lives in
[`src/utils/projectDetectionThreshold.ts`](../../src/utils/projectDetectionThreshold.ts),
and the deployment log says `Detection threshold: 57% (op16 57)`. Since Seeed PR #289
OP 16 is a percent, 0 to 100: a frame is a detection when the model is at least that
sure of the target class (#520). The column's 50 to 99 CHECK is mirrored, and a value
outside it deploys as 57.

Firmware before that PR read OP 16 as the model's raw int8 output, probability
(q + 128) / 256, and the app wrote `ceil(pct * 2.56) - 128`. The app cannot tell the two
apart, since the AI `ver` reply is only a build stamp, so an app with this change on
older firmware runs the default 57% at 72%: stricter, not broken. The release order
covers it: the app reaches the stores before firmware with that PR reaches the
production catalogue.

The reset (step 5) has just written 60, the firmware's own default, so the column
default 57% is always written here, and a project at 60% writes nothing. Until #342
nothing else wrote OP 16, so a threshold set on the bench was lost at the next
deployment. It is written whatever the model; with none on the device the
firmware never reads it. The Dev Deployment Test screen writes the selected project's
threshold the same way.

**F. Configure LoRaWAN:** the project's `lorawan_required` and its check-in period
`lorawan_ping_minutes`, as the LoRaWAN ping period (OP 32, `LORAWAN_PING_MINUTES`, agreed
with Charles Palmer on 6 October 2026):

```
AI setop 32 240   (LoRaWAN required: the project's period, every 4 hours by default, #532, #551)
AI setop 32 0     (not required: never try to join, so no join failures without a gateway)
AI setop 32 0     (required, but no DevEUI on the camera's record, #619)
```

A camera with no DevEUI on its record is deployed as in a project without LoRaWAN
(`deploymentLorawanOn` in `projectLorawanPing.ts`, Victor, 3 December 2026): its messages
would reach no project, and a join it made on its own could leave its BLE processor stuck
in RESET as the LoRaWAN test's did (above). No `network` read, OP 32 = 0, 0 on the
record, so the website and the Remote check-in card show LoRaWAN off rather than Silent,
and no first check-in; the log says "LoRaWAN: off for this deployment, the camera has no
DevEUI on its record" instead, and the registration warning stays on the screen. Stop
Monitoring's final check-in then gets `LoRaWAN is off` and says nothing.

The period is set on the website, 60 to 1440 minutes, and the app's project form has no
control for it, so a project made in the app gets the column default, 240 (ww-backend
#407). Every 4 hours is the period ww-hardware PR #81's firmware is designed for: it sends
at most one detection and one health event per period. A missing or out-of-range value
deploys as 240 ([`src/utils/projectLorawanPing.ts`](../../src/utils/projectLorawanPing.ts)).
The reset (step 5) has just written 720, the factory default, and a reset still does.
`deploymentPingMinutes`
(`useDeploymentConfiguration.ts`) decides the value, and the deployment record carries the
same one as `lorawan_ping_minutes`: the camera no longer sends its ping period, and the
server judges silence from it (ww-backend #372). Firmware without the flash mode (OP 34)
gets nothing written and records nothing. The Dev Deployment Test screen writes its own
LoRaWAN switch the same way, at the selected project's period, and off for a camera with
no DevEUI on its record.
Firmware without the flash mode (OP 34) is left alone: before ae_review OP 32 was
`CAM_RESOLUTION`, the hi-res switch, and the reset skips it there too.

The last step of a deployment that turns LoRaWAN on, in both flows, is a `ping`
(`requestLorawanCheckIn` in `lorawanPing.ts`), so the camera's first check-in lands on the
new deployment. Without it a camera that had already joined, through the LoRaWAN Signal
test's one-off join or an earlier deployment, would only restart its check-in timer when
OP 32 changed (`handleLorawanConfigChange` in ww-hardware `stateMachine.c`), and send its
first check-in a whole period later. A camera that has not joined answers `LoRaWAN is off`
or `Not joined yet.` and sends its first check-in itself straight after it joins. Only the
reply is awaited, and it never fails the deployment (Victor, 27 November 2026).

---

## Part 3: Ending a Deployment

**Screen:** `StopMonitoringScreen.tsx` (`StopMonitoringDetailsStep`)
**Entry:** the scanner, which routes a camera with an open deployment on this phone here ([Part 1](#flow)).
The Monitoring Summary, opened from a map marker or a project's devices, shows the camera's last
LoRaWAN check-in (`RemoteCheckInCard`, states in
[`cameraHealth.ts`](../../src/utils/cameraHealth.ts), #546), and its Connect opens the scanner already searching (#575).

### Flow

```mermaid
flowchart TD
    A["Scanner connects (Part 1)"] --> B{"Active deployment on this phone?"}
    B -- No --> C["Start Monitoring (Part 2)"]
    B -- Yes --> D["StopMonitoringDetailsStep Screen"]
    
    D --> E["BLE Initialization (shared hook)"]
    E --> F["Show Deployment Info + Retrieval Notes"]
    F --> G{"Tap 'Stop Monitoring'"}
    G --> H{"Device connected?"}
    H -- No --> I["Offer 'Force End (DB Only)'"]
    H -- Yes --> J0["Final LoRaWAN check-in"]
    J0 --> J["Clear Deployment ID"]
    J --> K["Clear GPS"]
    K --> L["Update DB Record"]
    L --> L2["Turn LoRaWAN off"]
    L2 --> M["Quiesce Device"]
    M --> N["Disconnect"]
    N --> O["Navigate to Home"]
    
    I --> P["Update DB only, skip BLE"]
    P --> O
```

Stop Monitoring asks for end notes first: one **Notes** box, its examples behind its question
mark, then Cancel or Confirm Stop (26 October 2026). Return adds a line, so a tap outside the box
closes the keyboard, and on iOS the buttons sit above the keyboard while it is open (#610).

### The camera's GPS on connection

One of the two writes a connection makes, the other being
[motion detection put back](#motion-detection-and-time-lapse-put-back-on-connection) (#601,
decided by Victor on 6 December 2026). When the scanner
routes a camera here and the deployment's project records GPS in its images, it sends
`AI getgps` after its own checks and before this screen opens, and `AI setgps` with the
deployment's point when the camera's is more than 1 m away (`checkCameraGpsOnConnect` in
`ble/workflows/cameraGps.ts`). That puts right a camera still stamping a location corrected
since its start, on this phone or on the website ([Part 4](#part-4-correcting-a-deployments-location)).
The activity log then opens with "Camera GPS set to the deployment's location", or with
"Camera GPS not checked:" and the reason when a command did not get through; the next
connection asks again. A project with GPS off is sent nothing, so its camera keeps the 0,0 the
start wrote, and a deployment with no point sends nothing either. Neither does a connection whose
own checks failed, nor the Engineer Console, Device Check or an update, which do not go through
the scanner's routing.

The firmware prints each fraction with `%d`, so `6.05` seconds come back as `6.5`
([the contract](../../.agents/skills/references/cross-repo-contracts.md)). A reply that is exactly what the deployment's point prints is in
step; otherwise every value the reply can stand for must be within 1 m, altitude included. Each
command is tried once: a camera that does not answer costs the BLE processor's
`AI processor not responding`, about 10 s, before this screen opens.

### Who may end it

Before the sequence, and before Force End is offered, the phone's roles are asked whether this
account may end the deployment (`endRefusal` in `deploymentAccess.ts`, #450,
[the rule](./03-DATA-AND-SYNC.md#key-tables)). A viewer, or a member ending someone else's,
gets "Cannot End This Deployment" naming who can, and the camera is not touched. The monitor view says it when Stop Monitoring is pressed,
before the notes, and the disconnected view shows it in place of the Force End text. The
scanner still routes such a user here (it checks only that the project is on the phone), and
"Disconnect & Continue Monitoring" still works. Stop Monitoring on the live monitor after a
start, and the Dev Deployment Test's End deployment, ask the same.

### End Deployment Sequence

`endDeploymentSequence` in `useMonitoringActions.ts`, for Stop Monitoring here and on the live
monitor after a start, and for the Dev Deployment Test's End deployment, which skips step 8.
A single [bulk fetch](./04-ENGINEER-CONSOLE.md#op-bulk-fetch-optimization-ai-getop--1) in step 2
is cached, and steps 6 and 7 read it.

| Step | Progress | Action | BLE Command |
|------|----------|--------|-------------|
| 1 | 0.1 | Final LoRaWAN check-in | `ping`, then wait for `Uplink message acknowledged.`, [below](#the-final-lorawan-check-in) |
| 2 | - | **Bulk Fetch OP Parameters** | `AI getop -1` → cached for steps below |
| 3 | 0.2 | Clear Deployment ID | `AI setdid` with the all-zero id (`setdid(null)`); a failure is a warning |
| 4 | - | Clear GPS | `AI setgps` with `formatGPSString(0, 0, 0)`, see A under [Device Configuration](#device-configuration-usedeploymentconfiguration) (non-blocking) |
| 5 | 0.3 | Update Database | `DeploymentService.endDeployment()` |
| 6 | 0.6 | Turn LoRaWAN off | `AI setop 32 0`, only where the cached op 32 is above 0 |
| 7 | 0.6 | Quiesce Device | `quiesceDevice` with `isEndDeployment: true`: `AI setop 11 0` and `AI setop 7 0` where the cached ops differ; one failing does not skip the other, and either failing is a warning (#607) |
| 8 | 0.8 | Disconnect | `dis` |

> [!IMPORTANT]
> **The end's quiesce** (`isEndDeployment: true`) stops the motion and timelapse triggers and
> leaves op10 alone: it skips the camera enable `quiesceDevice` otherwise ends with.

> [!NOTE]
> **The camera's steps are best effort and capped** (#293), through `createEndDeploymentSession` in `src/ble/session/endDeploymentSession.ts`. The bulk fetch is a probe: one attempt, no retry. The first step the Himax does not answer gives up on the camera, and every later `AI` step is skipped without being sent. All of them together get 20 s, counted from the bulk fetch. `ping` and `dis` are exempt, because the nRF answers them itself. A step the camera refuses on its way to sleep, as `setdid` did on WILD-W3CL (PR #564), is sent again on the camera's `Sleep` (see A under [Device Configuration](#device-configuration-usedeploymentconfiguration)), inside the same 20 s. When the camera is given up on, the dialog says "Camera not answering" at once and ends on "Ended. The camera did not answer, so it keeps taking pictures", held for 6 s instead of 1.5 s: the record is ended, but the camera keeps this deployment's settings and goes on capturing. Before this, a camera asleep in its motion loop cost each step its full timeout and retries, about 40 s under a "Disconnecting" spinner (bench, 5 September 2026).

### The final LoRaWAN check-in

A deployment with LoRaWAN on ends with a final check-in, then LoRaWAN off (#557), so the
website learns of the collection at once instead of at the phone's next sync, and the camera
stops checking in once it is in someone's bag. `sendFinalLorawanCheckIn` in `lorawanPing.ts`:

- **The `ping` decides.** The nRF answers `LoRaWAN is off` while op 32 is 0: nothing is sent,
  and the log says nothing about LoRaWAN.
- **The record ends after the acknowledgement**, so the check-in has arrived before the end can
  reach the server, and ww-backend links it (#406). The server links a message to the deployment
  open when it arrives, so one that arrives after `deployment_end`, but before the phone's sync
  takes the end there, is linked too.
  `Busy` means the camera is already sending, and that message's acknowledgement does as well.
- **One retry, then it carries on.** A first `NOT acknowledged` waits for the camera's own
  retry, about 5 s later; the stop then turns LoRaWAN off, which ends any further retries
  (#560).
- **No acknowledgement ends it anyway.** `NOT acknowledged` twice, 30 s of silence, `Not joined yet.`
  or no answer: the log says "LoRaWAN: the final check-in did not get through", with the
  reason, the end carries on and turns LoRaWAN off, and the website learns of the end at the
  next sync.
- **Each final check-in is one of the camera's 10 downlinks a day** on The Things Network.
  Starting a deployment writes op 32 again ([step F](#device-configuration-usedeploymentconfiguration)).

### Force End (Disconnected Device)

If the device is not connected, the user can "Force End (Database Only)":
- Updates the monitoring record without BLE commands
- Device must be manually reset later (e.g. via [Engineer Console](./04-ENGINEER-CONSOLE.md))

**Deployment Status IDs:** `1 = Deployed (Active)`, `2 = Recovery (Ended)`, `3 = Failed`

---

## Part 4: Correcting a deployment's location

**Screen:** `DeploymentLocationScreen.tsx` (`DeploymentLocation`)
**Entry:** **Correct location** on the deployment of the Monitoring Summary, open or ended. It is
there for a member, a project admin or a `ww_admin`, and not for a viewer (`locationRefusal` in
`deploymentAccess.ts`), as `set_deployment_location` allows; the screen asks again and tells a
viewer why not.

A correction is for a point recorded wrong, an indoor fix or a pin left in the wrong place. A
camera that moved is a new deployment, so a pin left more than 500 m from the stored point says
"If the camera was moved, end this deployment and start a new one." Saving it anyway is allowed.

- **The map** is Start Monitoring's ("Where is the camera?", `PinMap`): satellite, one pin on the
  phone's fix and how close the fix is. With no fix the pin starts on the stored point, and Save
  waits for a drag; with neither, the screen says so. The phone is asked without Google's
  Location Accuracy dialog (`mayShowUserSettingsDialog: false`, #660), and a viewer is not asked.
- **Changed by** names who made the last correction and when, from `location_changed_by` and
  `location_changed_at`, pulled with the deployment.
- **Save** keeps the fix as it is, altitude and accuracy included, or the dragged point with
  neither (`pinnedLocation`). `DeploymentService.correctLocation` writes it to the phone and
  queues one UPDATE with the point whole and `location_changed_at`, which works offline; the
  server takes it through `set_deployment_location`, where the later correction wins
  ([the contract](../../.agents/skills/references/cross-repo-contracts.md)).
- **The camera** gets the new point with `AI setgps` when it is connected, the deployment is open
  and the project records GPS (`sendCorrectedGps`). Otherwise, or when the camera does not take
  it, [its next connection](#the-cameras-gps-on-connection) does.

There is no way back to the phone's first fix: the server's `location_data` would hold it, but
the app has never sent it, so it is empty for deployments started on a phone.

---

## Troubleshooting

### Scanner Routing

| Issue | Cause | Fix |
|-------|-------|-----|
| Dialog not appearing | Device timeout | Clear app data or re-connect |
| "No Projects Found" | User has no projects in current org | Create a project first |
| "Cannot register this camera" | From the Dev Deployment Test's Start: the phone could not save the camera's row ([above](#a-camera-this-phone-has-not-met)) | Connect once from the scanner, then try again |
| Infinite connect loop | Navigation guard not reset | Fixed via `hasNavigatedRef` in `useEngineerConnect` |

### Start Deployment

| Issue | Cause | Fix |
|-------|-------|-----|
| "Where is the camera?" | The phone's fix was worse than 30 m, or it had none but knew a last position | Drag the pin to the camera on the satellite map, then Use this location. Leaving the pin where it is keeps the fix. Nothing was written to the camera. |
| "No location" | The phone had no location fix and no last known position when Start Monitoring was pressed: location off, permission refused, or no signal (dense canopy) | Try again, after moving into the open if need be. Start without location leaves the deployment off the map, and its photos without GPS when the project records it. Nothing was written to the camera. |
| "Deployment Initialisation Failed" | Device handshake timeout | Re-connect and keep phone close |
| "Failed to Set Deployment ID" | BLE write error | Keep phone within 1m; app falls back to GPS-only |
| "SD Card Missing or Unreadable" | Stale selftest bits (false positive) | App now masks stale AI bits (8-15) before AI processor is woken. If warning persists after reconnection, the SD card is genuinely missing, or was put in while the camera was on (next row). |
| "SD Card Missing or Unreadable" stays after the card is put back | A card inserted into a powered camera is never mounted: the warm boot fails FatFS `disk_initialize` with `FR_NOT_READY`, and bit 11 stays set on every wake | Power cycle the camera (unplug it or remove the battery), then reconnect. Checking again cannot clear it. Every message that reports bit 11 says so since #325. |
| "SD Card Missing or Unreadable" stays after a power cycle, with the card in | The card has no FAT32 filesystem: formatted exFAT on a PC, or left blank by a format the AI watchdog cut short (Seeed #313). Bit 11 cannot tell this from no card | Format the card as FAT32 on a computer, or use a new card, then power cycle the camera and reconnect. Formatting erases every photo on the card; the settings survive in flash. The app does not format cards ([why](../../.agents/skills/references/traps.md)). |
| "Motion Detector Camera Error (Bit 9)", "Night-IR sensor (HM0360) not responding" | The HM0360 did not answer at boot. On the bench the usual cause was it not starting at power-on (Seeed #57, 6 of 22 runs on 14 October 2026). Restarting the AI processor does not clear it, because the HM0360 stays powered | Power cycle the camera, then reconnect. If it stays, check the HM0360 ribbon with the camera off. Every message that reports bit 9 says so since #477. |
| "AI model update FAILED" | The files were on the phone but the transfer to the card failed, or the camera refused the `loadmodel`. The deployment carries on and records without classifying | Reconnect with the phone close to the camera and run the deployment again. |
| "This project's AI model "..." is not a TFLite model" | The model's file in storage is something else, such as a ZIP archive (the dev backend's model `d0000000-...-0000000000a1` on 8 October 2026). Loading it would halt the camera (Seeed #241) | Replace the model's file with the TFLite model itself. Nothing was written to the camera, and downloading again brings the same file. |
| "The camera did not confirm it loaded this project's AI model" | `loadmodel` went unanswered. The usual cause is a model file the Himax could not parse, which halts it: it answers commands but never captures or sleeps (Seeed #241) | Power cycle the camera (unplug it or remove the battery), reconnect and start again. No deployment was created. |
| "This project's AI model ... is not on this phone" | The model did not come down with the reference data: phone offline, or the model is not `validated` or `deployed` | Get the phone online and start again, which syncs first. If it persists, check the model's status on the website. |
| "The camera's software is too old for this model. Update software, then start monitoring." | The model has to be sent to the card and the camera's BLE firmware predates the relay FIFO the transfer needs ([the floor](../resources/File-Transfer-Protocol.md#the-ble-firmware-floor)). The Engineer Console's file tools say it in full: "This camera's BLE firmware is ..., and sending files to it needs ... or later" | Update software, then start again. Nothing was written to the camera. |
| "This project's AI model "..." could not be downloaded" | The model is not on the camera or its card, and the phone could not download its files. Offline, it was assigned after the phone's last sync, the pre-download had not finished, or the project is not kept in Settings, Offline (a project nobody has set is kept only once this phone has seen it with an active deployment, #345); online, the download itself failed | Check the connection, wait for the sync (the Start Monitoring screen then says "Model ready on this phone"), and start again. Before going out of signal, switch the project on in Settings, Offline. Nothing was written to the camera. |
| "Cannot Start Monitoring": "You are a viewer in ..." or "You are not a member of ..." | This account may not deploy into the project: a viewer, or an organisation manager with no role in it (#450). The server would refuse the deployment | A project admin makes you a member, or pick a project you are a member of. Nothing was written to the camera. |
| "Cannot Start Monitoring": "Your roles have not reached this phone yet ..." | No role of this account is on the phone, so it cannot tell | Connect so the app syncs, then start again. |
| "Already Deployed": "This camera is still deployed in ..." | The server has an open deployment on this camera that this phone does not hold: another user's, one started on another phone and not pulled yet (#448), or one in a project this account is not in, named but without who or when (#502) | Whoever runs that deployment ends it. If it is yours, sync, then reconnect: the scanner sends the camera to End Deployment. Nothing was written to the camera. |

### End Deployment

| Issue | Cause | Fix |
|-------|-------|-----|
| "Warning: Config clear partially failed" in the log | The camera did not confirm `setdid`; the end carried on | Clear it with the reset in the [Engineer Console](./04-ENGINEER-CONSOLE.md) |
| "Connection Lost" before end | Device out of range or battery dead | Use "Force End (Database Only)" |
| "Cannot End This Deployment" | This account [may not end it](./03-DATA-AND-SYNC.md#key-tables) (#450): a viewer, a member ending someone else's, or its creator made a viewer since. The server would refuse the end | The person named, or a project admin, ends it. The camera was not touched. |
| "LoRaWAN: the final check-in did not get through" | No gateway in range where the camera was collected, or the camera not on the network | Nothing to do: the deployment ended and LoRaWAN is off. The website shows the end after the phone's next sync |
| "Warning: LoRaWAN not turned off" | The camera did not confirm `AI setop 32 0` | The camera keeps checking in. Send `AI setop 32 0` from the [Engineer Console](./04-ENGINEER-CONSOLE.md) |
| "Camera not answering" | The Himax did not answer the probe, usually asleep in its motion loop; the record is ended but the camera keeps capturing | Wake the camera with its button, reconnect, and clear it from the [Engineer Console](./04-ENGINEER-CONSOLE.md) |
| "Camera GPS not checked: ..." in the activity log | The camera did not answer `AI getgps` or `AI setgps` on connection | Nothing to do: the next connection checks again. |

### Correcting a Location

| Issue | Cause | Fix |
|-------|-------|-----|
| No **Correct location** on the Monitoring Summary | This account is a viewer in the project, or its roles have not synced | A project admin makes you a member, or connect so the app syncs. |
| "The pin is more than 500 m from this deployment's location" | The pin is far from the stored point | If the camera was moved, end this deployment and start a new one. If the stored point was wrong, Save. |
| "Location saved": "The camera did not take the new location ..." | The camera was connected but did not answer `AI setgps` | Nothing to do: the correction is saved, and the camera gets it at its next connection. |

---

*Last Updated: December 6, 2026*
