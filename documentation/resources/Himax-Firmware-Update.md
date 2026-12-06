# Himax Firmware Update

> **Related**: [File-Transfer-Protocol.md](File-Transfer-Protocol.md) (BLE file transfer for uploading firmware images), [BLE_Architecture.md](BLE_Architecture.md) (BLE command system), [04-ENGINEER-CONSOLE.md](../onboarding/04-ENGINEER-CONSOLE.md) (`AI firmware` command).

## Overview

The WW500 device contains two processors with independent firmware:

| Processor | Role | Update Method |
|-----------|------|---------------|
| **nRF52840** | BLE radio, relay, power management | Nordic DFU (the Bluetooth update, see [DFU Recovery](../onboarding/04-ENGINEER-CONSOLE.md#dfu-recovery-device-firmware-update)) |
| **HX6538** (Himax) | AI inference, camera, SD card | This flow — flash from SD card over BLE |

This document covers the **HX6538 firmware update** — flashing a firmware image (`<filename>.IMG` derived dynamically in 8.3 format or defaulting to `OUTPUT.IMG`) from the device's SD card to the Himax processor's XIP flash.

> [!IMPORTANT]
> **The normal update flashes two images, not one.** The two A/B slots hold the two **camera-variant** builds (RP3 and HM0360), and the device must end up running the variant matching its physical camera. The app sends both images to the SD card, then installs each in turn, see [Dual-Image Update](#dual-image-update-camera-variant-pair). A single-image update happens only from the engineer view's Advanced picker, for an explicit SD filename, an [image picked on the phone](#an-image-from-the-phone) or a build whose other camera has no build in the catalogue. The one-tap update needs both, see [One camera's build only](#one-cameras-build-only).
>
> Budget **~8–9 minutes** for a full pair from the cloud (transfer dominates), or 20–60 seconds per image when it is already staged on the SD card.

---

## Prerequisites

1. **`/MANIFEST/<filename>.IMG`** (e.g., `26520A59.IMG` or `OUTPUT.IMG`) must exist on the device's SD card
2. Device must be **connected via BLE** and responsive
3. **Battery level ≥ 30%** recommended (app warns below this)
4. No other BLE commands in-flight (enforced by transport lock)

> [!NOTE]
> If the specified image is not present on the SD card, the HX6538 responds with `"Firmware update FAILED (error -1). Existing firmware unchanged."` and the existing firmware is untouched.

---

## Architecture

```
┌──────────────────┐     BLE NUS      ┌──────────────┐      I2C       ┌──────────────┐
│   Mobile App     │ ───────────────→  │   nRF52840   │  ───────────→  │   HX6538     │
│                  │ ←───────────────  │              │  ←───────────  │   (Himax)    │
│ FirmwareUpdate-  │   Text strings   │  AI State    │  Binary msg   │  CLI + XIP   │
│ Screen.tsx       │                   │  Machine     │               │  Flash       │
└──────────────────┘                   └──────────────┘               └──────────────┘
```

| Component | Responsibility |
|-----------|---------------|
| **Mobile App** | Sends `"AI firmware <filename> [crc]"`, waits for response, handles UI |
| **nRF52840** | Relays command to HX6538 via I2C, manages AI state machine (wake → selftest → process → sleep) |
| **HX6538** | Reads the target image from SD `/MANIFEST/`, performs CRC verification, erases target flash slot, writes + verifies firmware, updates slot selector |

---

## Sequence Diagram

```
Mobile App                     nRF52840                         HX6538
    |                             |                                |
    |-- "AI firmware <file> [crc]" →|                                |
    |                             |-- wake HX6538 (if sleeping) -->|
    |                             |<-- "Wake 2026-04-22T..." ------|
    |<-- "Wake" ------------------|                                |
    |                             |-- "selftest" ----------------->|
    |                             |<-- "selfTest 0000" ------------|
    |<-- "Error bits = 0x0000" ---|                                |
    |                             |-- "firmware <file> [crc]" ------>|
    |                             |    (Erase → Write → Verify)    |
    |<-- "Firmware update OK..." -|                                |
    |                             |<-- "Sleep 42 41 1 2 ..." -----|
    |<-- "Sleep" (stats) ---------|                                |
    |   (wait for Sleep or 5s)    |                                |
    |-- "AI reset" -------------->|                                |
    |<-- "Forcing reset" ---------|                                |
    |-- "AI dpd" ---------------->|                                |
    |<-- "Forcing DPD ..." -------|    (HX sleeps, resets and boots|
    |<-- "Sleep", then "Wake" ----|     the new slot cold; BLE link|
    |                             |     to nRF survives)           |
```

---

## Mobile App Implementation

### Entry Point

| Screen / module | File | Context |
|-----------------|------|---------|
| Firmware Status | `FirmwareStatusScreen.tsx` | Shows BLE + Himax versions, triggers update; up to date, the button is Reinstall, to flash a build by hand (#575) |
| Firmware Update | `FirmwareUpdateScreen.tsx` | Update progress UI (presentational): the build picker, the SD-card or cloud source, an image from the phone and the transfer cards |
| Update software | `SoftwareUpdateScreen.tsx` | Start Monitoring's one update for both processors, on the same hook |
| **Update orchestration** | `screens/Devices/hooks/useFirmwareUpdate.ts` | **The actual flow:** UART phase listener, progress parsing, slot/transfer logic, and the post-update reset/sleep sequence. Start here when changing behaviour. |

Firmware Status and Firmware Update are reached from the Engineer Console only (Flows → "Update Himax Firmware" or "Firmware Status"). The person deploying updates from Start Monitoring's **Update software**, described in [05-DEVICE-FLOWS.md](../onboarding/05-DEVICE-FLOWS.md#user-form).

Why it sends two images is under [Dual-Image Update](#dual-image-update-camera-variant-pair). Why a low battery blocks it: an update takes minutes of flash writing and two restarts, and a camera that dies part way through a pair is left with its two camera images on different builds. A bench unit on USB reads its battery as a few percent (the USB rail, not a battery), so the update screens offer to go ahead on USB power when the battery reads low.

### Command Registration (`commandRegistry.ts`)

```typescript
aifirmware: createSingleLineCommand<AiFirmwareReply>(
    'aifirmware',
    (filename: string, crc?: string) => crc ? `AI firmware ${filename} ${crc}` : `AI firmware ${filename}`,
    /Firmware update (OK|FAILED)(?: \(error (-?\d+)\))?/i,
    (match) => {
      if (match[1].toUpperCase() === 'FAILED') {
         const errorCode = match[2] ? parseInt(match[2], 10) : NaN;
         const errorMsg = FIRMWARE_ERROR_CODES[errorCode] ?? `unknown error (${match[2] ?? '?'})`;
         throw firmwareRefused(`Firmware update failed: ${errorMsg}`, { kind: 'failed', code: Number.isNaN(errorCode) ? null : errorCode });
      }
      return { kind: 'installed' };
    },
    {
      timeoutMs: 120000,               // 2 minute timeout
      retryPolicy: { maxRetries: 0 },  // Never retry a firmware flash
      idempotent: false,
      isLongRunning: true,             // Pauses heartbeats
      requiresExclusiveLock: true,     // Acquires transport lock
      // The CRC check's refusals, before flash is touched
      failureRegex: new RegExp(`${FIRMWARE_CRC_MISMATCH.source}|${FIRMWARE_CRC_READ_REFUSAL.source}`, 'i'),
      failureError: (line, message) =>
        firmwareRefused(message, FIRMWARE_CRC_READ_REFUSAL.test(line) ? { kind: 'cannot_read' } : { kind: 'crc_mismatch' }),
      // `Error: cannot read '<path>' for CRC check`: usually the card unmounted for the sleep
      sleepRefusalRegex: FIRMWARE_CRC_READ_REFUSAL,
    }
)
```

**Key behaviors:**
- Sends `"AI firmware <filename> [crc]"` over BLE NUS (with CRC validation if provided)
- Waits up to **120 seconds** for `/Firmware update (OK|FAILED)/i`
- All intermediate lines (`Wake`, `Error bits`, progress) are **ignored**
- On `OK` → resolves `{ kind: 'installed' }`; on `FAILED` → throws, and `aiFirmwareRefusal(error)` reads `{ kind: 'failed', code }` with the firmware's error code. The four replies are the type `AiFirmwareReply` in `commandRegistry.ts`, and `aiFirmwareRefusal` reads which refusal an error was from a mark the command put on it, so the update flow never matches the reply's text
- On the CRC check's refusal, `Error: CRC mismatch - file 0x%04X, expected 0x%04X. Flash NOT modified.` or `Error: cannot read '%s' for CRC check (%d)`, it throws at once. Until #374 it waited out the 120 s, and the timeout then ran the pass again
- `Error: cannot read '%s' for CRC check (%d)` is a sleep refusal: an AI processor preparing for sleep has unmounted the card, and nothing was written to flash. `runCommandPipeline` sends the same command again after each Sleep, three times at most, as for every request refused that way ([BLE_Architecture.md](BLE_Architecture.md), Victor, 4 December 2026). A file that is not on the card gets the same line every time, so it fails after the third Sleep
- **No retries** otherwise: a CRC mismatch, a `FAILED` or a timeout is never sent again

### Pipeline Execution

```
┌─ runCommandPipeline ──────────────────────────────────┐
│  1. transportLock.acquire('aifirmware')                │
│  2. bleEventBus.emit(HEARTBEAT_PAUSE, true)            │
│  3. runCommand → writeToDevice("AI firmware <filename> [crc]")│
│     └─ Wait for regex match or timeout (120s)          │
│  4. finally:                                           │
│     └─ bleEventBus.emit(HEARTBEAT_PAUSE, false)        │
│     └─ transportLock.release('aifirmware')             │
└────────────────────────────────────────────────────────┘
```

### Post-Update Reboot

After `"Firmware update OK..."` the app advances to the `rebooting` phase and sends **`AI reset`** (`commandRegistry.aireset`, matches `/Forcing reset/i`, 8 s timeout, no retries) to boot the newly-written slot and reload parameters, then **`AI dpd`**, which brings the sleep the reset waits for forward, as the Device Check does. It then waits, sending nothing, for the `Sleep` and the boot's `Wake` (20 s and 15 s). Every command restarts the inactivity timer, so the fixed 4 s wait and `AI ver` polls that used to follow could hold the restart off and let the next image land on the slot the camera runs from (#374).

`firmware` itself schedules no reset: it moves the boot selector, and the camera starts the new image at its next boot of any kind, a wake from sleep included. Without the reset that is a warm boot, which leaves the slot labelled `unknown`.

> [!NOTE]
> This is `AI reset`, **not** the bare `reset` command. `reset` reboots the nRF52 after disconnect; `AI reset` reboots only the Himax, leaving the BLE link to the nRF intact. A timeout or error here is tolerated and logged — the reset frequently tears down the AI session before a reply arrives.

---

## Dual-Image Update (Camera-Variant Pair)

**Source:** [`useFirmwareUpdate.runHimaxUpdate()`](../../src/screens/Devices/hooks/useFirmwareUpdate.ts)

Slot A and Slot B each hold one **camera-variant** build. `xip_update_firmware_from_sd()` always writes the *inactive* slot and flips the selector, so each flash leaves the device running the image just written. Updating both variants therefore requires two installs, each followed by a restart, and **the order determines which camera the device ends on**. Both images go to the SD card before either is installed (#627, from Seeed's advice of 3 December 2026), so a transfer that fails changes nothing on the camera.

### Pair resolution

1. If the chosen firmware record carries a `cameraVariant`, the app fetches the latest build of the *other* variant via `ReferenceDataService.getLatestHimaxByVariant()`.
2. If no variant is set, it tries to build the pair from the latest RP3 + latest HM0360.
3. If only one is available → single-image update (logged as such).
4. An explicit SD-card filename (a bare string) always takes the legacy single-pass path — the variant cannot be inferred from a filename.

Steps 3 and 4 are reachable only from the Firmware Update screen's Advanced picker; the screen starts the one-tap update only with a build of each camera.

**The latest build is the newest by date.** An AI version reads `WW500_C02 10:56:08 Oct  9 2026`, time of day first, so the release-number sort BLE builds use ordered AI builds by time of day (#457). Every AI lookup in `ReferenceDataService` orders by [`newestAiBuildFirst`](../../src/utils/versionUtils.ts): the day from `build_date`, else from the version, the time of day from the version, and a build with no readable date after every dated one.

### One camera's build only

The pair update needs an active catalogue row for each camera. With one, it cannot start: the update screen names the camera whose build is missing and keeps the button off, and Firmware Status names the same camera, counting the AI processor as neither outdated nor up to date (`classifyHimax` in `utils/himaxFirmwareState.ts`, #437). A sync cannot fetch a build that was never uploaded; the update screen syncs the catalogue each time it opens, so open it again once the build is there.

On cloud dev this follows every ww-backend dev deploy for some seconds: the deploy resets the database, and the Seeed upload job puts the builds back one camera at a time. Elsewhere it follows a failed or late upload of one camera's build.

A camera already on the one build there is still reads up to date.

### Ordering rule

```
AI slots  →  "Active slot 1 running 'RP3 (day/colour)'. Slot A: 'HM0360 (night/IR)', Slot B: 'RP3 (day/colour)'. Auto-switch: off"
```

The app queries `AI slots` to learn the running variant, then installs **the other variant first and the device's current variant last**, so the device finishes on the (now updated) camera it started with. The two images are sent to the card in the same order. An update this phone left unfinished ends on the camera that update started on instead, see [An update that stopped between images](#an-update-that-stopped-between-images).

"Active slot" is the selector, the slot the bootloader starts **next**, not always the one running: `firmware` and `switchslot` move it before the camera restarts. "running" is the camera the running image is built for. A slot's label is written by its image's first cold boot, and `firmware` resets the written slot's to `unknown`, so straight after a write the selected slot reads `unknown` while the other still names the running camera. Labels name a camera, not a build: no command reports the other slot's build.

> [!NOTE]
> On firmware without the `slots` command the query fails, the default order is used, and a warning is logged. Correctness is unaffected — only which camera ends up active.

### The sequence: send both, then install each

Until #627 the update sent image 1, installed it and restarted the camera into it, and only then sent image 2. A transfer that failed after the first install left the two slots on different builds (bench, 3 December 2026), and the 500 KB second transfer had to start just after a restart, when the AI processor is most likely asleep or going to sleep (Seeed issue 305). Now only the short `AI firmware` crosses each restart.

| Step | Phase | Detail |
|------|-------|--------|
| 1. Read the camera | `preflight` | `AI ver` and `AI slots`, and this phone's record. A camera finishing an update, or not running from its selected slot, is restarted first. |
| 2. Check the card | `preflight` | `AI dir` once, then `AI crc <file>` for each image it lists, compared with the release's `crc_checksum` and `file_size_bytes`; for a release with no CRC, with the CRC this phone's last transfer of it computed, from the record. A match is not sent again, whatever the source, so a later run sends only what is missing. Advanced's "Send the files again" skips this step and sends every image. A name `dir` does not list is sent: `dir` lists the camera's current folder, not always MANIFEST. See [below](#flashing-a-file-already-on-the-card). |
| 3. Download | `downloading` | Every image to send, before either transfer. `FirmwareService.ensureFirmwareDownloaded` uses the copy in the phone's cache (`documentDirectory/firmware/`) when it is there at the release's size, which needs no connection. The offline pre-download keeps the latest image of each variant there after every sync, unless Software updates is switched off in [Settings, Offline](../onboarding/03-DATA-AND-SYNC.md#what-the-phone-keeps-settings-offline) (#345), and the pre-flight card says "On this phone: Downloaded" when both are (#333). |
| 4. Send | `transferring` | One `ver`, then `runFileTransferPipeline` for each image into `/MANIFEST/`, back to back. The `ver` reading goes to both transfers (`bleFirmwareVersion`), so the second sends none: AI firmware before Seeed PR 312 goes back to its op8 sleep timer (1 to 2 s) as soon as a transfer ends, so image 2's `FILE_START` must follow image 1's `ftx ack end` with nothing between. One that misses relies on the transfer's start again after Sleep (`ftx err 6`, [ble.md](../../.agents/skills/references/ble.md)). Firmware with Seeed PR 312 stays awake 10 s after a transfer. Each transfer's whole-file CRC16 is that image's `AI firmware` CRC. The pipeline refuses on [BLE firmware below the floor](File-Transfer-Protocol.md#the-ble-firmware-floor). The screen's download and transfer cards name the image being sent, the hook's `passImage` (#436). |
| 5. Install image 1 | `sending` → `flashing` | The slot check, then `AI firmware <file> <0xCRC>`, and its reply, below. The phase advances to `flashing` on an 8-second timer because the HX goes silent during erase/write. |
| 6. Restart | `rebooting` | `AI reset`, `AI dpd`, then the `Sleep` and the boot's `Wake`, with nothing sent meanwhile. |
| 7. Install image 2 | `preflight` → `rebooting` | After that wake: the slot check, which must find image 1's camera running from its selected slot, `AI firmware`, and a restart into it. |
| 8. Verify | `verifying` | Below. |

**The slot check**, before each install: `AI ver` and `AI slots`. The camera must run the image in its selected slot, and after an image of this update, that image's camera; if not, it is restarted once (`AI reset`, `AI dpd`, Sleep, Wake), and if still not, the update stops with "The camera did not restart into its new image. Nothing more was written." `firmware` writes the slot opposite the selector, so a camera still on its previous image would take the write on the slot it runs from. A camera already running this image (a retried install that landed) skips it. Firmware without `slots` skips the check.

**What `AI firmware` answers** (`firmware` in Seeed `CLI-FATFS-commands.c`, read by `aiFirmwareRefusal` in [`commandRegistry.ts`](../../src/ble/protocol/commandRegistry.ts), [above](#command-registration-commandregistryts)):

| Reply | Means | The update |
|---|---|---|
| `Firmware CRC 0xNNNN matched. Firmware update OK. Executes at next reset.` | Installed | Restarts the camera into it, then goes on |
| `Error: CRC mismatch - file 0x..., expected 0x.... Flash NOT modified.` | The card holds an old or partial file of that name | Sends the file again and installs once more. A second refusal stops the update: nothing written, no restart |
| `Error: cannot read '<path>' for CRC check (n)` | Step 2 has just made sure the file is there, so the card was unmounted for a sleep | The command layer sends it again after each Sleep, three times at most (#628). Still refused: stops, nothing written, no restart, "Try again" |
| `Firmware update FAILED (error n). Existing firmware unchanged.` | Flash erase, write or verify failed ([codes](#hx6538-firmware-errors)) | Stops and says the firmware is unchanged; no restart |

A step that fails with a transient error (`Session Reset`, `DEVICE_DISCONNECTED`, or a timeout; the `AI reset` routinely drops the session) is **retried once** after `waitForAiReady(25000)` hears the device again: the sending as a whole, which skips an image already sent, and each install, which starts with the slot check, so an install that landed is not written over the other camera's slot.

A transfer that fails, or a send that is cancelled, stops the update with nothing installed and no record kept: the camera reads as it did, outdated. The files that went across stay on the card, and the next run, from either update screen or Start Monitoring, finds them there and sends only the rest.

### With the Bluetooth firmware behind too

Seeed PR #284 and ww-hardware PR #77 change how the two processors signal each other, and a camera with one of them new and the other old takes no file (#527). Its AI commands fare no better: with new AI and old Bluetooth every AI message reaches the BLE processor 4 s late, so it decides the AI processor is not responding, and with old AI and new Bluetooth only the first AI message of each wake gets through (bench, 8 and 21 November 2026, #527). So the Bluetooth update is not offered while the AI processor has an update waiting, unless that AI update is already half done ([`utils/firmwareOrder.ts`](../../src/utils/firmwareOrder.ts)); Firmware Status, in the Engineer Console, says "Update the AI processor first" instead. The order that follows:

1. The AI update sends both images, installs image 1 and stops before the restart, with image 2 on the card: "Image 1 of 2 Installed", then update the Bluetooth firmware from Firmware Status, then Finish update. The update screen reads `ver` before it starts and, when the Bluetooth firmware is older than the catalogue's by release number (`bleIsBehind`, as Update software judges it), passes `stopAfterFirstImage` and says so before the update runs (#627). Image 2's install, its slot check and `AI firmware`, cannot go across with the old Bluetooth; until #627 the update restarted into image 1 and then timed out on it.
2. The Bluetooth update is offered now, and needs no AI processor. In this state the AI processor answers nothing and the firmware check runs out of time, so it is this phone's record of the update that says it is half done (`useFirmwareStatus`). Another phone, without the record, offers neither update.
3. Finish update installs image 2 from the card with both processors new, and sends nothing.

Start Monitoring's **Update software** runs this order in one go (#529, [`utils/softwareUpdate.ts`](../../src/utils/softwareUpdate.ts)): with both processors behind, the AI update with `stopAfterFirstImage`, which sends both images and installs image 1, then the Bluetooth update, then the AI update again, which installs image 2 from the card and finishes from the record. Image 1 is installed without the restart: the new Bluetooth firmware resets the AI processor when it boots and the finish restarts the camera first, and across the change that restart only waited out its timeouts (36 s). With one behind, only that one. The order is the same on either side of the change.

**Why the Bluetooth update stays between the two installs** (#627, 4 December 2026). With both files on the card before anything is installed, no file crosses a mismatched pair whatever the order. Each `AI firmware` still has to: it needs the AI processor to answer, so both processors old or both new. Image 1's install goes while both are old, and image 2's needs the camera restarted into image 1, which makes the AI processor new. The Bluetooth update is that restart: it makes the Bluetooth processor new and resets the AI processor into image 1, so image 2's install meets both new. Anywhere else fails: before the sends, the sends and both installs meet old AI with new Bluetooth; between the sends and the first install, both installs do; and after the second install cannot be reached, since image 2's install would meet new AI with old Bluetooth.

The AI build that contains Seeed PR #284 and Bluetooth 0.30.61 (ww-hardware PR #77) go into the firmware catalogue together: the app cannot tell the AI builds apart, since `AI ver` is only a build stamp.

### Flashing a file already on the card

The screen offers any image whose 8.3 name is already in `/MANIFEST/`, labelled "· on SD
card", and preselects that source because it skips minutes of BLE transfer. The match is on
the filename, so the file's contents have to be established separately: a name is not a
checksum, and an image truncated by an interrupted transfer or left by an older build carries
the right name perfectly well.

Two layers do that, and they are not redundant. The device's own
`AI firmware <file> 0xCRC` recomputes the file's CRC and refuses to touch flash on a mismatch,
which is the one that actually protects the device: `"Error: CRC mismatch - file 0x%04X,
expected 0x%04X. Flash NOT modified."` The app additionally reads `AI crc <file>` first and
compares against the release's `crc_checksum` and `file_size_bytes`, which is what lets it say
*which* file is wrong and by how much, rather than surfacing a bare failure, and it is the only
check available at all when the record carries no CRC.

When there is nothing to check against — an SD-card-only file with no matching release row, or
a row whose `crc_checksum` is null, as every nRF row currently is — the app says so in the log
rather than letting an unverified flash look checked.

Since #627 the pair update checks the card this way for every image, whatever the source, and
sends only an image that is missing or does not match. A row with no CRC is checked against the
CRC this phone's last transfer of it computed, when the record of an unfinished update holds one;
with neither, the file is sent again, unless the engineer chose the card. An `AI crc` that does
not answer (firmware from before May 2026 has none) leaves the check to `AI firmware`, whose CRC
mismatch sends the file again.

The firmware has no command to delete a file, so once both images are on the card a repeated test
of the update sends nothing. Under Advanced, **Send the files again** (off by default) skips the
card check and sends every image from the cloud, read off the catalogue as before (#627, Charles
Palmer's request). It counts only while Advanced is open, for "Update both cameras" and "Flash
Selected Build".

### An image from the phone

**Source:** [`services/aiImageFile.ts`](../../src/services/aiImageFile.ts), [`utils/aiImage.ts`](../../src/utils/aiImage.ts) (#629)

Under Advanced, **Flash an image from this phone** picks an `.img` from the phone, for a test
build that is not in the catalogue, and sends and installs it as one image, like a card file
named by hand: no pair, no record, the camera restarted into it. Its CRC is the one the transfer
computes. What the file says about itself:

| | Read from | When it does not say |
|---|---|---|
| An AI image at all | The first four bytes, `ckBS`, the secure-boot container's magic every slot starts with (`SB_CONTAINER_MAGIC` in Seeed `xip_manager.c`), and a size that fits a 1 MB slot | Nothing is sent: "Not an AI processor image" |
| The build | `ww500_md.c` builds `AI ver` from `__TIME__` and `__DATE__`, NUL-ended strings the linker puts side by side (`09:03:13`, NUL padding, `Oct  9 2026`), and the board name, `WW500_C02`, its own string. Library code carries other times and dates, never side by side | The name falls back as the website's does (`R_OUT.IMG`, `H_OUT.IMG`) |
| The camera | `app_get_camera_string()`, `"RP3"` or `"HM0360"` as a string of its own. Every build holds both slot labels, but with their descriptions. Failing that, a local build's camera-named copy, `R6A09858.IMG` (Seeed `image_gen.mk`) | The engineer is asked: Colour (RP3) or Night-IR (HM0360) |

The name on the card is `firmware83Filename(build, null, camera)`, the name the website gives the
same build, so a test build that later reaches the catalogue is found on the card. A local
build's own copy is named for the time of the make, a minute or two after `__TIME__`, and is not
used. Checked against six local builds of Seeed `dev` (8 and 9 October 2026, both cameras).

### Verification (`verifyAndComplete`)

Runs once, after the final pass:

1. `AI ver` → new version string for the success banner
2. `AI slots` → confirms which camera image the device finished on
3. `verifyConfigDefaults()` ([`configVerification.ts`](../../src/ble/workflows/configVerification.ts)) → the empty-SD handshake

All three are **non-fatal**, with one exception: a pair update must leave the camera on the camera it ends on. If `AI slots` says otherwise, the camera is restarted once, and the update fails if it still is not. Once it is, the update's record is cleared. The flash is already verified on-device; the rest populate the success screen and surface configuration drift for an engineer to judge.

### An update that stopped between images

**Source:** [`services/himaxUpdateRecord.ts`](../../src/services/himaxUpdateRecord.ts), [`utils/himaxFirmwareState.ts`](../../src/utils/himaxFirmwareState.ts)

A pair update cut short between its two installs, by a dropped link, a killed app or a flat phone, leaves the camera on the other camera, with the other slot on an older build. One cut short before its first install changed nothing. The camera cannot show it: `AI ver` names the running build and `AI slots` names cameras, so on 9 October 2026 a camera stopped during image 2's transfer read `Active slot 0 running 'RP3 (day/colour)'. Slot A: 'RP3 (day/colour)', Slot B: 'HM0360 (night/IR)'`, the same as after a full update, and Firmware Status said "Up to date: 9 Oct build" (#374).

So the phone that runs a pair update keeps a record of it, per device, under `himaxUpdate:pending:<device id>`: the camera it ends on (the one running when it started), the selector and `AI ver` before the first install, the pair in install order, and two counts. `sent` is saved **before** each `AI firmware`, since an install whose reply is lost may still have landed, and `flashed`, the images installed, after the OK. Since #627 each image of the pair also says whether it is on the card (`onCard`: sent, or found there with the right CRC) and the CRC it is installed with (`crc`). A record saved before then has neither and still loads; finishing from one checks the card. The record is first written just before the first install, so an update that stops before it, a failed transfer included, leaves none: it changed nothing on the camera, and the files it sent stay on the card for the next run. A single-image update and firmware without `slots` write none.

| The camera, against the record | Reads as | The record |
|---|---|---|
| Runs the end camera's new build from its selected slot, every image sent | Up to date | Dropped |
| Selector and `AI ver` as before the first write (a refused or failed write) | As if there were none | Dropped |
| Anything else | "Update not finished: 1 of 2 images installed", in the error colour, with Finish update | Kept |
| No record | Up to date when `AI ver` is the latest build of the camera it runs; when `slots` fails, the latest build of either camera | |

Firmware Status, the update screens and Start Monitoring read it, and Start Monitoring's banner says "Software update not finished" (#529). Firmware Status and Start Monitoring's firmware check make this judgement through one function, `himaxStatus` (#464): a check on connect used to compare `AI ver` with the newest build of either camera, and warned of newer AI firmware whenever the other camera's build was newer. That warning line is gone since #529. The check Start Monitoring runs on connect sends nothing (#268), so it reads the record against the `AI ver` it already has: unfinished unless the camera runs the end camera's new build.

**Finishing** is the Update button, and "Try again" after a failed install is the same: the update reads the record and finishes it. It restarts the camera first, so it runs the slot its selector names, then installs the end camera's image alone when the camera runs the other camera's latest build from its selected slot (one `AI firmware`, and a transfer only when the card does not hold the image already), and both images otherwise, as when a newer pair is out. It ends on the record's end camera. Before #374 "Try again" ran the whole pair ordered by the camera then running, which was image 1's, so it ended on the wrong camera.

**The limit: the record is on the phone that ran the update.** Another phone, or the same one after a reinstall, sees the camera alone: running the other camera at its latest build reads up to date, and an older one, outdated. And a record whose update another phone finished reads unfinished until this phone finishes it, which rewrites both images and ends on the right camera. Closing the gap needs the firmware to report each slot's build.

### CONFIG.TXT handshake

On an empty SD card the firmware boots with defaults and regenerates `/MANIFEST/CONFIG.TXT` from its in-RAM OPs at the next sleep. Rather than read the file over BLE, the app compares the live OP vector against `FACTORY_DEFAULTS`:

- match → `Configuration verified (N parameters at defaults)`
- drift → `Configuration differs from defaults: op18=2 (default 0), ...`

> [!NOTE]
> The app has **no rollback button**. `switchslot` exists as an HX6538 CLI command and can be driven manually from the Engineer Console, but no UI wires it to a failed verify.

---

## nRF52 AI State Machine

When the app sends `"AI firmware <filename> [crc]"`, the nRF52 does **not** simply forward it. It runs through a managed sequence:

```
SLEEP
  → Receives "AI firmware <filename> [crc]" from BLE
  → Wakes HX6538 via GPIO/I2C → Sends "Wake" to BLE → WOKEN

WOKEN
  → Runs mandatory selftest → Sends "Error bits = 0x0000" to BLE → IDLE

IDLE
  → Forwards "firmware <filename> [crc]" to HX6538 via I2C → PROCESSING

PROCESSING
  → Waits for HX6538 response (20–60 seconds)
  → Receives "Firmware update OK..." → Sends to BLE → IDLE

IDLE
  → HX6538 sends "Sleep" stats → Forwards to BLE → SLEEP
```

> [!IMPORTANT]
> `"Error bits = 0x0000"` starts with the word "Error" but indicates **no errors** — it is a selftest result, not a firmware failure. The app ignores it.

---

## HX6538 Flash Process

### A/B Slot Scheme

Each 1 MB slot is laid out (dpd layout) as: boot chain (`0x00000–0x26FFF`), the OTA memory descriptor `hx_mem_descriptor_ota` (`0x27000`, one 4 KB sector), then the application `cm55m_application` (`0x28000`→end).

| Slot | Flash Offset | Size | Region written on update |
|------|-------------|------|--------------------------|
| Slot 0 (Slot A) | `0x00000000` | 1 MB (16 × 64KB blocks) | **OTA descriptor + application** (`0x27000`→end). Boot chain `0x00000–0x26FFF` preserved. |
| Slot 1 (Slot B) | `0x00100000` | 1 MB (16 × 64KB blocks) | **Full image** from byte 0. |

The firmware identifies the **active slot** and programs the **other**:
- Active slot 0 → Programs slot 1
- Active slot 1 → Programs slot 0

> [!IMPORTANT]
> **The two slots are NOT handled symmetrically.** The ROM bootloader always loads the boot chain (`0x00000–0x26FFF`) from **Slot A**, regardless of which slot is selected. Erasing that region while running from Slot B bricks the board with no recovery except SWD. Therefore:
>
> - **Slot A (slot 0):** erase/write/verify from **`FLASH_OTA_OFFSET = 0x27000`** onward — i.e. the OTA descriptor sector **plus** the application. The boot chain at `0x00000–0x26FFF` is left untouched in flash.
> - **Slot B (slot 1):** erase/write/verify the **full 1 MB image** from byte 0. A complete image is required so the 2nd-stage bootloader (always loaded from Slot A) can read Slot B's `hx_mem_descriptor_ota` (`Slot B base + 0x27000`) and locate the application.
>
> The descriptor at `0x27000` holds a **2-byte CRC of the application** and changes with every build. The 2nd-stage bootloader reads it **from the selected slot**, so it must be rewritten whenever the application is — that is why the Slot A lower bound is `0x27000` (the descriptor) and not `0x28000` (the application). See the root-cause note below.

### Flash Sequence

The target slot determines the region written:

| Step | Slot A (slot 0) | Slot B (slot 1) |
|------|-----------------|-----------------|
| **1. Erase** | Descriptor + application: `0x27000`→end (phase 0: 1 × 4KB descriptor sector; phase 1: 8 × 4KB sectors; phase 2: 13 × 64KB blocks). Boot chain preserved. | Full erase: 16 × 64KB blocks. |
| **2. Write** | Descriptor + application (`file 0x27000`→EOF), verified per-chunk. | Entire image from byte 0, verified per-chunk. |
| **3. Full verify** | Read-back verify of the descriptor + application area. | Read-back verify of the full slot. |
| **4. Slot selector update** | Points bootloader to new slot — **only on success**. | Same. |

Device log strings for each phase (used by the app's progress parser): `erase_firmware_slot:` / `erased OK`, `write_firmware_from_sd: slot N — descriptor + application | full image`, `chunk-verified OK`, `verify_firmware_slot: slot N verify OK`.

### Safety Guarantee

The slot selector is only updated after a successful write **and** verify, so a failure during erase/write/verify leaves the previously active slot intact and bootable.

> [!NOTE]
> **Root cause of the June 2026 Slot A bricking (fixed in `firmware_updates_CGP3`).** An earlier version used `FLASH_APP_OFFSET = 0x28000` as the Slot A lower bound and wrote the **application only**, preserving the OTA descriptor sector at `0x27000`. Because that descriptor carries a CRC of the application and changes with every build, preserving it left a **stale CRC pointing at the old application** under a freshly written new application. The write passed per-chunk and full verify (the application bytes were correct), the firmware reported `Firmware update OK`, and the slot selector was updated — but on reboot the 2nd-stage bootloader compared the stale descriptor CRC against the new application, rejected it, and dropped into the Xmodem recovery menu. The fix lowers the Slot A bound to `FLASH_OTA_OFFSET = 0x27000` so the descriptor sector is erased and rewritten together with the application, keeping CRC and application in sync. (Recovery of a board already in this state: re-flash a full image over the UART console `[1] Xmodem`, or via SWD.)

---

## Error Codes

### HX6538 Firmware Errors

`xip_update_firmware_from_sd()` in the Seeed repo's `ww500_md/xip_manager.c`, one code per step. The app's `FIRMWARE_ERROR_CODES` ran one off from `-2` until #374.

| Code | Meaning |
|------|---------|
| `-1` | Firmware file not found on SD card (`/MANIFEST/<filename>`), or the slot selector could not be read. Flash untouched |
| `-2` | Flash erase failed |
| `-3` | Flash write failed, including an SD read that failed while writing |
| `-4` | Flash verify mismatch, the data written does not match the file |
| `-5` | Slot selector write failed |

### App-Side Errors

| Error | Cause |
|-------|-------|
| `TIMEOUT` | No response within 120 seconds |
| `Firmware update failed: <reason>. The camera's firmware is unchanged, so it was not restarted.` | HX6538 reported failure (`FAILED (error n)`) |
| `The camera refused <file>: the file on its SD card does not match (CRC mismatch). Nothing was written.` | The file on the card did not match the CRC sent, twice: once before the file was sent again, and once after |
| `The camera could not read <file> from its SD card, as happens when it is going to sleep. Nothing was written. Try again.` | `Error: cannot read '<path>' for CRC check`, on a file the update had just made sure of, four times running, each after a Sleep |
| `The camera did not restart into its new image. Nothing more was written.` | The slot check before a write, or the end check, found the camera still on its previous image after a restart |
| `BLE connection lost halfway through the update.` | The BLE link dropped during the update, outside a camera restart |

---

## Progress Feedback

The app synthesises a deterministic progress bar from UART lines:

| Phase | Progress | Trigger (current firmware) | Legacy trigger (older builds) |
|-------|----------|----------------------------|-------------------------------|
| `sending` | 5% | Command sent | — |
| `waking` | 8% | Line contains `"Wake"` | — |
| `erasing` | 15% | `"erase_firmware_slot"` or `"erased OK"` | `"Erasing firmware slot"` |
| `writing` | 60% | `"write_firmware_from_sd"` | `"Writing"` + `"bytes to firmware"` |
| `verifying` | 85% | `"chunk-verified OK"`, `"verify_firmware_slot"`, or `"verify OK"` | `"full verify OK"` |
| `complete` | 100% | `aifirmware` command resolves | — |

The parser ([`useFirmwareUpdate.ts`](../../src/screens/Devices/hooks/useFirmwareUpdate.ts)) matches both the current and legacy strings so it works across HX6538 builds. Phases only advance forward. If the nRF52 does not relay intermediate HX6538 output, progress jumps from 5% to 100% — the update still succeeds.

---

## Timing

| Parameter | Value |
|-----------|-------|
| `AI firmware` command timeout | 120 seconds |
| Typical erase time | ~2 seconds |
| Typical write time | 15–40 seconds |
| Typical verify time | 5–10 seconds |
| **Flash only** (image already on SD) | 20–60 seconds per image |
| **BLE transfer** of one image | ~1.5 minutes (~472 KB at 5.3 KB/s) |
| **Full pair from cloud** | ~4–5 minutes (worked out, not timed) |
| Between the two transfers | Nothing sent: both downloads and the `ver` come first |
| `flashing` phase timer | 8 seconds after `sending` (HX goes silent during flash) |
| Restart after each install | `AI reset`, `AI dpd`, then up to 20 s for `Sleep` and 15 s for `Wake` |
| Wait before a retried step | `waitForAiReady(25000)` |
| `AI reset` timeout | 8 seconds, no retries |
| Max image size | 1 MB (flash slot size) |

> [!NOTE]
> Transfer dominates a cloud update. See [File-Transfer-Protocol.md](File-Transfer-Protocol.md#measured-performance): since BLE 0.30.52 the camera holds the fast interval for the whole upload, about 5.3 KB/s throughout.

---

## Testing Checklist

### Pre-Flight
- [ ] Target `.IMG` file present at `/MANIFEST/<filename>` on SD card
- [ ] Device connected via BLE and responsive
- [ ] Battery level ≥ 30%

### During Update
- [ ] Transport lock acquired (logs: `[TransportLock] Acquired by 'aifirmware'`)
- [ ] Heartbeats paused (logs: `UART heartbeat paused state changed to: true`)
- [ ] Intermediate messages (`Wake`, `Error bits = 0x0000`) ignored
- [ ] Update completes within 120 seconds

### Dual-image pair
- [ ] `AI slots` reports the running variant before anything is sent
- [ ] Both transfers come before the first `AI firmware`, and image 2's `FILE_START` straight after image 1's `ftx ack end`, with no command between (BLE console)
- [ ] The device's **current** variant is installed **last** (check the order in the log)
- [ ] The camera restarts after each install (`AI reset`, `AI dpd`, `Sleep`, `Wake`), and `AI slots` before install 2 shows image 1's camera from the selected slot
- [ ] Image 2's transfer fails: nothing installed, both slots as before, and the next run sends image 2 only
- [ ] Send the files again, with both images on the card: both sent, no `AI dir` or `AI crc` during the update
- [ ] With the Bluetooth firmware behind, the Engineer Console's update says so, sends both, installs image 1 with no `AI reset`, and shows "Image 1 of 2 Installed"; after the Bluetooth update, Finish update sends no file
- [ ] Stopped between installs: Firmware Status reads "Update not finished", and Finish update sends no file and one `AI firmware`, and ends on the camera the update started on
- [ ] A link drop during the sends or an install retries once and then succeeds
- [ ] Single-variant fallback logs "Only one camera variant available"
- [ ] The transfer card names the file in that transfer's `Sending <file> to the SD card` log line, for both images
- [ ] With one camera's build in the catalogue, the update screen and Firmware Status name the missing camera

### An image from the phone
- [ ] A local build's `output.img` is named as the website names its build, and sent and installed with the transfer's CRC
- [ ] A file that does not say its camera asks; Cancel sends nothing; a Bluetooth `.zip` is refused

### Post-Update
- [ ] App shows success → sends `AI reset`
- [ ] Device reboots into the new firmware slot (BLE link to the nRF stays up)
- [ ] `AI ver` reports the new version
- [ ] `AI slots` reports the expected running camera variant
- [ ] Config handshake reports either "verified" or an explicit mismatch list

### Failure Cases
- [ ] Missing target image file → error -1 → app shows failure
- [ ] CRC refusal (`Flash NOT modified`) → the file is sent again and installed; a second refusal shows failure with no restart
- [ ] `Firmware update FAILED (error n)` → failure, the firmware unchanged, no `AI reset`
- [ ] `cannot read ... for CRC check` → `AI firmware` sent again after each Sleep, three times at most, then the failure
- [ ] BLE disconnect during update → app shows failure, device firmware unchanged
- [ ] 120-second timeout → app shows failure

---

## Key Source Files

| File | Purpose |
|------|---------|
| `src/screens/Devices/hooks/useFirmwareUpdate.ts` | **Primary flow:** UART phase listener, progress parsing, reset/sleep sequence |
| `src/services/himaxUpdateRecord.ts` | This phone's record of a pair update, for finishing one that stopped |
| `src/services/aiImageFile.ts`, `src/utils/aiImage.ts` | An image picked on the phone, and what it says about its build and camera |
| `src/utils/himaxFirmwareState.ts` | Up to date, outdated or unfinished, and what finishing writes |
| `src/services/himaxStatus.ts` | That judgement for one camera, shared by Firmware Status and the check Start Monitoring runs on connect (#464) |
| `src/utils/versionUtils.ts` | Which AI build is the latest: `newestAiBuildFirst` |
| `src/screens/Devices/FirmwareUpdateScreen.tsx` | Update progress UI (presentational) |
| `src/screens/Devices/FirmwareStatusScreen.tsx` | Version display + update trigger |
| `src/ble/protocol/commandRegistry.ts` | `aifirmware` command definition + `FIRMWARE_ERROR_CODES` |
| `src/ble/protocol/runCommandPipeline.ts` | Lock + heartbeat + execution orchestration |
| `src/ble/session/createBleSession.ts` | Session factory |

---

*Last Updated: December 6, 2026*
