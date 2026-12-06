# BLE File Transfer Protocol

> **Related**: [AI-Model-Integration.md](AI-Model-Integration.md) (AI model transfer flow), [BLE_Architecture.md](BLE_Architecture.md) (BLE command system), [04-ENGINEER-CONSOLE.md](../onboarding/04-ENGINEER-CONSOLE.md) (file transfer commands).

## Overview

The mobile app sends files over BLE NUS as chunked binary packets through the nRF52, which relays them via I2C to the HX6538 for SD card storage.

The default transport is **credit-based streaming with cumulative ACKs**: the app keeps up to `windowSize` packets in flight and the device acknowledges in order, cumulatively. It needs BLE (nRF) firmware at or above the floor below, and the app refuses a transfer to anything older. There is no stop-and-wait mode to fall back to (#574).

| | Value | Source |
|---|---|---|
| Default window | **12** | [`runFileTransferPipeline.ts`](../../src/ble/protocol/fileTransfer/runFileTransferPipeline.ts), `requestedWindowSize ?? 12` |
| ACK mode | cumulative, in order | same file, DATA phase |
| BLE firmware floor | **0.30.47** | `MIN_BLE_FIRMWARE_FOR_TRANSFER` in [`bleFirmwareFloor.ts`](../../src/ble/protocol/fileTransfer/bleFirmwareFloor.ts) |
| Smallest window | **5**, a smaller one is refused | `MIN_TRANSFER_WINDOW` in [`fileTransferTypes.ts`](../../src/ble/protocol/fileTransfer/fileTransferTypes.ts) |

**Protocol version:** v1 (no version byte in packets). Wire format is unchanged between window sizes, and only the app's send pacing differs, so nothing in the packets tells the app which relay it is talking to. The `ver` string is the only signal, which is why the floor below reads it.

> [!IMPORTANT]
> Do **not** call `requestConnectionPriority(HIGH)` mid-transfer. It desyncs the nRF↔HX I2C link (measured, 2026-07-10). The request belongs before packets flow: at connect, and on Android before an upload or a photo download starts (`connectionPriority.ts`), given back when it ends.

### The BLE firmware floor

0.30.47 (ww-hardware #27) is the first BLE firmware with the 16-slot relay FIFO and cumulative acks. Older firmware, such as 0.23.x on ww-hardware `main`, has one relay slot. A windowed app against it does **not** complete, slowly or otherwise: the nRF drops the packets its slot cannot take with a console log line only, no `ftx err`, the next packet during a relay resets its AI state machine to SLEEP and loses the ack in flight, and the transfer hangs until the silence timeout (#289). The windowed path has no per-packet ACK timeout to retry with. Stop-and-wait would suit that firmware, but it stalls on 0.30.47 and later, which ack every 4th packet, so the app gates on the version and has no stop-and-wait at all.

Before `FILE_START` the pipeline decides on the camera's BLE firmware version:

- **The caller's reading clears the floor** (`bleFirmwareVersion`, such as the pre-deployment checks' `ver`): it streams, with no extra command.
- **Otherwise it sends one `ver`**, with no retry, and the answer wins over the caller's reading. A reading can be stale: Start Monitoring keeps its pre-deployment one across a BLE update made from that screen. If `ver` goes unanswered, the caller's reading stands.
- **Below the floor** it refuses with `BLE_FIRMWARE_TOO_OLD`, before the transport lock, so no file packet is sent: "This camera's BLE firmware is 0.23.29, and sending files to it needs 0.30.47 or later. Update the BLE firmware first, then try again."
- **Unknown** (no reading and `ver` unanswered) it streams with the window. If the camera then goes silent before acknowledging a window's worth of packets, the `DEVICE_SILENT` error says so: "The camera acknowledged 1 of the 13 packets sent, then went silent. Its BLE firmware version could not be read, and it may be older than 0.30.47, which does not support streamed transfers. If it is, update the BLE firmware, then try again."

The BLE firmware update itself goes over Nordic DFU, not this pipeline, so it is never gated. In a deployment, a refused model transfer stops the start the way model files the phone cannot get do, see `syncAiModel`.

---

## Sequence Diagram

```
App                          nRF52                        HX6538
 |                             |                             |
 |-- FILE_START (BLE) -------->|-- I2C FILE_START ---------->|
 |                             |<-- "ftx ack 0" ------------|
 |<-- "ftx ack 0" (BLE) ------|                             |
 |                             |                             |
 |-- FILE_DATA pkt 1 (BLE) -->|-- I2C FILE_DATA pkt 1 ---->|
 |                             |<-- "ftx ack 1" ------------|
 |<-- "ftx ack 1" (BLE) ------|                             |
 |                             |                             |
 |         ... repeat for all chunks ...                     |
 |                             |                             |
 |-- FILE_END (BLE) --------->|-- I2C FILE_END ------------>|
 |                             |<-- "ftx ack end" ----------|
 |<-- "ftx done" (BLE) -------|  (nRF52 translates)         |
```

---

## Transport Guarantees

| Rule | Description |
|------|-------------|
| **Bounded window** | At most `windowSize` (default 12) FILE_DATA packets are unacknowledged at any time |
| **Ordered writes** | The HX6538 writes and ACKs strictly in order — packet order is preserved end to end |
| **Cumulative ACKs** | `ftx ack <N>` acknowledges every packet up to and including N, not just N |
| **Duplicate tolerance** | BLE may retry at the link layer — duplicate and stale ACKs are ignored |
| **Silence watchdog** | No `ftx`-prefixed activity for `SILENCE_TIMEOUT_MS` aborts the session |

A window below 5 is refused with `VALIDATION_FAILED` before anything is sent: 0.30.47 and later ack every 4th packet, so a smaller window waits for an ack that never comes. Stop-and-wait, a window of 1, stalled that way, and went in #574 with the File Transfer Test's mode choice. That screen now sends with the default window, as every other transfer does.

---

## Packet Format

### Packets (BLE → nRF52)

| Byte 0 | Type | Byte 1 | Byte 2 | Payload |
|--------|------|--------|--------|---------|
| `0x07` | FILE_START | `0x00` | payload len | `[size_u32_LE][filename\0]` |
| `0x08` | FILE_DATA | pkt num (1–255, wraps) | payload len | `[file_data]` (≤241 bytes) |
| `0x09` | FILE_END | `0x00` | `0x02` | `[crc16_LE]` |
| `0x0A` | FILE_LOOPBACK | seq num | payload len | arbitrary payload — echoed back as a `0x06`-framed binary notification, no I2C or SD involvement. Diagnostic only (pure BLE round-trip benchmark). |

### Responses (nRF52 → BLE, as strings)

| Response | Meaning | When |
|----------|---------|------|
| `ftx ack 0` | FILE_START accepted | After FILE_START |
| `ftx ack <N>` | FILE_DATA chunk N accepted | After each FILE_DATA |
| `ftx done` | FILE_END accepted, CRC verified | After FILE_END |
| `ftx err <N>` | Error, transfer aborted | Any time |

### Example: Sending "HELLO.TXT" containing "Hello World!\n" (13 bytes)

**FILE_START:**
```
Byte:  07  00  0E  0D 00 00 00  48 45 4C 4C 4F 2E 54 58 54 00
       |   |   |   |           |
       |   |   |   size=13 LE  filename="HELLO.TXT\0"
       |   |   payload_len=14
       |   pkt_num=0
       type=FILE_START
```

**FILE_DATA (packet 1):**
```
Byte:  08  01  0D  48 65 6C 6C 6F 20 57 6F 72 6C 64 21 0A
       |   |   |   |
       |   |   |   "Hello World!\n" (13 bytes)
       |   |   payload_len=13
       |   pkt_num=1
       type=FILE_DATA
```

**FILE_END:**
```
Byte:  09  00  02  XX XX
       |   |   |   |
       |   |   |   CRC-16 LE of "Hello World!\n"
       |   |   payload_len=2
       |   pkt_num=0
       type=FILE_END
```

---

## CRC Algorithm

**CRC-16/CCITT (Augmented)** — matches firmware `crc16_ccitt.c`:

```
Polynomial: 0x1021
Init:       0xFFFF
Reflect:    No
Augment:    2 bytes of 0x00 appended after data
```

**Test vector:** `"123456789"` (9 ASCII bytes, no null) → `0xE5CC`

**CRC scope — computed over file data bytes ONLY:**
- ✅ The raw file content bytes (what gets written to SD)
- ❌ Does NOT include filename, packet headers, packet numbers, or null terminators

---

## App Behavior

### Automatic Handling

1. **Validates filename** — rejects if not 8.3 uppercase format
2. **Validates file size** — rejects if > 10MB
3. **Checks the BLE firmware floor**, for one `ver` at most, and refuses below it. See [The BLE firmware floor](#the-ble-firmware-floor)
4. **Computes CRC-16** over file data before transfer starts
5. **Pauses heartbeat** for the entire transfer session
6. **Acquires exclusive transport lock**, rejecting all other BLE commands
7. **Sends FILE_START** with `write()` (with BLE response confirmation)
8. **Streams FILE_DATA chunks** with `writeWithoutResponse()`, keeping ≤ `windowSize` packets unacknowledged
9. **Has no per-packet ACK timeout** on FILE_DATA: the silence timeout ends a stalled stream
10. **Sends FILE_END** with `write()` (with BLE response confirmation)
11. **Waits for `ftx done`** before declaring success
12. **Releases lock, resumes heartbeat** in `finally` block
13. **Aborts immediately** on disconnect or user cancel

### Retry Behavior

| Packet | Write Mode | Retry Policy |
|--------|-----------|--------------|
| FILE_START | `write()` (with BLE response) | BLE-level confirmation; no app retries |
| FILE_DATA | `writeWithoutResponse()` | No per-packet retry; the silence timeout aborts a stalled session |
| FILE_END | `write()` (with BLE response) | BLE-level confirmation; no app retries |

**Session-level retry:** on `ftx err 7` (SD write fail) the device closes the file, so the app restarts the whole session from `FILE_START`, up to `MAX_SESSION_RETRIES` (2) additional attempts. A write timeout is retried the same way. `ftx err 6` at `FILE_START` is started again after each of the camera's `Sleep`s, three times at most: an AI processor that has begun to sleep has unmounted the card and refuses the file (Seeed `dev` 56870445, `fatfs_task.c`), and a new `FILE_START` reaching it asleep makes the nRF wake it with the card mounted (#555). The resend wakes it and can meet the same window again, hence more than one (Seeed #305; Victor, 4 December 2026). The `Sleep` is the signal, not a timer: one that arrived with the refusal counts, otherwise the next within `SLEEP_REFUSAL_WAIT_MS`, then `SLEEP_SETTLE_MS` before the `FILE_START`; with no `Sleep` the refusal stands. These resends are the rule every request refused on the way to sleep follows (`sleepRefusalResends` in [`deviceSleep.ts`](../../src/ble/protocol/deviceSleep.ts)), and they do not use up the `ftx err 7` retries. The exception is a camera with no card, which refuses every `FILE_START` the same way: when its last final self-test reading has bit 11 set, the first `ftx err 6` ends the transfer at once with the card words (`noSdCard`, #602). Any other `ftx err` ends the transfer; `isRecoverable` and the sleep-refusal branch in [`runFileTransferPipeline.ts`](../../src/ble/protocol/fileTransfer/runFileTransferPipeline.ts) are the whole policy.

### Timeout Values

| Timeout | Duration |
|---------|----------|
| ACK timeout, FILE_START and FILE_END | 10 seconds |
| Silence timeout | 15 seconds (no `ftx`-prefixed UART activity) |

### Packet Number Wrapping

- Starts at 1 for first FILE_DATA
- Increments 2, 3, ... 254, 255, 1, 2, ... (wraps, skips 0)
- At 241 bytes/chunk: wrap occurs every ~60KB
- 2MB file = ~33 wrap cycles

### Measured Performance

Since BLE 0.30.52 the camera holds the fast connection interval for the whole upload, so throughput is flat. Until then Android decayed the interval about 24 s in and uploads dropped from about 8 KB/s to 1.3 KB/s (BLE 0.30.47). Measured on 2 October 2026, BLE 0.30.52, Android, a 512,000-byte file in 2,125 packets ([ww-hardware #34](https://github.com/wildlifeai/ww-hardware/issues/34)):

| Metric | Value |
|--------|-------|
| Chunk size | ≤241 bytes per FILE_DATA packet |
| Connection interval | 30 ms for the whole transfer |
| Time per packet | 45 ms |
| Throughput | 5.3 KB/s throughout |
| 512,000-byte file | 96.3 s |

At that rate a 472 KB firmware image takes about 1.5 minutes and a 2 MB model about 6.5 minutes (worked out from the rate, not timed). The progress card's time left comes from the rate measured so far in the same transfer (`runFileTransferPipeline.ts`), so it follows whatever interval the phone was given.

Per-phone variance is expected and large; a per-handset timing table is tracked as QA item E.11 in [empty_sd_update_architecture.md](../development%20reports/empty_sd_update_architecture.md).

---

## Error Codes

| Code | Source | Meaning | App Retry Policy |
|------|--------|---------|-----------------|
| 1 | nRF52 | Wrong state (packet in unexpected phase) | Auto-retry once |
| 2 | nRF52 | Malformed packet (too short / bad length) | Never retry |
| 3 | nRF52 | Bad filename (not 8.3 uppercase) | Never retry |
| 4 | nRF52 | I2C send to HX6538 failed | Operator retry |
| 5 | HX6538 | Filename validation failed on AI processor | Never retry |
| 6 | HX6538 | Failed to open or create file on SD card | Once after the camera's next `Sleep`, then operator retry |
| 7 | HX6538 | SD card write failed | Operator retry |
| 8 | HX6538 | Packet sequence mismatch (out-of-order) | Never retry |
| 9 | HX6538 | CRC mismatch (file corrupted) | Auto-retry once |
| 10 | HX6538 | Malformed frame (e.g. zero-length chunk) | Never retry |

---

## Storage Constraints

| Constraint | Value |
|------------|-------|
| Max filename length | 12 characters (8.3 format, no null) |
| Max file size (app enforced) | 10 MB |
| Target directory | `/MANIFEST/` on SD card |
| File atomicity | Written as `.tmp`, renamed on CRC success, deleted on failure |

---

## Testing

### Text Files for Verification

| Filename | Content | Size | Packets | Purpose |
|----------|---------|------|---------|---------|
| `HELLO.TXT` | `Hello World!` | 12 bytes | 1 | Minimal — verify basic flow |
| `NUMBERS.TXT` | `0123456789` repeated 25× | 250 bytes | 2 | Verify multi-packet |
| `BIG.TXT` | Any text, 2KB | ~2048 bytes | 9 | Verify multi-packet |
| `WRAP.TXT` | Any text, 62KB+ | ~63000 bytes | 262 | Verify packet number wrap 255→1 |

### Failure Injection Tests

| Test | Expected Outcome |
|------|-----------------|
| Wrong packet number | `ftx err 8` (sequence mismatch), transfer aborted |
| Wrong CRC | `ftx err 9` (CRC mismatch), file deleted |
| Disconnect mid-transfer | Partial `.tmp` file deleted on next boot |
| Duplicate FILE_DATA | No duplicate data written, `ftx ack <N>` re-sent |
| No/faulty SD card | `ftx err 6` (file open failed); with bit 11 in the last final self-test the app fails at once, no restart |
| AI processor going to sleep (card unmounted, Seeed #305) | `ftx err 6` too; the app starts the file again after each Sleep, three times at most, and words the last refusal from the self-test (#602) |
| SD card full | `ftx err 7` (SD write failed) |

---

## Debugging

### nRF52 Console Output

```
BLE in: file pkt type 7, 18 bytes     ← FILE_START
fileTx: FILE_START sent, file=HELLO.TXT
fileTx AI resp: 'ack 0' state=0       ← HX6538 ACKed

BLE in: file pkt type 8, 16 bytes     ← FILE_DATA
fileTx: FILE_DATA pkt 1 sent (13 bytes)
fileTx AI resp: 'ack 1' state=1       ← HX6538 ACKed

BLE in: file pkt type 9, 5 bytes      ← FILE_END
fileTx: FILE_END sent
fileTx AI resp: 'ack end' state=1     ← CRC verified → "ftx done"
```

### Common Failures

| Symptom | Likely Cause |
|---------|-------------|
| "This camera's BLE firmware is ..., and sending files to it needs ..." before anything is sent | BLE firmware below the floor. Update it over DFU, then try again |
| "The camera acknowledged N of the M packets sent, then went silent" | `ver` went unanswered and the relay stopped acking early, as firmware below the floor does. Read `ver` from the Engineer Console and update the BLE firmware if it is old |
| `ftx err 1` immediately | Device in ACTIVE state from previous failed transfer — disconnect and reconnect |
| `ftx err 3` | Filename not 8.3 uppercase |
| `ftx err 4` | I2C bus failure between nRF52 and HX6538 |
| App timeout after FILE_START | HX6538 not responding to I2C file message |
| `ftx err 9` | CRC mismatch — verify both sides compute CRC with 2 zero-bytes augmentation |
| Partial file on SD | Transfer interrupted — check for orphaned `.tmp` files |

---

## Key Source Files

| File | Purpose |
|------|---------|
| `src/ble/protocol/fileTransfer/runFileTransferPipeline.ts` | Transfer orchestration |
| `src/ble/protocol/fileTransfer/bleFirmwareFloor.ts` | The BLE firmware floor, its check and its two messages |
| `src/ble/protocol/fileTransfer/fileTransferPackets.ts` | Packet framing and serialization |
| `src/ble/protocol/fileTransfer/ackMatcher.ts` | ACK matching for reliable delivery |
| `src/ble/protocol/fileTransfer/crc16ccitt.ts` | CRC-16 checksum implementation |
| `src/ble/protocol/fileTransfer/filenameValidator.ts` | 8.3 filename validation |
| `src/screens/Devices/FileTransferTestScreen.tsx` | File transfer test UI |

---

*Last Updated: November 28, 2026*
