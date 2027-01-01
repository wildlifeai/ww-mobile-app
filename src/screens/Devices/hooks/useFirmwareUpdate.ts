import { useState, useCallback, useEffect, useRef } from 'react'
import { Platform, PermissionsAndroid } from 'react-native'
import BleManager, { Peripheral } from 'react-native-ble-manager'

import { createBleSession, BleSession } from '../../../ble/session/createBleSession'
import { aiFirmwareRefusal, commandRegistry, isAiNotResponding } from '../../../ble/protocol/commandRegistry'
import { bleEventBus } from '../../../ble/protocol/eventBus'
import { DfuService } from '../../../services/DfuService'
import FirmwareService, { DownloadState, DownloadProgressData } from '../../../services/FirmwareService'
import ReferenceDataService from '../../../services/ReferenceDataService'
import Firmware from '../../../database/models/Firmware'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { runFileTransferPipeline } from '../../../ble/protocol/fileTransfer'
import { FileTransferProgress } from '../../../ble/protocol/fileTransfer/fileTransferTypes'
import { verifyConfigDefaults } from '../../../ble/workflows/configVerification'
import { ExtendedPeripheral, setDfuStatus } from '../../../redux/slices/devicesSlice'
import { useAppDispatch } from '../../../redux'
import { useBle } from '../../../hooks/useBle'
import { himaxUpdateRecord } from '../../../services/himaxUpdateRecord'
import { CameraVariant, parseVariant } from '../../../utils/cameraVariant'
import {
    classifyHimax, HimaxUpdateImage, HimaxUpdateRecord, HimaxVariant, isRunningFromSelectedSlot, planPair, SlotsReply,
} from '../../../utils/himaxFirmwareState'
import { log, logError, logWarn } from '../../../utils/logger'
import { isDfuBootloader } from '../../../utils/helpers'
import type { BleFirmwareFile } from '../../../services/bleFirmwareFile'
import { convertBleToSemanticVersion } from '../../../utils/versionUtils'
import { bleIsBehind } from '../../../utils/softwareUpdate'

// ────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────

export type FirmwareTarget = 'ble' | 'himax'

// Tag for expo-keep-awake so this hook's activation cannot clobber the
// file-transfer pipeline's own per-transfer tags
const KEEP_AWAKE_TAG = 'firmware-update'

/**
 * How long Update software's check waits for the camera. Past it the check
 * goes on with what it heard, and the record of a half-done update, which
 * needs no answer from the camera.
 */
export const CHECK_TIMEOUT_MS = 30000

// The restart after `AI reset` and `AI dpd`: its Sleep, then the boot's Wake.
// `AI dpd` brings the sleep forward; firmware without it sleeps on op8.
const RESTART_SLEEP_WAIT_MS = 20000
const RESTART_WAKE_WAIT_MS = 15000

// The update stops rather than write to a camera still on its previous image (#374)
const NOT_RESTARTED = 'The camera did not restart into its new image. Nothing more was written.'

/** What `AI ver` and `AI slots` said; null for a reply that did not come */
interface CameraReading {
    version: string | null
    slots: SlotsReply | null
}

const otherCamera = (variant: HimaxVariant): HimaxVariant => (variant === 'RP3' ? 'HM0360' : 'RP3')

/**
 * An AI update's progress: the images it installs, how many are on the SD
 * card (sent, or found there), and how many are installed. The update sends
 * every image before it installs any, so it reads send 1, send 2, install 1,
 * install 2. An image an earlier run installed counts in all three.
 */
export interface PairProgress {
    total: number
    onCard: number
    done: number
}

/** An AI image picked on the phone, named for the card (Advanced, `utils/aiImage.ts`) */
export interface PhoneAiImage {
    /** Its name on the phone */
    name: string
    bytes: Uint8Array
    /** Its 8.3 name on the card: `firmware83Filename` of its build and camera, the website's name for the same build */
    filename: string
    variant: HimaxVariant
    /** The build the file says it is, or null */
    version: string | null
}

/** One image of an AI update, as a run tracks it */
interface UpdateImage {
    /** Its 8.3 name on the SD card */
    filename: string
    variant: CameraVariant
    /** The build, as `AI ver` answers once it runs; null when not known */
    version: string | null
    /** The catalogue row it downloads from; null for a card file named by hand or an image from the phone */
    fw: Firmware | null
    /** An image picked on the phone */
    bytes?: Uint8Array
    /**
     * The CRC `AI firmware` is given, `0x1A2B`: the one its transfer
     * computed, else the release's (or the one this phone's last transfer of
     * it computed, for a release with none). Undefined installs unchecked.
     */
    crc?: string
    /** On the card and correct: sent by this run, or found there */
    onCard: boolean
}

/** `0x1A2B`, as `AI firmware` takes a CRC */
const crcHex = (crc: number): string => `0x${crc.toString(16).toUpperCase().padStart(4, '0')}`

/** A CRC from the catalogue, the camera or a record, as `crcHex` writes it; undefined for none */
const normaliseCrc = (crc?: string | null): string | undefined => {
    const hex = crc?.trim().replace(/^0x/i, '')
    return hex && /^[0-9a-f]{1,4}$/i.test(hex) ? `0x${hex.toUpperCase().padStart(4, '0')}` : undefined
}

/**
 * Whether `image` is already on the card and correct, so the update need not
 * send it. `dir` lists the camera's current folder, which is not always
 * MANIFEST, so a name it does not show is sent: that costs time, never
 * correctness. A name it shows is checked with `AI crc` against the CRC the
 * image should have. Firmware without `crc` leaves it to `AI firmware`, which
 * checks the CRC itself, and a mismatch there sends the file again. With no
 * CRC to check against, a card file is installed unverified only when the
 * engineer chose the card, or there is nothing to download.
 */
const checkCardFile = async (
    session: Pick<BleSession, 'execute'>,
    image: UpdateImage,
    source: HimaxFirmwareSource,
    listing: string[] | null,
    say: (line: string) => void,
): Promise<boolean> => {
    const named = listing ? listing.includes(image.filename.toUpperCase()) : source === 'sdcard'
    if (!named) return false

    let card: { crc: string; sizeBytes: number } | null = null
    try {
        card = await session.execute(() => commandRegistry.crc(image.filename))
        say(`File on card: ${card.crc}, ${card.sizeBytes.toLocaleString()} bytes`)
    } catch (e) {
        logWarn('[FW Update] could not read the card file CRC:', e)
        say(`Could not read the file's CRC from the card`)
    }

    const expected = image.crc
    if (expected) {
        if (card && normaliseCrc(card.crc) !== expected) {
            say(`The file on the SD card does not match the release (it is ${card.crc}, the release is ${expected}). Sending it again.`)
            return false
        }
        const size = image.fw?.fileSizeBytes
        if (card && size && card.sizeBytes !== size) {
            say(`The file on the SD card does not match the release (it is ${card.sizeBytes.toLocaleString()} bytes, the release is ${size.toLocaleString()} bytes). Sending it again.`)
            return false
        }
        say(card ? `Already on the card (${expected}), not sent again.` : `On the card; the install checks its CRC (${expected}).`)
        return true
    }
    if (source === 'sdcard' || !image.fw) {
        // An SD-only file, or a release row with no CRC recorded. The device
        // cannot verify what it is about to flash, and neither can we, so say
        // so plainly rather than let it look checked.
        say('No CRC to check this file against, so it is being flashed unverified')
        return true
    }
    return false
}

/** The error an update stops on when `AI firmware` refuses, in words that say the camera is as it was */
const describeRefusal = (error: unknown, filename: string): Error => {
    switch (aiFirmwareRefusal(error)?.kind) {
        case 'crc_mismatch':
            return new Error(`The camera refused ${filename}: the file on its SD card does not match (CRC mismatch). Nothing was written.`)
        case 'cannot_read':
            return new Error(`The camera could not read ${filename} from its SD card, as happens when it is going to sleep. Nothing was written. Try again.`)
        case 'failed':
            return new Error(`${(error as Error).message}. The camera's firmware is unchanged, so it was not restarted.`)
        default:
            return error instanceof Error ? error : new Error(String(error))
    }
}

export type UpdatePhase =
    | 'idle'
    | 'preflight'      // Querying battery + version
    | 'downloading'    // BLE only: downloading .zip from Supabase
    | 'entering_dfu'   // BLE only: sending `dfu` command
    | 'scanning'       // BLE only: scanning for the DFU bootloader
    | 'transferring'   // Himax only: sending an image to the SD card via BLE file transfer
    | 'sending'        // Himax only: sending the aifirmware command that installs one
    | 'waking'         // Himax only: AI processor waking
    | 'flashing'       // DFU in progress / Himax writing
    | 'rebooting'      // Device resetting
    | 'reconnecting'   // Scanning + reconnecting to original device
    | 'verifying'      // Querying new version
    | 'complete'
    | 'failed'

const PHASE_PROGRESS: Record<UpdatePhase, number> = {
    idle: 0,
    preflight: 0.02,
    downloading: 0.08,
    entering_dfu: 0.12,
    scanning: 0.18,
    transferring: 0.50,
    sending: 0.52,
    waking: 0.55,
    flashing: 0.60,
    rebooting: 0.82,
    reconnecting: 0.90,
    verifying: 0.95,
    complete: 1.0,
    failed: 0,
}

/** How far through one install each phase is, for the dual-image bar */
const INSTALL_SHARE: Partial<Record<UpdatePhase, number>> = {
    sending: 0.05,
    waking: 0.1,
    flashing: 0.3,
    rebooting: 0.8,
    reconnecting: 0.9,
    verifying: 0.95,
}

const BLE_PHASE_LABELS: Record<UpdatePhase, string> = {
    idle: 'Ready to update.',
    preflight: 'Running pre-flight checks...',
    downloading: 'Downloading firmware package...',
    entering_dfu: 'Entering DFU mode...',
    scanning: 'Scanning for bootloader...',
    transferring: '',
    sending: '',
    waking: '',
    flashing: 'Flashing firmware...',
    rebooting: 'Rebooting device...',
    reconnecting: 'Reconnecting to device...',
    verifying: 'Verifying new firmware version...',
    complete: 'Update complete!',
    failed: 'Update failed.',
}

const HIMAX_PHASE_LABELS: Record<UpdatePhase, string> = {
    idle: 'Ready to update.',
    preflight: 'Running pre-flight checks...',
    downloading: 'Downloading firmware package...',
    entering_dfu: '',
    scanning: '',
    transferring: 'Transferring firmware to SD card...',
    sending: 'Sending firmware update command...',
    waking: 'AI processor waking up...',
    flashing: 'Writing firmware to flash, which takes about a minute...',
    rebooting: 'Rebooting AI processor (takes 6-10s)...',
    reconnecting: 'Reconnecting to device...',
    verifying: 'Verifying new firmware version...',
    complete: 'Update complete!',
    failed: 'Update failed.',
}

const MONTH_CHAR: Record<number, string> = {
    1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
    10: 'A', 11: 'B', 12: 'C'
};

const HOUR_CHAR: Record<number, string> = {
    0: '0', 1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
    10: 'A', 11: 'B', 12: 'C', 13: 'D', 14: 'E', 15: 'F', 16: 'G', 17: 'H', 18: 'I', 19: 'J',
    20: 'K', 21: 'L', 22: 'M', 23: 'N'
};

const MONTH_MAP: Record<string, number> = {
    Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
    Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12
};

/** First filename character per camera variant: R........IMG / H........IMG */
const VARIANT_LETTER: Record<string, string> = { RP3: 'R', HM0360: 'H' };

export function firmware83Filename(version?: string | null, buildDate?: string | null, variant?: string | null): string {
    const letter = variant ? VARIANT_LETTER[variant] : undefined;
    if (!version) return letter ? `${letter}_OUT.IMG` : 'OUTPUT.IMG';
    try {
        // Match HH:MM:SS Mon DD YYYY
        // Note: version string looks like: "WW500_C02 10:59:43 May 20 2026"
        const match = version.match(/(\d{2}):(\d{2}):\d{2}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})/);
        if (match) {
            const hour = parseInt(match[1], 10);
            const minute = parseInt(match[2], 10);
            const monthAbbr = match[3];
            const day = parseInt(match[4], 10);
            const year = parseInt(match[5], 10);

            const monthNum = MONTH_MAP[monthAbbr];
            if (monthNum !== undefined) {
                const yy = (year % 100).toString().padStart(2, '0');
                const m = MONTH_CHAR[monthNum];
                const dd = day.toString().padStart(2, '0');
                const h = HOUR_CHAR[hour];
                const mm = minute.toString().padStart(2, '0');
                if (m && h) {
                    // With a variant, the letter replaces the first year digit so the
                    // two images of a dual-image MANIFEST have distinct names
                    // (must match firmware_83_filename in ww-website manifest.py)
                    return letter ? `${letter}${year % 10}${m}${dd}${h}${mm}.IMG` : `${yy}${m}${dd}${h}${mm}.IMG`;
                }
            }
        }

        // Fallback: try parsing buildDate (e.g., "May 20 2026")
        if (buildDate) {
            const matchDate = buildDate.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})$/);
            if (matchDate) {
                const monthAbbr = matchDate[1];
                const day = parseInt(matchDate[2], 10);
                const year = parseInt(matchDate[3], 10);

                const monthNum = MONTH_MAP[monthAbbr];
                if (monthNum !== undefined) {
                    const yy = (year % 100).toString().padStart(2, '0');
                    const m = MONTH_CHAR[monthNum];
                    const dd = day.toString().padStart(2, '0');
                    if (m) {
                        return letter ? `${letter}${year % 10}${m}${dd}000.IMG` : `${yy}${m}${dd}000.IMG`;
                    }
                }
            }
        }
    } catch (e) {
        logWarn('[FW Update] Failed to parse 8.3 filename:', e);
    }
    return letter ? `${letter}_OUT.IMG` : 'OUTPUT.IMG';
}

function parseSdCardFiles(lines: string[]): string[] {
    return lines
        .map(line => line.trim())
        .filter(line => line && !/End of directory/i.test(line) && !/\bdirs?,\s+\bfiles?/i.test(line))
        .map(line => {
            const parts = line.split(/\s+/);
            return parts[parts.length - 1]?.toUpperCase();
        })
        .filter(name => name && name.endsWith('.IMG'));
}

/** Scan for the Nordic DFU bootloader (see isDfuBootloader for its names) */
function scanForBootloader(timeoutMs = 10000): Promise<string | null> {
    return new Promise((resolve) => {
        let timeoutHandle: NodeJS.Timeout

        const listener = BleManager.addListener(
            'BleManagerDiscoverPeripheral',
            (peripheral: Peripheral) => {
                if (isDfuBootloader(peripheral.name)) {
                    log('[FW Update] Found bootloader:', peripheral.id)
                    BleManager.stopScan().catch(() => {})
                    clearTimeout(timeoutHandle)
                    listener.remove()
                    resolve(peripheral.id)
                }
            }
        )

        BleManager.scan([], timeoutMs / 1000)
            .then(() => log('[FW Update] Scanning for bootloader...'))
            .catch((err) => {
                logError('[FW Update] Bootloader scan failed:', err)
                clearTimeout(timeoutHandle)
                listener.remove()
                resolve(null)
            })

        timeoutHandle = setTimeout(() => {
            log('[FW Update] Bootloader scan timeout')
            BleManager.stopScan().catch(() => {})
            listener.remove()
            resolve(null)
        }, timeoutMs)
    })
}

/** Scan for the original device after reboot */
function scanForOriginalDevice(deviceId: string, timeoutMs = 20000): Promise<string | null> {
    return new Promise((resolve) => {
        let timeoutHandle: NodeJS.Timeout

        const listener = BleManager.addListener(
            'BleManagerDiscoverPeripheral',
            (peripheral: Peripheral) => {
                if (peripheral.id === deviceId) {
                    log('[FW Update] Found original device:', peripheral.id)
                    BleManager.stopScan().catch(() => {})
                    clearTimeout(timeoutHandle)
                    listener.remove()
                    resolve(peripheral.id)
                }
            }
        )

        BleManager.scan([], timeoutMs / 1000)
            .then(() => log('[FW Update] Scanning for original device:', deviceId))
            .catch((err) => {
                logError('[FW Update] Device scan failed:', err)
                clearTimeout(timeoutHandle)
                listener.remove()
                resolve(null)
            })

        timeoutHandle = setTimeout(() => {
            log('[FW Update] Device scan timeout')
            BleManager.stopScan().catch(() => {})
            listener.remove()
            resolve(null)
        }, timeoutMs)
    })
}

// ────────────────────────────────────────────────────────────────────
// Hook
// ────────────────────────────────────────────────────────────────────

export type HimaxFirmwareSource = 'sdcard' | 'download'

export interface StartUpdateOptions {
    himaxSource?: HimaxFirmwareSource
    selectedFirmware?: Firmware | string
    /**
     * AI only: send both images, install image 1 and stop without a restart,
     * leaving the update half done for the Bluetooth update to go between the
     * two installs: Update software's first AI step (#529), and the update
     * screen's when `bleBehind` (#627). The record says so, and the next AI
     * update installs image 2, already on the card.
     */
    stopAfterFirstImage?: boolean
    /** Bluetooth only: flash this package from the phone instead of the catalogue's latest */
    bleFile?: BleFirmwareFile
    /** AI only: send and install this image from the phone, as one image (Advanced) */
    himaxFile?: PhoneAiImage
    /**
     * AI only: send every image again, even one already on the card with the
     * right CRC (Advanced). The firmware has no command to delete a file, so a
     * repeated test would otherwise send nothing.
     */
    resendFiles?: boolean
}

/** The image one pass of a Himax update sends: its 8.3 name on the SD card, and its cloud path when it is a release */
interface PassImage {
    filename: string
    locationPath: string | null
}

interface UseFirmwareUpdateOptions {
    target: FirmwareTarget
    device: ExtendedPeripheral | undefined
    /**
     * Update software's pre-flight: only what its plan needs, within
     * CHECK_TIMEOUT_MS. The AI hook reads no battery and no `ver`, which the
     * Bluetooth hook beside it reads, and no `AI dir`, which the update reads
     * itself before it sends.
     */
    forSoftwareUpdate?: boolean
}

/**
 * What the Bluetooth update does once the camera is back on its new firmware.
 * The restart cleared the BLE processor's clock (it reads 2024-01-01), and this
 * reconnect skips the `setutc` a normal connection sends, so set it first: the
 * AI processor takes the time from the BLE processor at its next wake (#578).
 * Then read the version the camera now runs. Neither failure stops the update.
 */
export async function afterBleRestart(
    session: Pick<BleSession, 'execute'>,
    appendLog: (line: string) => void,
): Promise<string | null> {
    try {
        await session.execute(() => commandRegistry.setutc())
        appendLog('Camera clock set.')
    } catch (e) {
        logWarn('[FW Update] Post-DFU setutc failed:', e)
        appendLog('Could not set the camera clock. The next connection sets it.')
    }
    appendLog('Querying new firmware version...')
    try {
        const ver = await session.execute(() => commandRegistry.version())
        appendLog(`New version: ${ver}`)
        return ver
    } catch (e) {
        logWarn('[FW Update] Post-DFU version query failed:', e)
        appendLog('Version query failed, check manually.')
        return null
    }
}

export function useFirmwareUpdate({ target, device, forSoftwareUpdate = false }: UseFirmwareUpdateOptions) {
    const { connectDevice, disconnectDevice } = useBle()
    const dispatch = useAppDispatch()

    const [phase, setPhase] = useState<UpdatePhase>('idle')
    const [dfuProgress, setDfuProgress] = useState(0) // 0-100 for BLE DFU
    // Elapsed seconds since the Himax flash command went out. The device is
    // silent over BLE for the whole erase+write+verify (its progress prints go
    // to the local UART console only — see firmware xip_manager.c), so a
    // ticking clock is the honest "still working" signal during that window.
    const flashStartRef = useRef<number | null>(null)
    const [flashElapsedSec, setFlashElapsedSec] = useState(0)
    const [fileTransferProgress, setFileTransferProgress] = useState<FileTransferProgress | null>(null)
    // The image the running pass sends, for the screen's download and transfer
    // cards. A pair update sends each camera's image in turn, so the build
    // picked under Advanced is not it (#436)
    const [passImage, setPassImage] = useState<PassImage | null>(null)
    const [isUpdating, setIsUpdating] = useState(false)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)
    const [progressLogs, setProgressLogs] = useState<string[]>([])

    const [downloadState, setDownloadState] = useState<DownloadState>('idle')
    const [downloadProgress, setDownloadProgress] = useState<DownloadProgressData | null>(null)
    
    const abortControllerRef = useRef<AbortController | null>(null)
    // Why the hook stopped the update itself. Its abort makes the running step
    // throw "Transfer cancelled by user", which must not replace it (#606)
    const stopReasonRef = useRef<string | null>(null)

    // Keep the screen awake for the WHOLE update, not just the file transfer
    // (runFileTransferPipeline holds its own per-transfer tag). The Himax
    // flash phase (20 to 60 s an image) and the BLE DFU had no coverage: the
    // screen sleeping backgrounds the app, iOS throttles/park the BLE link,
    // and the session dies mid-update.
    useEffect(() => {
        if (!isUpdating) return
        activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => { /* best effort */ })
        return () => {
            Promise.resolve().then(() => deactivateKeepAwake(KEEP_AWAKE_TAG)).catch(() => { /* best effort */ })
        }
    }, [isUpdating])

    // Pre-flight
    const [batteryLevel, setBatteryLevel] = useState<number | null>(null)
    const [previousVersion, setPreviousVersion] = useState<string | null>(null)
    const [newVersion, setNewVersion] = useState<string | null>(null)
    const [latestFirmware, setLatestFirmware] = useState<Firmware | null>(null)
    const [sdCardFiles, setSdCardFiles] = useState<string[]>([])
    const [availableDbFirmwares, setAvailableDbFirmwares] = useState<Firmware[]>([])
    const [isPreflightDone, setIsPreflightDone] = useState(false)
    // Which camera variant the device is running right now (from 'slots'), and
    // dual-image pass progress ({total, done}) for the pair-update UI.
    const [runningVariant, setRunningVariant] = useState<'RP3' | 'HM0360' | null>(null)
    // The whole `slots` reply, and this phone's record of an update it left
    // unfinished on the device, for the screen to say what finishing does (#374)
    const [cameraSlots, setCameraSlots] = useState<SlotsReply | null>(null)
    const [updateRecord, setUpdateRecord] = useState<HimaxUpdateRecord | null>(null)
    const [pairProgress, setPairProgress] = useState<PairProgress | null>(null)
    // True while waiting for the device to come back between the two
    // installs - drives an honest status label instead of "pre-flight checks".
    const [interPassWait, setInterPassWait] = useState(false)
    const preflightDoneRef = useRef(false)
    // After an update that finished, `previousVersion` stays the version it
    // started from, for the result card. Its restart drops the link, and the
    // pre-flight that runs when the camera is back would read the new build
    // over it (#611). `rerunPreflight` reads it again.
    const keepPreviousRef = useRef(false)
    // Bumped to run the pre-flight again, for Update software's retry (#529)
    const [preflightRun, setPreflightRun] = useState(0)
    // AI only: the camera's Bluetooth firmware is older than the catalogue's,
    // so an AI pair update stops after image 1 for the Bluetooth update (#527)
    const [bleBehind, setBleBehind] = useState(false)
    // The last AI update stopped after image 1 for the Bluetooth update
    const [stoppedAfterFirstImage, setStoppedAfterFirstImage] = useState(false)

    const unmountedRef = useRef(false)
    const phaseRef = useRef<UpdatePhase>('idle')
    const deviceIdRef = useRef<string | undefined>(device?.id)

    // Cleared on mount as well as set on unmount: an effect that runs again
    // (Fast Refresh, StrictMode) runs its cleanup first, and a flag only ever
    // set to true left the hook believing it was gone. On 1 October 2026 that
    // stopped an update after image 1's flash command with the screen frozen
    // on "Sending", and nothing sent the reset (#344 bench).
    useEffect(() => {
        unmountedRef.current = false
        return () => { unmountedRef.current = true }
    }, [])

    // Reset preflight ref on disconnect or device ID change
    useEffect(() => {
        if (!device?.connected || device.id !== deviceIdRef.current) {
            preflightDoneRef.current = false
            setIsPreflightDone(false)
            deviceIdRef.current = device?.id
        }
    }, [device?.connected, device?.id])

    // Phase advancement (forward-only, except to failed)
    const advancePhase = useCallback((newPhase: UpdatePhase) => {
        const ordering: UpdatePhase[] = [
            'idle', 'preflight', 'downloading', 'entering_dfu', 'scanning', 'transferring',
            'sending', 'waking', 'flashing', 'rebooting', 'reconnecting',
            'verifying', 'complete',
        ]
        const currentIdx = ordering.indexOf(phaseRef.current)
        const newIdx = ordering.indexOf(newPhase)
        if (newPhase === 'failed' || newIdx > currentIdx) {
            log(`[FW Update] Phase: ${phaseRef.current} → ${newPhase}`)
            phaseRef.current = newPhase
            if (!unmountedRef.current) setPhase(newPhase)
        } else {
            log(`[FW Update] Phase advance BLOCKED: ${phaseRef.current} → ${newPhase} (not forward)`)
        }
    }, [])

    const appendLog = useCallback((msg: string) => {
        if (!unmountedRef.current) {
            setProgressLogs(prev => [...prev, msg].slice(-6))
        }
    }, [])

    // ── Pre-flight: run on mount ───────────────────────────────────

    useEffect(() => {
        const isDfuMode = isDfuBootloader(device?.name)

        // Normal devices must be connected for preflight. DFU devices can skip this requirement.
        if (!device?.connected && !isDfuMode) {
            preflightDoneRef.current = false
            return
        }

        if (isUpdating) return
        if (preflightDoneRef.current) return
        
        preflightDoneRef.current = true
        let cancelled = false
        let finished = false
        const giveUp = new AbortController()
        const timer = forSoftwareUpdate ? setTimeout(() => {
            logWarn(`[FW Update] The camera was not read in ${CHECK_TIMEOUT_MS / 1000} s, going on without`)
            giveUp.abort()
        }, CHECK_TIMEOUT_MS) : undefined

        const run = async () => {
            let currentVersion: string | null = null
            let slotsReply: SlotsReply | null = null
            // Only perform BLE command queries if it's NOT a DFU device
            if (!isDfuMode) {
                const bleSession = device ? createBleSession(device) : null
                if (!bleSession) throw new Error('Device not available')
                // A run that was replaced, or whose screen closed, sends nothing more
                const session: Pick<BleSession, 'execute'> = {
                    execute: (command) => (cancelled
                        ? Promise.reject(new Error('Pre-flight cancelled'))
                        : bleSession.execute(command, { signal: giveUp.signal })),
                }
                let aiNotAnswering = false
                if (target === 'ble' || !forSoftwareUpdate) {
                    try {
                        // Battery
                        const batt = await session.execute(() => commandRegistry.battery())
                        if (!cancelled) setBatteryLevel(batt)
                        log(`[FW Update] Battery: ${batt}%`)
                    } catch (e) {
                        logWarn('[FW Update] Battery query failed:', e)
                    }
                }

                try {
                    // Current version
                    const ver = target === 'ble'
                        ? await session.execute(() => commandRegistry.version())
                        : await session.execute(() => commandRegistry.aiver())
                    currentVersion = ver
                    if (!cancelled && !keepPreviousRef.current) setPreviousVersion(ver)
                    log(`[FW Update] Current ${target} version: ${ver}`)
                } catch (e) {
                    logWarn('[FW Update] Version query failed:', e)
                    aiNotAnswering = isAiNotResponding(e)
                    // Update software must not judge the camera by an earlier reading
                    if (forSoftwareUpdate && !cancelled && !keepPreviousRef.current) setPreviousVersion(null)
                }

                if (target === 'himax' && !forSoftwareUpdate) {
                    try {
                        // Answered by the BLE processor itself. Older than the
                        // catalogue's, by release number as Update software
                        // judges it, the AI update stops after image 1 (#527)
                        const raw = await session.execute(() => commandRegistry.version())
                        const latestBle = await ReferenceDataService.getLatestFirmware('ble')
                        const current = typeof raw === 'string' ? convertBleToSemanticVersion(raw) : null
                        const latest = latestBle?.version ?? null
                        const behind = bleIsBehind({ currentVersion: current, latestVersion: latest, isOutdated: !!latest && current !== latest })
                        if (!cancelled) setBleBehind(behind)
                        log(`[FW Update] Bluetooth firmware ${current ?? 'unknown'}, catalogue ${latest ?? 'none'}${behind ? ', behind' : ''}`)
                    } catch (e) {
                        logWarn('[FW Update] ver failed, the Bluetooth firmware is not known:', e)
                        if (!cancelled) setBleBehind(false)
                    }

                    try {
                        const files = await session.execute(() => commandRegistry.dir())
                        log(`[FW Update] dir command output:`, files)
                        const parsed = parseSdCardFiles(files)
                        if (!cancelled) setSdCardFiles(parsed)
                    } catch (e) {
                        logWarn('[FW Update] dir command failed:', e)
                        if (!cancelled) setSdCardFiles([])
                    }
                }

                // A hung AI processor does not answer `AI slots` either: each
                // one costs 10 s or more, and Update software has 30 s
                if (target === 'himax' && !(forSoftwareUpdate && aiNotAnswering)) {
                    try {
                        // Which camera image is running now - orients the user and
                        // lets the pair update report what it will finish on.
                        const slots = await session.execute(() => commandRegistry.slots())
                        slotsReply = slots
                        const running = /RP3/i.test(slots.running) ? 'RP3'
                            : /HM0360/i.test(slots.running) ? 'HM0360' : null
                        if (!cancelled) {
                            setRunningVariant(running)
                            setCameraSlots(slots)
                        }
                        log(`[FW Update] Running camera variant: ${running ?? 'unknown'}`)
                    } catch (e) {
                        // Older firmware without 'slots' - non-fatal
                        logWarn('[FW Update] slots query failed (older firmware?):', e)
                    }
                }
            } else {
                log('[FW Update] Device is in DFU mode. Skipping battery/version checks.')
            }

            // Latest available firmware from local DB
            try {
                const latest = await ReferenceDataService.getLatestFirmware(target)
                if (!cancelled) setLatestFirmware(latest)
            } catch (e) {
                logWarn('[FW Update] Could not load latest firmware record:', e)
            }

            if (target === 'himax') {
                let activeFws: Firmware[] = []
                try {
                    activeFws = await ReferenceDataService.getActiveFirmwares('himax')
                    if (!cancelled) setAvailableDbFirmwares(activeFws)
                } catch (e) {
                    logWarn('[FW Update] Could not load active firmware records:', e)
                }

                // An update this phone left unfinished on the camera. One the
                // camera shows finished, or never reached, is dropped here.
                if (device && !isDfuMode) {
                    let record = await himaxUpdateRecord.load(device.id)
                    if (record && slotsReply) {
                        const latest = {
                            RP3: activeFws.find(fw => fw.cameraVariant === 'RP3') ?? null,
                            HM0360: activeFws.find(fw => fw.cameraVariant === 'HM0360') ?? null,
                        }
                        const { recordStatus } = classifyHimax({ current: currentVersion, slots: slotsReply, record, latest })
                        if (recordStatus === 'finished' || recordStatus === 'stale') {
                            await himaxUpdateRecord.clear(device.id)
                            record = null
                        }
                    }
                    if (!cancelled) setUpdateRecord(record)
                }
            }
        }

        // Whatever goes wrong, the check ends: the screen waits for this
        run().catch(e => logWarn('[FW Update] Pre-flight failed:', e)).then(() => {
            finished = true
            clearTimeout(timer)
            if (!cancelled) setIsPreflightDone(true)
        })
        return () => {
            cancelled = true
            clearTimeout(timer)
            // A run cut short by a change (the camera's name, say) left the
            // pre-flight marked as done, and the screen waiting for it for good
            if (!finished) preflightDoneRef.current = false
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [device?.connected, device?.name, isUpdating, target, preflightRun])

    /** Reads the camera again, as the screen does on opening */
    const rerunPreflight = useCallback(() => {
        keepPreviousRef.current = false
        preflightDoneRef.current = false
        setIsPreflightDone(false)
        setPreflightRun(run => run + 1)
    }, [])

    // ── Graceful Disconnect Fallback ───────────────────────────────
    
    useEffect(() => {
        if (isUpdating && device && !device.connected) {
            // A camera in its bootloader is never connected: the DFU library connects itself
            if (isDfuBootloader(device.name)) return
            // Reconnecting and rebooting phases legitimately lose BLE connection
            if (phase === 'reconnecting' || phase === 'rebooting') return
            // Entering DFU, scanning, and flashing phases legitimately lose BLE connection for BLE target
            if (target === 'ble' && (phase === 'entering_dfu' || phase === 'scanning' || phase === 'flashing')) return

            logError('[FW Update] Device unexpectedly disconnected during phase:', phase)
            
            stopReasonRef.current = 'BLE connection lost halfway through the update.'
            // Abort any ongoing operations
            if (abortControllerRef.current) {
                abortControllerRef.current.abort()
            }

            if (!unmountedRef.current) {
                setErrorMsg(stopReasonRef.current)
                advancePhase('failed')
            }
        }
    }, [isUpdating, device?.connected, device, phase, target, advancePhase])

    // ── Himax UART phase listener ──────────────────────────────────

    useEffect(() => {
        if (target !== 'himax' || !isUpdating) return

        const onRx = (event: any) => {
            if (event.type !== 'TEXT_LINE' || event.deviceId !== device?.id) return
            const line: string = event.line

            if (line.includes('Wake') && !line.includes('Wakeup_event')) {
                // The AI processor emits 'Wake <utc>' EVERY time it wakes -
                // including when woken for the SD-card transfer. advancePhase is
                // forward-only and 'waking' sits after 'transferring', so an early
                // Wake used to leapfrog the phase and block
                // advancePhase('transferring'), hiding transfer progress for the
                // whole upload. Only the wake following the flash command
                // ('sending') is the one this phase describes.
                if (phaseRef.current === 'sending') {
                    advancePhase('waking')
                }
            } else if (line.includes('erase_firmware_slot') || line.includes('Erasing firmware slot') || line.includes('erased OK')) {
                // Current firmware: "erase_firmware_slot: slot N ..." / "... erased OK".
                // Legacy strings kept for backward compatibility with older HX6538 builds.
                advancePhase('flashing')
                appendLog(line)
            } else if (line.includes('write_firmware_from_sd') || (line.includes('Writing') && line.includes('bytes to firmware'))) {
                // Current firmware: "write_firmware_from_sd: slot N — application only / full image".
                advancePhase('flashing')
                appendLog(line)
            } else if (line.includes('chunk-verified OK') || line.includes('verify_firmware_slot') || line.includes('verify OK') || line.includes('full verify OK')) {
                // Current firmware: "... chunk-verified OK" and "verify_firmware_slot: slot N verify OK".
                appendLog(line)
            } else if (/Firmware update OK/i.test(line)) {
                // Don't advance to complete yet, runHimaxUpdate handles the sequence
                appendLog(line)
            } else if (/Firmware update FAILED/i.test(line)) {
                appendLog(line)
            }
        }

        bleEventBus.on('textLine', onRx)
        return () => { bleEventBus.removeListener('textLine', onRx) }
    }, [target, isUpdating, device?.id, advancePhase, appendLog])

    // ── Himax flash elapsed clock ──────────────────────────────────
    // Ticks once a second while the flash command is in flight (waking /
    // flashing), driving the "(m:ss elapsed)" suffix on the status label.
    useEffect(() => {
        if (target !== 'himax' || !isUpdating || (phase !== 'waking' && phase !== 'flashing')) return
        const id = setInterval(() => {
            if (flashStartRef.current !== null && !unmountedRef.current) {
                setFlashElapsedSec(Math.floor((Date.now() - flashStartRef.current) / 1000))
            }
        }, 1000)
        return () => clearInterval(id)
    }, [target, isUpdating, phase])


    // ── BLE DFU flow ───────────────────────────────────────────────

    const runBleDfu = useCallback(async (bleFile?: BleFirmwareFile) => {
        if (!device) throw new Error('No device')

        // 1. The package: one picked on the phone, or the catalogue's latest
        let localUri: string
        let flashing: string
        if (bleFile) {
            localUri = bleFile.uri
            flashing = bleFile.name
            appendLog(`Flashing ${bleFile.name} from this phone`)
        } else {
            advancePhase('downloading')
            appendLog('Downloading firmware package...')

            if (!latestFirmware) throw new Error('No firmware available for download. Sync reference data first.')

            localUri = await FirmwareService.ensureFirmwareDownloaded(latestFirmware, {
                signal: abortControllerRef.current?.signal,
                onStateChange: (state) => {
                    if (!unmountedRef.current) setDownloadState(state)
                },
                onProgress: (data) => {
                    if (!unmountedRef.current) setDownloadProgress(data)
                }
            })
            flashing = latestFirmware.version
            appendLog(`Downloaded: ${latestFirmware.version}`)
        }

        const isDfuMode = isDfuBootloader(device?.name)
        let bootloaderAddr = device.id

        // 2. Enter DFU mode (skip if already in DFU)
        if (!isDfuMode) {
            advancePhase('entering_dfu')
            appendLog('Switching to DFU mode...')

            if (device.connected) {
                try {
                    const session = createBleSession(device)
                    await session.execute(() => commandRegistry.dfu())
                    await new Promise(r => setTimeout(r, 500))
                    try {
                        const disSession = createBleSession(device)
                        await disSession.execute(() => commandRegistry.disconnect())
                    } catch (_e) { /* expected */ } finally {
                        await disconnectDevice(device)
                    }
                    await new Promise(r => setTimeout(r, 5000))
                } catch (e) {
                    logWarn('[FW Update] DFU command error (may be expected):', e)
                }
            }
        }

        // 3. Request notification permission on Android 13+
        if (Platform.OS === 'android' && Platform.Version >= 33) {
            try {
                await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
            } catch (_e) { /* non-fatal */ }
        }

        // 4. Scan for bootloader (skip if already in DFU)
        if (!isDfuMode) {
            advancePhase('scanning')
            appendLog('Searching for bootloader...')
            const scannedAddr = await scanForBootloader(10000)
            if (!scannedAddr) throw new Error('Bootloader not found. Make sure the device is nearby.')
            bootloaderAddr = scannedAddr
        }

        appendLog(`Found bootloader: ${bootloaderAddr}`)

        // 5. Flash via Nordic DFU
        advancePhase('flashing')
        appendLog('Flashing firmware via Nordic DFU...')
        let lastMilestone = 0
        await DfuService.startDFU(bootloaderAddr, localUri, (progress: number) => {
            if (!unmountedRef.current) setDfuProgress(progress)
            // Log at 25% milestones for user visibility
            const milestone = Math.floor(progress / 25) * 25
            if (milestone > lastMilestone && milestone <= 100) {
                lastMilestone = milestone
                appendLog(`DFU progress: ${milestone}%`)
            }
        })

        setDfuProgress(100)
        appendLog('DFU transfer complete.')

        // Started in the bootloader: the camera restarts on the new firmware
        // under its own name and address, which this screen does not know
        if (isDfuMode) {
            if (!unmountedRef.current) setNewVersion(flashing)
            appendLog('The camera restarts on its new firmware. Connect to it again from the Engineer Console.')
            advancePhase('complete')
            return
        }

        // 6. Reboot and reconnect
        advancePhase('rebooting')
        appendLog('Device rebooting with new firmware...')
        await new Promise(r => setTimeout(r, 6000))

        advancePhase('reconnecting')
        appendLog('Scanning for device after reboot...')
        const foundId = await scanForOriginalDevice(device.id, 20000)
        if (!foundId) throw new Error('Device not found after DFU reboot.')

        appendLog('Device found. Reconnecting...')
        await connectDevice({ ...device, connected: false } as ExtendedPeripheral, 20000)
        appendLog('Reconnected successfully.')
        await new Promise(r => setTimeout(r, 2000))

        // 7. Set the clock, then verify
        advancePhase('verifying')
        const ver = await afterBleRestart(createBleSession(device), appendLog)
        if (ver && !unmountedRef.current) setNewVersion(ver)

        advancePhase('complete')
    }, [device, latestFirmware, disconnectDevice, connectDevice, advancePhase, appendLog])

    // ── Himax flow ─────────────────────────────────────────────────

    /**
     * `AI ver` and `AI slots`. A `slots` that fails reads as null, as on
     * firmware without the command, unless `strict`, when it throws.
     */
    const readCamera = useCallback(async (strict = false): Promise<CameraReading> => {
        const session = createBleSession(device!)
        let version: string | null = null
        try {
            version = await session.execute(() => commandRegistry.aiver())
        } catch (e) {
            logWarn('[FW Update] AI ver query failed:', e)
        }
        let slots: SlotsReply | null = null
        try {
            slots = await session.execute(() => commandRegistry.slots())
        } catch (e) {
            if (strict) throw e
            logWarn('[FW Update] slots query failed (older firmware?):', e)
        }
        return { version, slots }
    }, [device])

    /**
     * Restart the AI processor into the slot its selector names and wait for
     * it, sending nothing meanwhile, since every command restarts the timer to
     * the sleep the restart waits for. `AI reset` restarts it at its next
     * sleep, a cold boot that labels the slot, and `AI dpd` brings that sleep
     * forward, as the Device Check does. Firmware without `dpd` sleeps on op8.
     */
    const restartCamera = useCallback(async (passLabel: string) => {
        const session = createBleSession(device!)
        try {
            await session.execute(() => commandRegistry.aireset())
        } catch (e) {
            logWarn('[FW Update] AI reset command error/timeout (may be expected):', e)
        }
        try {
            await session.execute(() => commandRegistry.aidpd())
        } catch (e) {
            logWarn('[FW Update] AI dpd failed, waiting for the sleep timer:', e)
        }
        appendLog(`${passLabel}Waiting for AI processor to reboot...`)
        const restarted = (await session.waitForSleep(RESTART_SLEEP_WAIT_MS)) && (await session.waitForWake(RESTART_WAKE_WAIT_MS))
        if (!restarted) logWarn('[FW Update] No restart seen after AI reset and AI dpd')
    }, [device, appendLog])

    /**
     * The check before each `AI firmware` (#374). `firmware` writes the slot
     * opposite the selector and moves the selector to it, so until the camera
     * restarts, a second write lands on the slot it is running from. The
     * camera must run the image in its selected slot and, after an image of
     * this update, that image's camera. If not, it is restarted once, and if
     * still not, the update stops. Resolves 'installed' when the camera
     * already runs `image`, a retried pass whose write landed, so that image
     * is not written over the other camera's slot as well.
     */
    const checkBeforeWrite = useCallback(async (
        image: { variant: CameraVariant; version: string } | null,
        expectRunning: CameraVariant | null,
        passLabel: string,
    ): Promise<'ready' | 'installed'> => {
        const judge = ({ version, slots }: CameraReading): 'ready' | 'installed' | null => {
            if (!slots || !isRunningFromSelectedSlot(slots)) return null
            const running = parseVariant(slots.running)
            if (image && running === image.variant && !!version && version.trim() === image.version.trim()) return 'installed'
            return !expectRunning || running === expectRunning ? 'ready' : null
        }
        const before = judge(await readCamera(true))
        if (before) return before
        appendLog(`${passLabel}The camera is not running its new image yet. Restarting it before anything is written...`)
        await restartCamera(passLabel)
        const after = judge(await readCamera(true))
        if (after) return after
        throw new Error(NOT_RESTARTED)
    }, [readCamera, restartCamera, appendLog])

    /**
     * Send images to the SD card, one straight after the other. Every image's
     * bytes are on the phone and the BLE processor's version is read before
     * the first `FILE_START`, so nothing goes between the first transfer's end
     * and the second's start: AI firmware before Seeed PR 312 goes back to its
     * op8 sleep timer (1 to 2 s) as soon as a transfer ends, and a second
     * transfer that misses that window relies on the transfer's start again
     * after Sleep. Each image's CRC, the one `AI firmware` is given, is the one
     * the transfer computed over the bytes it sent.
     */
    const sendToCard = useCallback(async (
        images: UpdateImage[],
        labelOf: (image: UpdateImage) => string,
        onSent: () => void,
    ) => {
        if (images.length === 0) return
        if (!device?.connected) throw new Error('Device disconnected.')
        const session = createBleSession(device)

        const payloads: Uint8Array[] = []
        for (const image of images) {
            if (image.bytes) {
                payloads.push(image.bytes)
                continue
            }
            const fw = image.fw
            if (!fw) {
                throw new Error(`${image.filename} is not on the SD card as the update needs it, and there is no cloud copy to send. Nothing was installed. Sync reference data and try again.`)
            }
            advancePhase('downloading')
            if (!unmountedRef.current) setPassImage({ filename: image.filename, locationPath: fw.locationPath || null })
            appendLog(`${labelOf(image)}Downloading firmware package...`)
            const localUri = await FirmwareService.ensureFirmwareDownloaded(fw, {
                signal: abortControllerRef.current?.signal,
                onStateChange: (state) => {
                    if (!unmountedRef.current) setDownloadState(state)
                },
                onProgress: (data) => {
                    if (!unmountedRef.current) setDownloadProgress(data)
                }
            })
            appendLog(`${labelOf(image)}Downloaded: ${fw.version}`)
            const bytes = await FirmwareService.readFirmwareAsBytes(localUri)
            if (!bytes) throw new Error('Failed to read firmware bytes')
            payloads.push(bytes)
        }

        // Read once, so the second transfer sends no `ver` of its own
        let bleFirmwareVersion: string | null = null
        try {
            const ver = await session.execute(() => commandRegistry.version())
            bleFirmwareVersion = typeof ver === 'string' ? ver : null
        } catch (e) {
            logWarn('[FW Update] ver failed, so each transfer reads it:', e)
        }

        advancePhase('transferring')
        for (let i = 0; i < images.length; i++) {
            // A screen that has gone sends nothing more; the caller stops on it
            if (unmountedRef.current) return
            const image = images[i]
            const label = labelOf(image)
            if (!unmountedRef.current) {
                setPassImage({ filename: image.filename, locationPath: image.fw?.locationPath || null })
                // Each image's transfer card starts afresh
                setFileTransferProgress(null)
            }
            appendLog(`${label}Sending ${image.filename} to the SD card...`)
            const result = await runFileTransferPipeline(device, {
                filename: image.filename,
                data: payloads[i],
                abortSignal: abortControllerRef.current?.signal,
                bleFirmwareVersion,
                onProgress: (p) => {
                    if (!unmountedRef.current) setFileTransferProgress(p)
                },
            })
            image.crc = typeof result?.crc === 'number' ? crcHex(result.crc) : normaliseCrc(image.fw?.crcChecksum)
            image.onCard = true
            // Presence is in flight; a failed transfer throws and its card stays up
            if (!unmountedRef.current) setFileTransferProgress(null)
            appendLog(`${label}On the card${image.crc ? `, CRC ${image.crc}` : ''}.`)
            onSent()
        }
    }, [device, advancePhase, appendLog])

    /**
     * Step 1 of an AI update: every image on the SD card and correct before
     * any is installed, so a transfer that fails changes nothing on the camera
     * (Seeed's advice of 3 December 2026). What the card holds is asked first,
     * `AI dir` then `AI crc` for each image it names, and an image already
     * there with the right CRC is not sent again: a later run does only what
     * is missing. The rest are sent, back to back.
     */
    const putOnCard = useCallback(async (
        images: UpdateImage[],
        source: HimaxFirmwareSource,
        labelOf: (image: UpdateImage) => string,
        onChange: () => void,
        resend = false,
    ) => {
        if (!device?.connected) throw new Error('Device disconnected.')
        const session = createBleSession(device)
        // Sending again, as asked, reads nothing off the card: every image goes
        const toCheck = resend ? [] : images.filter(image => !image.onCard && !image.bytes)
        if (resend) appendLog('Sending the files again, whatever the card holds.')
        if (toCheck.length > 0) {
            let listing: string[] | null = null
            try {
                listing = parseSdCardFiles(await session.execute(() => commandRegistry.dir()))
            } catch (e) {
                logWarn('[FW Update] dir failed, the card is not known:', e)
            }
            for (const image of toCheck) {
                image.onCard = await checkCardFile(session, image, source, listing, line => appendLog(`${labelOf(image)}${line}`))
            }
        }
        onChange()
        await sendToCard(images.filter(image => !image.onCard), labelOf, onChange)
    }, [device, appendLog, sendToCard])

    /**
     * Install one image already on the card, `AI firmware <file> 0xCRC`, and
     * restart the camera into it unless `restart` is false. `firmware` checks
     * the file's CRC before it touches flash, and each reply leads somewhere
     * different (`aiFirmwareRefusal` in commandRegistry.ts): OK restarts the
     * camera; a CRC mismatch, an old or partial file, sends the file again
     * with `resend` and installs once more; a failure, or a file the camera
     * still could not read after the resends that follow each Sleep, stops
     * the update with the camera as it was, and nothing restarts it.
     * `record` saves the update's progress before the command and after its OK.
     */
    const installImage = useCallback(async (
        image: UpdateImage,
        passLabel: string,
        options: {
            restart: boolean
            record?: { beforeFlash: () => Promise<void>; afterFlash: () => Promise<void> }
            resend?: () => Promise<void>
        },
    ) => {
        if (!device?.connected) throw new Error('Device disconnected.')
        if (unmountedRef.current) return
        setPassImage({ filename: image.filename, locationPath: image.fw?.locationPath || null })
        const session = createBleSession(device)

        // The device reports nothing over BLE while it erases/writes flash
        // (its progress prints go to the local UART console only); the next
        // line we receive is the final "Firmware update OK/FAILED", minutes
        // later. Start the elapsed clock and advance to 'flashing' after a
        // short grace so the UI never sits frozen on "waking up".
        const sendFirmware = async () => {
            advancePhase('sending')
            appendLog(`${passLabel}Installing ${image.filename}${image.crc ? ` (CRC ${image.crc})` : ''}...`)
            await options.record?.beforeFlash()
            flashStartRef.current = Date.now()
            setFlashElapsedSec(0)
            const flashPhaseTimer = setTimeout(() => advancePhase('flashing'), 8000)
            try {
                await session.execute(() => commandRegistry.aifirmware(image.filename, image.crc))
            } finally {
                clearTimeout(flashPhaseTimer)
                flashStartRef.current = null
            }
        }

        try {
            await sendFirmware()
        } catch (e) {
            if (aiFirmwareRefusal(e)?.kind !== 'crc_mismatch' || !options.resend) throw describeRefusal(e, image.filename)
            appendLog(`${passLabel}The ${image.filename} on the card is not the file this update sent (CRC mismatch). Nothing was written. Sending it again...`)
            image.onCard = false
            await options.record?.beforeFlash()
            // The phase machine is forward-only; rewind it so the transfer shows
            phaseRef.current = 'preflight'
            if (!unmountedRef.current) setPhase('preflight')
            await options.resend()
            if (unmountedRef.current) return
            try {
                await sendFirmware()
            } catch (again) {
                throw describeRefusal(again, image.filename)
            }
        }
        await options.record?.afterFlash()

        if (unmountedRef.current) return

        if (!options.restart) {
            // Image 1 of Update software with the Bluetooth update next (#529):
            // the new Bluetooth firmware resets the AI processor when it boots,
            // and the finish restarts the camera before image 2 anyway. Across
            // Seeed PR #284 this restart only waited out its timeouts, 36 s on
            // the bench (WILD-CAAE, 21 November 2026), since the new image
            // cannot answer the old Bluetooth processor.
            appendLog(`${passLabel}Installed. The camera starts it after the Bluetooth update.`)
            return
        }

        appendLog(`${passLabel}Installed. Waiting for device to sleep...`)

        // Wait for the Himax to finish and send Sleep signal
        await session.waitForSleep(5000)
        if (unmountedRef.current) return

        // `firmware` moves the boot selector and schedules nothing, so the
        // camera would start the new image at its next boot of any kind. The
        // reset makes that now, and a cold boot that labels the slot. A fixed
        // wait and `AI ver` polls used to follow, and the polls, restarting
        // the inactivity timer, could hold the restart off (#374).
        advancePhase('rebooting')
        appendLog(`${passLabel}Sending AI reset to boot the new image...`)
        await restartCamera(passLabel)
    }, [device, advancePhase, appendLog, restartCamera])

    /**
     * Poll the AI processor with a light command until it responds, or the
     * timeout elapses. Used before a pass is retried after a transient error:
     * a dropped session ("Session Reset" from bleTransport.clearAll) needs the
     * device answering again before the next command. Not between passes,
     * where the polls restart the inactivity timer the restart waits for.
     */
    const waitForAiReady = useCallback(async (timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs
        let attempt = 0
        while (Date.now() < deadline) {
            if (unmountedRef.current) return
            attempt++
            try {
                const s = createBleSession(device!)
                await s.execute(() => commandRegistry.aiver())
                log(`[FW Update] AI readiness poll ${attempt}: online`)
                appendLog('AI processor is back online.')
                return
            } catch (e: any) {
                log(`[FW Update] AI readiness poll ${attempt} failed: ${e?.message}`)
                await new Promise(r => setTimeout(r, 2500))
            }
        }
        // Proceed anyway - the flash command itself will fail loudly if the
        // device really is gone, and the retry wrapper gets a second chance.
        appendLog('AI processor slow to respond - attempting next image anyway...')
    }, [device, appendLog])

    /**
     * Update the Himax firmware.
     *
     * The WW500 holds TWO firmware images in A/B flash slots (RP3 colour
     * camera and HM0360 night/IR camera). Each `AI firmware` command writes
     * the INACTIVE slot and switches to it, so a full update is two installs,
     * ordered so the device finishes on the camera variant it started with.
     *
     * Both images go to the SD card first, then each is installed in turn,
     * the camera restarting into each (Seeed's advice of 3 December 2026).
     * A transfer that fails leaves the camera as it was, and only the short
     * `AI firmware` crosses each restart.
     *
     * An update this phone left unfinished is finished instead (#374): it
     * ends on the camera that update started on, and installs only what is
     * left, see `planPair`; a file already on the card is not sent again. Its
     * progress is saved before each install, see `services/himaxUpdateRecord.ts`.
     *
     * Falls back to a single image when variant-labelled records are not
     * available (legacy firmware database), and for an explicit SD-card
     * filename or an image picked on the phone.
     */
    const runHimaxUpdate = useCallback(async (
        source: HimaxFirmwareSource = 'sdcard',
        selectedFirmware?: Firmware | string,
        stopAfterFirstImage = false,
        phoneImage?: PhoneAiImage,
        resendFiles = false,
    ) => {
        if (!device?.connected) throw new Error('Device disconnected.')

        // `endVariant`, when known, is the camera the update must leave
        // running: it is restarted once more if not, and the update fails if
        // it still is not. Once it is, the saved record is done with.
        const verifyAndComplete = async (endVariant: HimaxVariant | null) => {
            if (unmountedRef.current) return
            advancePhase('verifying')
            appendLog('Checking new AI firmware version...')
            const onEndCamera = ({ slots }: CameraReading) =>
                !!slots && parseVariant(slots.running) === endVariant && isRunningFromSelectedSlot(slots)
            let reading = await readCamera()
            if (endVariant && reading.slots && !onEndCamera(reading)) {
                appendLog(`The camera is not running the ${endVariant} image yet. Restarting it...`)
                await restartCamera('')
                reading = await readCamera()
                if (!onEndCamera(reading)) throw new Error(NOT_RESTARTED)
            }
            if (reading.version) {
                if (!unmountedRef.current) setNewVersion(reading.version)
                appendLog(`New version: ${reading.version}`)
            }
            if (reading.slots) {
                // Which camera image the device finished on, so the success
                // banner can say "now running ..." with confidence.
                const running = parseVariant(reading.slots.running)
                if (!unmountedRef.current && running !== 'unknown') setRunningVariant(running)
                if (endVariant && onEndCamera(reading)) {
                    await himaxUpdateRecord.clear(device.id)
                    log(`[FW Update] Update finished on the ${endVariant} camera; pending update cleared`)
                }
            }
            try {
                // Empty-SD handshake: the firmware regenerates CONFIG.TXT from its
                // in-RAM OPs at the next sleep, so verifying the OP vector against
                // FACTORY_DEFAULTS confirms the configuration is sane without
                // reading the file. Non-fatal — the update itself is already
                // verified; mismatches are surfaced for the engineer to judge.
                const cfgSession = createBleSession(device)
                const cfg = await verifyConfigDefaults(cfgSession)
                if (cfg.verified) {
                    appendLog(`Configuration verified (${cfg.checkedCount} parameters at defaults)`)
                } else {
                    const details = Object.entries(cfg.mismatches)
                        .map(([idx, m]) => `op${idx}=${m.actual} (default ${m.expected})`)
                        .join(', ')
                    appendLog(`Configuration differs from defaults: ${details}`)
                }
            } catch (e) {
                logWarn('[FW Update] Post-update config verification failed (non-fatal):', e)
            }
            advancePhase('complete')
        }

        advancePhase('preflight')

        // One image, named by hand on the card or picked on the phone: no
        // pair, no record. The variant cannot be known from a bare filename;
        // a phone image's comes from the file or the engineer.
        if (typeof selectedFirmware === 'string' || phoneImage) {
            const image: UpdateImage = phoneImage
                ? { filename: phoneImage.filename, variant: phoneImage.variant, version: phoneImage.version, fw: null, bytes: phoneImage.bytes, onCard: false }
                : { filename: selectedFirmware as string, variant: 'unknown', version: null, fw: null, onCard: true }
            if (phoneImage) {
                appendLog(`${phoneImage.name} from this phone: the ${phoneImage.variant} image, ${phoneImage.version ?? 'build unknown'}, sent as ${phoneImage.filename}`)
            }
            const progress = (done: number) => {
                if (!unmountedRef.current) setPairProgress({ total: 1, onCard: image.onCard ? 1 : 0, done })
            }
            progress(0)
            await sendToCard(image.onCard ? [] : [image], () => '', () => progress(0))
            if (unmountedRef.current) return
            if ((await readCamera()).slots) await checkBeforeWrite(null, null, '')
            await installImage(image, '', {
                restart: true,
                resend: image.bytes ? () => sendToCard([image], () => '', () => progress(0)) : undefined,
            })
            progress(1)
            await verifyAndComplete(null)
            return
        }

        // Resolve the image pair
        const primary: Firmware | null = selectedFirmware ?? latestFirmware
        let pair: Firmware[] = []

        if (primary?.cameraVariant) {
            const otherVariant = primary.cameraVariant === 'RP3' ? 'HM0360' : 'RP3'
            const other = await ReferenceDataService.getLatestHimaxByVariant(otherVariant as 'RP3' | 'HM0360')
            pair = other ? [other, primary] : [primary]
        } else {
            // No variant on the chosen record (or none chosen) - try to build the
            // pair from the latest of each variant, else legacy single image
            const rp3 = await ReferenceDataService.getLatestHimaxByVariant('RP3')
            const hm = await ReferenceDataService.getLatestHimaxByVariant('HM0360')
            if (rp3 && hm) {
                pair = [hm, rp3]
            } else if (primary) {
                pair = [primary]
            } else {
                throw new Error('No firmware available. Sync reference data first.')
            }
        }

        const byVariant = {
            RP3: pair.find(fw => fw.cameraVariant === 'RP3') ?? null,
            HM0360: pair.find(fw => fw.cameraVariant === 'HM0360') ?? null,
        }
        const isPair = pair.length === 2 && !!byVariant.RP3 && !!byVariant.HM0360

        // Older firmware has no `slots`: the order then decides nothing about
        // correctness, only which camera ends up active, and nothing is
        // checked before an install or saved for a finish
        let reading = await readCamera()
        const slotsSupported = !!reading.slots

        // An update this phone left unfinished. One the camera shows finished,
        // or never reached, is dropped; a pending one is finished, below.
        let record = isPair && reading.slots ? await himaxUpdateRecord.load(device.id) : null
        const settleRecord = async () => {
            if (!record || !reading.slots) return null
            const { recordStatus } = classifyHimax({ current: reading.version, slots: reading.slots, record, latest: byVariant })
            if (recordStatus === 'finished' || recordStatus === 'stale') {
                await himaxUpdateRecord.clear(device.id)
                record = null
            }
            return recordStatus
        }
        const finishingTo = (await settleRecord()) === 'pending' ? record?.endVariant ?? null : null

        if (reading.slots && (finishingTo || !isRunningFromSelectedSlot(reading.slots))) {
            // A camera an update left part way may still run its previous
            // image while the selector names the new one. Restart it into the
            // selected slot before working out what is left to install.
            appendLog(finishingTo
                ? 'Finishing the last update. Restarting the camera first...'
                : 'The camera is not running from its selected slot. Restarting it first...')
            await restartCamera('')
            reading = await readCamera()
            if (!reading.slots || !isRunningFromSelectedSlot(reading.slots)) throw new Error(NOT_RESTARTED)
            if (finishingTo && (await settleRecord()) === 'finished') {
                // The restart was all it lacked
                if (!unmountedRef.current) setPairProgress({ total: 2, onCard: 2, done: 2 })
                await verifyAndComplete(finishingTo)
                return
            }
        }

        // The camera the update ends on: the one an unfinished update started
        // on, else the one running now. Each install switches the device to
        // the newly-written slot, so the OTHER camera's image goes first and
        // this one's last, and an image the camera already runs is not
        // installed again.
        const running = reading.slots ? parseVariant(reading.slots.running) : 'unknown'
        const endVariant: HimaxVariant | null = isPair
            ? record?.endVariant ?? (running !== 'unknown' ? running : null)
            : null
        let plan = pair
        if (pair.length === 1) {
            appendLog('Only one camera variant available - single-image update')
        } else {
            appendLog(`Device is running the ${running} camera image`)
            if (endVariant) plan = planPair(endVariant, reading.slots, reading.version, byVariant)
        }
        const total = pair.length
        const skipped = total - plan.length

        // This run's images, in install order. A release with no CRC recorded
        // is checked against the one this phone's last transfer of it computed.
        const earlier = (filename: string) => record?.images.find(image => image.filename === filename)
        const images: UpdateImage[] = plan.map(fw => {
            const filename = firmware83Filename(fw.version, fw.buildDate, fw.cameraVariant)
            const before = earlier(filename)
            return {
                filename,
                variant: parseVariant(fw.cameraVariant ?? undefined),
                version: fw.version,
                fw,
                crc: normaliseCrc(fw.crcChecksum) ?? (before?.version === fw.version ? normaliseCrc(before.crc) : undefined),
                onCard: false,
            }
        })
        const labelOf = (image: UpdateImage) => total === 2
            ? `[${skipped + images.indexOf(image) + 1}/2 ${image.variant}] `
            : ''

        // What the record saves before each install; none without `slots`,
        // since it could not say which camera to end on
        const recordBase = endVariant && reading.slots ? {
            startedAt: record?.startedAt ?? new Date().toISOString(),
            endVariant,
            startActiveSlot: record ? record.startActiveSlot : reading.slots.activeSlot,
            startVersion: record ? record.startVersion : reading.version,
        } : null
        const recordImages = (): HimaxUpdateImage[] =>
            [byVariant[otherCamera(endVariant!)]!, byVariant[endVariant!]!].map(fw => {
                const filename = firmware83Filename(fw.version, fw.buildDate, fw.cameraVariant)
                const now = images.find(image => image.filename === filename)
                const before = earlier(filename)
                const onCard = now ? now.onCard : before?.onCard
                const crc = now ? now.crc : before?.crc
                return {
                    variant: fw.cameraVariant as HimaxVariant,
                    version: fw.version,
                    filename,
                    ...(onCard === undefined ? {} : { onCard }),
                    ...(crc ? { crc } : {}),
                }
            })
        const saveRecord = (sent: number, flashed: number) =>
            recordBase ? himaxUpdateRecord.save(device.id, { ...recordBase, images: recordImages(), sent, flashed }) : Promise.resolve()

        const progress = (done: number) => {
            if (!unmountedRef.current) {
                setPairProgress({ total, onCard: skipped + images.filter(image => image.onCard).length, done })
            }
        }

        // Errors from a transient link drop (the AI reset between installs
        // tears the BLE session down) - retried once after re-establishing contact.
        const TRANSIENT_ERROR = /Session Reset|DEVICE_DISCONNECTED|time.?out/i
        const retriedOnce = async (passLabel: string, step: () => Promise<void>) => {
            try {
                await step()
            } catch (e: any) {
                if (!TRANSIENT_ERROR.test(String(e?.message ?? e))) throw e
                appendLog(`${passLabel}Link dropped - reconnecting and retrying once...`)
                if (!unmountedRef.current) setInterPassWait(true)
                try {
                    await waitForAiReady(25000)
                } finally {
                    if (!unmountedRef.current) setInterPassWait(false)
                }
                if (unmountedRef.current) return
                phaseRef.current = 'preflight'
                if (!unmountedRef.current) setPhase('preflight')
                await step()
            }
        }

        // 1. Every image on the card, before any is installed
        // A retry after a dropped link sends only what the first try did not
        let resend = resendFiles
        await retriedOnce('', async () => {
            const all = resend
            resend = false
            await putOnCard(images, source, labelOf, () => progress(skipped), all)
        })
        if (unmountedRef.current) return

        // 2. Install each in turn, the camera restarting into each
        for (let i = 0; i < images.length; i++) {
            const image = images[i]
            // This image's place in the pair: a finish starts at image 2
            const n = skipped + i
            const passLabel = labelOf(image)
            // The camera the install must find running: the image this update
            // installed before it, or for a finish, the other camera's image
            // the last update left it on
            const expectRunning: CameraVariant | null = i > 0
                ? images[i - 1].variant
                : (skipped > 0 && endVariant ? otherCamera(endVariant) : null)

            progress(n)
            if (i > 0) {
                // The phase machine is forward-only; rewind it for the second install
                phaseRef.current = 'preflight'
                if (!unmountedRef.current) setPhase('preflight')
                appendLog(`Installing the second image (${image.variant})...`)
            }

            // Update software stops after install 1 for the Bluetooth update (#529)
            const stopsHere = stopAfterFirstImage && n === 0 && images.length > 1
            await retriedOnce(passLabel, async () => {
                if (slotsSupported) {
                    if (!unmountedRef.current) setInterPassWait(n > 0)
                    let check: 'ready' | 'installed'
                    try {
                        check = await checkBeforeWrite(
                            { variant: image.variant, version: image.version ?? '' }, expectRunning, passLabel)
                    } finally {
                        if (!unmountedRef.current) setInterPassWait(false)
                    }
                    if (check === 'installed') {
                        appendLog(`${passLabel}The camera already runs this image.`)
                        await saveRecord(n + 1, n + 1)
                        return
                    }
                }
                // A file a CRC refusal left unsent, on a retry
                if (!image.onCard) await sendToCard([image], labelOf, () => progress(n))
                await installImage(image, passLabel, {
                    restart: !stopsHere,
                    record: {
                        beforeFlash: () => saveRecord(n + 1, n),
                        afterFlash: () => saveRecord(n + 1, n + 1),
                    },
                    resend: image.fw ? () => sendToCard([image], labelOf, () => progress(n)) : undefined,
                })
            })
            if (unmountedRef.current) return
            if (stopsHere) {
                if (!unmountedRef.current) setStoppedAfterFirstImage(true)
                progress(1)
                appendLog('Image 1 of 2 installed, and image 2 is on the card. Image 2 is installed after the Bluetooth update.')
                advancePhase('complete')
                return
            }
        }

        progress(total)

        await verifyAndComplete(endVariant)
    }, [device, latestFirmware, advancePhase, appendLog, putOnCard, sendToCard, installImage, waitForAiReady, readCamera, restartCamera, checkBeforeWrite])

    // ── Public start ───────────────────────────────────────────────

    /** Runs the update; resolves true when it finished, false when it failed */
    const startUpdate = useCallback(async (options?: StartUpdateOptions): Promise<boolean> => {
        setIsUpdating(true)
        setErrorMsg(null)
        setNewVersion(null)
        setProgressLogs([])
        setDfuProgress(0)
        setFileTransferProgress(null)
        setPassImage(null)
        setDownloadProgress(null)
        setDownloadState('idle')
        setPairProgress(null)
        setInterPassWait(false)
        setStoppedAfterFirstImage(false)
        phaseRef.current = 'idle'
        setPhase('idle')
        
        abortControllerRef.current = new AbortController()
        stopReasonRef.current = null

        // Mark DFU in progress so the disconnect banner is suppressed
        if (device?.id) dispatch(setDfuStatus({ id: device.id, status: true }))
        // The offline pre-download must not delete the image this update reads
        const releaseCache = FirmwareService.holdCache()
        let finished = false

        try {
            if (target === 'ble') {
                await runBleDfu(options?.bleFile)
            } else {
                await runHimaxUpdate(options?.himaxSource, options?.selectedFirmware, options?.stopAfterFirstImage, options?.himaxFile, options?.resendFiles)
            }
            // Read through the ref: the run moves it, which the compiler cannot see
            finished = (phaseRef.current as UpdatePhase) === 'complete'
        } catch (err: any) {
            if (!unmountedRef.current) {
                logError(`[FW Update] ${target} update failed:`, err)
                setErrorMsg(stopReasonRef.current ?? (err.message || String(err)))
                advancePhase('failed')
            }
        } finally {
            releaseCache()
            keepPreviousRef.current = finished
            // Clear DFU flag regardless of success/failure
            if (device?.id) dispatch(setDfuStatus({ id: device.id, status: false }))
            if (!unmountedRef.current) setIsUpdating(false)
        }
        return finished
    }, [target, runBleDfu, runHimaxUpdate, advancePhase, dispatch, device?.id])

    // ── Derived values ─────────────────────────────────────────────

    const labels = target === 'ble' ? BLE_PHASE_LABELS : HIMAX_PHASE_LABELS
    // Stage-aware status for dual-image updates: an honest boundary message
    // while waiting for the device to restart, and which image is being sent
    // or installed otherwise. Both downloads come before either transfer.
    let statusLabel = labels[phase]
    if (target === 'himax' && isUpdating && pairProgress && pairProgress.total > 1 && phase !== 'downloading') {
        const { total, onCard, done } = pairProgress
        if (interPassWait) {
            statusLabel = done > 0
                ? `Image ${done} of ${total} installed, waiting for the camera to restart...`
                : 'Waiting for the camera to answer again...'
        } else {
            statusLabel = phase === 'transferring' || onCard < total
                ? `[Sending image ${Math.min(onCard + 1, total)} of ${total}] ${labels[phase]}`
                : `[Installing image ${Math.min(done + 1, total)} of ${total}] ${labels[phase]}`
        }
    }
    // While the Himax writes flash the phone hears nothing over BLE — show a
    // ticking elapsed clock so the long quiet window reads as work, not a hang.
    if (target === 'himax' && isUpdating && (phase === 'waking' || phase === 'flashing') && flashElapsedSec > 0) {
        const mm = Math.floor(flashElapsedSec / 60)
        const ss = String(flashElapsedSec % 60).padStart(2, '0')
        statusLabel = `${statusLabel} (${mm}:${ss} elapsed)`
    }

    // For BLE DFU and Himax File Transfer, interpolate real progress during specific phases
    let progress: number
    if (target === 'ble' && phase === 'flashing') {
        // Interpolate between scanning(0.18) and rebooting(0.82)
        progress = 0.18 + (dfuProgress / 100) * (0.82 - 0.18)
    } else if (target === 'himax' && phase === 'transferring') {
        // Interpolate between downloading(0.08) and sending(0.52) so the bar never jumps backwards
        const pct = fileTransferProgress ? fileTransferProgress.percentage / 100 : 0
        progress = PHASE_PROGRESS.downloading + pct * (PHASE_PROGRESS.sending - PHASE_PROGRESS.downloading)
    } else {
        progress = PHASE_PROGRESS[phase]
    }

    // Dual-image update: four equal stages, send 1, send 2, install 1 and
    // install 2, so the bar never runs backwards from one to the next.
    if (target === 'himax' && pairProgress && pairProgress.total > 1) {
        const within = phase === 'transferring'
            ? (fileTransferProgress ? fileTransferProgress.percentage / 100 : 0)
            : INSTALL_SHARE[phase] ?? 0
        progress = phase === 'complete'
            ? 1
            : Math.min(1, (pairProgress.onCard + pairProgress.done + within) / (2 * pairProgress.total))
    }

    const cancelUpdate = useCallback(() => {
        if (abortControllerRef.current) {
            abortControllerRef.current.abort()
        }
    }, [])

    const isBatteryLow = batteryLevel !== null && batteryLevel < 30
    // A reading this low almost always means the battery rail is not powered at
    // all - i.e. the device is running from USB / a bench supply with no (or
    // flat-flat) batteries. Surfaced so the UI can say "external power?" instead
    // of presenting a scary-but-meaningless percentage.
    const isLikelyExternalPower = batteryLevel !== null && batteryLevel <= 5
    const isComplete = phase === 'complete'
    const isFailed = phase === 'failed'

    const displayPreviousVersion = target === 'ble' && previousVersion
        ? convertBleToSemanticVersion(previousVersion)
        : previousVersion
    const displayNewVersion = target === 'ble' && newVersion
        ? convertBleToSemanticVersion(newVersion)
        : newVersion

    return {
        // Phase state
        phase,
        progress,
        statusLabel,
        isUpdating,
        isComplete,
        isFailed,
        progressLogs,
        errorMsg,
        
        // Raw transfer state
        downloadState,
        downloadProgress,
        fileTransferProgress,
        passImage,

        // Pre-flight
        batteryLevel,
        isBatteryLow,
        isLikelyExternalPower,
        previousVersion: displayPreviousVersion,
        newVersion: displayNewVersion,
        latestFirmware,
        isPreflightDone,
        sdCardFiles,
        availableDbFirmwares,
        runningVariant,
        cameraSlots,
        updateRecord,
        pairProgress,
        bleBehind,
        stoppedAfterFirstImage,

        // Actions
        startUpdate,
        cancelUpdate,
        rerunPreflight,
    }
}
