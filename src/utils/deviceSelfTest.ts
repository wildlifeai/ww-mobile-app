/**
 * Decoder for the WW500 self-test bitmask ("selftest" BLE command,
 * response "Error bits = 0xNNNN").
 *
 * The bit numbers MUST mirror `selfTest_type_t` in the firmware: Seeed
 * `EPII_CM55M_APP_S/app/ww_projects/ww500_md/selfTest.h`, and the copy in
 * ww-hardware `MokoTech/Workspace/WildlifeWatcher_1/selfTest.h`. Bits 0-7 are
 * BLE-processor errors, which the nRF sets itself; bits 8-15 are AI-processor
 * errors, which the nRF passes through from the Himax as one block, so a new
 * Himax bit needs no nRF change to reach the app. The numbers are the contract,
 * and `scripts/check-selftest-bits.js` diffs them against Seeed `dev` in CI.
 * Three names differ, knowingly: the firmware's AI_PROC, AI_NO_CAM and AI_NO_MD
 * are AI_PROC_NOT_RESPONDING, AI_NO_MAIN_CAMERA and AI_NO_HM0360 here.
 */

import { batteryLowWarning } from './initWarnings'

export enum SelfTestBit {
    // BLE processor (bits 0-7)
    LOW_BATTERY = 0,
    AI_PROC_NOT_RESPONDING = 1,
    LORAWAN_ERROR = 2,
    WATCHDOG_RESET = 3,
    BROWNOUT_RESET = 4,
    // The BLE processor reset itself after a fault and kept a record of it,
    // which the `fault` command reads (ww-hardware PR #73, BLE 0.30.58). Set
    // until its next reset, never after a power-on, the RESET button or a DFU,
    // and it can come with bit 3. Older firmware never sets it.
    FAULT_RESET = 5,
    // AI processor (bits 8-15)
    AI_NO_MAIN_CAMERA = 8,
    AI_NO_HM0360 = 9,
    AI_NO_FLASH = 10,
    AI_NO_SD_CARD = 11,
    // CONFIG.TXT damaged or unreadable at boot, so the counters (ops 0 to 4)
    // restarted and a new image folder began. Was the PDM microphone, never
    // fitted (Seeed branch 261125_countersLost, ww-hardware #83; #535)
    AI_CONFIG_DAMAGED = 12,
    AI_NN_ERROR = 13,
    // The Himax sets this when the nRF has not read its first message in time
    // after boot, and stops sending to the nRF while it is set (Seeed PR #240).
    // Since Seeed PR #286 the bit is kept until a final reading (bit 15 clear)
    // has carried it, so a nRF that was only late learns of it on that wake,
    // and it does reach the app. A warning: the reading arrived, so the link
    // works now.
    AI_NO_BLE = 14,
    // Not a fault. On a warm boot "Wake" goes out before the SD card is
    // mounted, so a reading sent then cannot know bit 11; such a reading has
    // this bit set. Once the mount is done (about 0.2 s after "Wake" with a
    // card, 0.7 s without) the Himax sends the final reading unasked, bit 15
    // clear (Seeed issue #290). A cold boot never sets it. Firmware without it
    // never sets it either, and sends only the early reading.
    AI_PROVISIONAL = 15,
}

/** Every bit but 15, which says when a reading was taken, not what is wrong. */
type ReportedBit = Exclude<SelfTestBit, SelfTestBit.AI_PROVISIONAL>

export interface SelfTestIssue {
    bit: ReportedBit
    severity: 'error' | 'warning'
    title: string
    hint: string
}

/**
 * What to do about bit 11, for every message that reports it. A card put into
 * a WW500 that is still powered is never mounted: the warm boot out of DPD
 * fails FatFS `disk_initialize` with FR_NOT_READY, and the bit stays set on
 * every wake until the camera is power cycled. Inserting the card and checking
 * again, which is all the messages said until #325, cannot clear it.
 */
export const SD_CARD_POWER_CYCLE_HINT =
    'Insert or reseat a FAT32 card, then power cycle the camera (unplug it or remove the battery) and reconnect. A card put in while the camera is on is not detected until it restarts.'

/**
 * What bit 11 means, for every message that reports it. The AI processor sets
 * it whenever it cannot mount the card: no card, a card that does not start,
 * or one with no FAT32 filesystem, such as a card formatted exFAT on a PC or
 * left blank by a format cut short. The bit cannot tell these apart (#630).
 */
export const SD_CARD_UNREADABLE = 'The camera cannot read its SD card: it is missing, unformatted or damaged.'

/**
 * What to do about bit 9, for every message that reports it (#477). On the
 * bench on 14 October 2026 the usual cause was the HM0360 not starting at
 * power-on (Seeed #57): 6 of 22 runs, each cleared by power cycling the camera
 * with nothing else touched. Restarting the AI processor does not clear it,
 * because the HM0360 stays powered. Until then every message said to check
 * the cable first.
 */
export const HM0360_POWER_CYCLE_HINT =
    'Power cycle the camera (unplug it or take the batteries out for a few seconds) and reconnect. If the night sensor still does not respond, check the HM0360 ribbon.'

const ISSUE_TABLE: Array<Omit<SelfTestIssue, never>> = [
    {
        bit: SelfTestBit.LOW_BATTERY,
        severity: 'warning',
        title: '🔋 Battery low',
        hint: 'Replace the batteries before deploying.',
    },
    {
        bit: SelfTestBit.AI_PROC_NOT_RESPONDING,
        severity: 'error',
        title: '⚠️ AI processor not responding',
        hint: 'The camera processor did not answer. Power-cycle the device; if it persists, reflash the firmware.',
    },
    {
        bit: SelfTestBit.LORAWAN_ERROR,
        severity: 'warning',
        title: '📡 LoRaWAN error',
        hint: 'The device could not join or use the LoRaWAN network.',
    },
    {
        bit: SelfTestBit.WATCHDOG_RESET,
        severity: 'warning',
        title: '🐶 Recovered from a watchdog reset',
        hint: 'The device restarted itself after a hang. Worth noting if it happens repeatedly.',
    },
    {
        bit: SelfTestBit.BROWNOUT_RESET,
        severity: 'warning',
        title: '⚡ Recovered from a power brownout',
        hint: 'The supply voltage dipped. Check the batteries and connections.',
    },
    {
        // A warning that never blocks: the device recovered on its own. The
        // record itself goes to the log (useBleInitialization), not the screen.
        bit: SelfTestBit.FAULT_RESET,
        severity: 'warning',
        title: '🔁 Restarted after a firmware fault',
        hint: 'The Bluetooth processor restarted itself after a firmware fault and recovered. The details are in the app log. Worth reporting if it happens again.',
    },
    {
        bit: SelfTestBit.AI_NO_MAIN_CAMERA,
        severity: 'error',
        title: '📷 Main camera not responding',
        hint: 'The active camera did not initialise. Check its ribbon cable. Captures will fail until fixed.',
    },
    {
        bit: SelfTestBit.AI_NO_HM0360,
        severity: 'error',
        title: '🌙 Night-IR sensor (HM0360) not responding',
        hint: `${HM0360_POWER_CYCLE_HINT} Motion detection, the day/night light sensor and night captures do not work without it.`,
    },
    {
        bit: SelfTestBit.AI_NO_FLASH,
        severity: 'warning',
        title: '💡 LED flash circuit fault',
        hint: 'The flash/IR illumination driver did not respond, so night images will be dark.',
    },
    {
        bit: SelfTestBit.AI_NO_SD_CARD,
        severity: 'error',
        title: '💾 SD card missing or unreadable',
        hint: `${SD_CARD_UNREADABLE} ${SD_CARD_POWER_CYCLE_HINT}`,
    },
    {
        bit: SelfTestBit.AI_CONFIG_DAMAGED,
        severity: 'warning',
        title: '📄 Settings file damaged',
        hint: 'CONFIG.TXT on the SD card was damaged or unreadable when the camera started, so its photo counters restarted and a new image folder began.',
    },
    {
        bit: SelfTestBit.AI_NN_ERROR,
        severity: 'warning',
        title: '🧠 Neural network error',
        hint: 'The on-device AI model failed to load, so species detection is off. Re-run "Prepare SD Card" or transfer a model.',
    },
    {
        // A warning that never blocks a deployment: the reading arrived, so the link works now.
        bit: SelfTestBit.AI_NO_BLE,
        severity: 'warning',
        title: '🔗 Camera processor could not reach the Bluetooth chip at start-up',
        hint: 'When the camera processor last started, the Bluetooth processor did not collect its first message, so it stopped sending to it until contacted again. This reading arrived, so the link works now. If it keeps appearing, power cycle the camera and report it with both firmware versions.',
    },
]

/** Extract the numeric bitmask from the "Error bits = 0xNNNN" response (or a bare hex string). */
export function parseSelfTestBits(raw: string | null | undefined): number | null {
    if (!raw) return null
    const m = String(raw).match(/0x([0-9a-fA-F]+)/)
    if (!m) return null
    const v = parseInt(m[1], 16)
    return isNaN(v) ? null : v
}

/** Decode a bitmask into the list of active issues (empty = all healthy). Bit 15 is never one. */
export function decodeSelfTest(bits: number): SelfTestIssue[] {
    return ISSUE_TABLE.filter(issue => (bits & (1 << issue.bit)) !== 0)
}

/**
 * The exact line the device sends, both as the reply to `selftest` and, unasked,
 * after every wake. Anchored on the label: `parseSelfTestBits` alone matches any
 * `0x` in any string, and plenty of device chatter carries hex
 * (`Wakeup_event = 0x0000`, `Image Event Start Capture (0x0a01)`).
 */
export const ERROR_BITS_LINE = /^\s*Error bits\s*=\s*0x[0-9a-fA-F]+/i

/** The AI processor's half of the mask. */
export const AI_BITS_MASK = 0xff00

/**
 * The BLE processor presets every AI bit at boot and clears them only once the
 * Himax reports for itself. A reading with the whole AI range set is that preset,
 * not five simultaneous hardware failures. Bits 8 and 9 are exactly what the
 * camera checks need, so the range cannot simply be masked; the pattern is
 * rejected instead.
 */
export const isBootPreset = (bits: number) => (bits & AI_BITS_MASK) === AI_BITS_MASK

/** Bit 15: the reading went out before the AI processor's start-up checks were done. */
export const PROVISIONAL_BIT = 1 << SelfTestBit.AI_PROVISIONAL

/**
 * A reading sent before the SD card was mounted, so its bit 11 means nothing
 * yet. The other bits it carries are real; the final reading follows unasked.
 */
export const isProvisional = (bits: number) => (bits & PROVISIONAL_BIT) !== 0

/**
 * A final reading (bit 15 clear) with bit 11: the AI processor could not mount
 * its card. The only reading Start Monitoring offers a format on, and what the
 * check after a format looks for (#630).
 */
export const reportsNoSdCard = (bits: number | null | undefined): boolean =>
    bits != null && !isProvisional(bits) && (bits & (1 << SelfTestBit.AI_NO_SD_CARD)) !== 0

/** Every bit that names a fault or a warning. */
export const FAULT_BITS_MASK = ISSUE_TABLE.reduce((mask, issue) => mask | (1 << issue.bit), 0)

/** Every bit the app knows. Anything outside it is reported as unknown. Bit 15 is known but never a fault. */
export const KNOWN_BITS_MASK = FAULT_BITS_MASK | PROVISIONAL_BIT

/**
 * What a flow says when all it has is a provisional reading, so it cannot know
 * whether there is a card. A warning, never a block: firmware with the early
 * reply but an older BLE processor never sends the final one. It must not
 * contain the words "no SD card", which Start Monitoring's blocker matches.
 */
export const SD_CARD_NOT_CHECKED_WARNING =
    'SD card not checked: the camera replied before it had looked for the card (Bit 15). Run the checks again to confirm it'

/**
 * The AI-side faults that make a deployment pointless: no main camera, no
 * motion sensor, no working model, or no SD card. The pre-deployment checks
 * block Start Monitoring on these, and the Dev Deployment Test screen blocks
 * its own Start on the card.
 *
 * The card joined the list on 21 September 2026 (#303). Every image and every
 * setting a deployment writes goes to it, so a deployment without one records
 * nothing, and until then the app went ahead and attempted every card-backed
 * operation regardless.
 */
export const CRITICAL_AI_MASK =
    (1 << SelfTestBit.AI_NO_MAIN_CAMERA) |
    (1 << SelfTestBit.AI_NO_HM0360) |
    (1 << SelfTestBit.AI_NN_ERROR) |
    (1 << SelfTestBit.AI_NO_SD_CARD)

/**
 * Warning strings for the initialisation banners, one per set bit, in bit order,
 * plus one for any bit outside the known set. The wording is what
 * `useBleInitialization` and `useDevicePreDeploymentChecks` have shown since the
 * first release; both used to carry their own copy of the table. Bit 11 also
 * says how to clear it (#325), and must keep the words "no SD card": Start
 * Monitoring picks its blocker by matching them. Bit 9 says how to clear it too
 * (#477), and must keep "Camera Error" for the same reason.
 */
const WARNING_TEXT: Record<ReportedBit, string> = {
    [SelfTestBit.LOW_BATTERY]: batteryLowWarning(),
    [SelfTestBit.AI_PROC_NOT_RESPONDING]: 'AI Processor not responding (Bit 1)',
    [SelfTestBit.LORAWAN_ERROR]: 'LoRaWAN Error (Bit 2)',
    [SelfTestBit.WATCHDOG_RESET]: 'Watchdog Reset occurred (Bit 3)',
    [SelfTestBit.BROWNOUT_RESET]: 'Brownout Reset occurred (Bit 4)',
    [SelfTestBit.FAULT_RESET]: 'The device restarted after a firmware fault (Bit 5)',
    [SelfTestBit.AI_NO_MAIN_CAMERA]: 'Main Camera Error (Bit 8)',
    [SelfTestBit.AI_NO_HM0360]: 'Motion Detector Camera Error (Bit 9). Power cycle the camera, and if it persists, check the HM0360 ribbon',
    [SelfTestBit.AI_NO_FLASH]: 'LED Flash Circuit Failure (Bit 10)',
    [SelfTestBit.AI_NO_SD_CARD]: 'No SD card the camera can read (Bit 11): missing, unformatted or damaged. Power cycle the camera after inserting or reseating a card',
    [SelfTestBit.AI_CONFIG_DAMAGED]: 'Settings file damaged (Bit 12): the photo counters restarted',
    [SelfTestBit.AI_NN_ERROR]: 'Neural Network Error (Bit 13)',
    [SelfTestBit.AI_NO_BLE]: 'AI processor lost contact with the BLE processor at boot (Bit 14)',
}

/** The bit 9 banner line, which Start Monitoring's blocker looks for to give the power cycle first */
export const NIGHT_SENSOR_WARNING = WARNING_TEXT[SelfTestBit.AI_NO_HM0360]

export function selfTestWarnings(bits: number): string[] {
    if (bits === 0) return []
    const warnings = ISSUE_TABLE
        .filter(issue => (bits & (1 << issue.bit)) !== 0)
        .map(issue => WARNING_TEXT[issue.bit])
    if ((bits & ~KNOWN_BITS_MASK) !== 0) {
        warnings.push(`Unknown hardware issue (Code: ${formatSelfTestBits(bits)})`)
    }
    return warnings
}

/** `0x0A00` style, the way the device prints it. */
export const formatSelfTestBits = (bits: number) =>
    '0x' + bits.toString(16).toUpperCase().padStart(4, '0')
