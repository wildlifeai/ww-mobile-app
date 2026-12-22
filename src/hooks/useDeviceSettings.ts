import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert } from 'react-native'
import { ExtendedPeripheral } from '../redux/slices/devicesSlice'
import { createBleSession } from '../ble/session/createBleSession'
import { commandRegistry } from '../ble/protocol/commandRegistry'
import { log, logError, logWarn } from '../utils/logger'
import { executeResetToDefaults } from '../ble/workflows/resetToDefaults'
import { forgetCapturePause } from '../ble/session/capturePause'


/**
 * Operational Parameter Indices
 * Maps friendly names to CONFIG.TXT parameter indices
 */
export const OP_PARAMETER = {
    SEQUENCE_NUMBER: 0,
    NUM_NN_ANALYSES: 1,
    NUM_POSITIVE_NN_ANALYSES: 2,
    NUM_COLD_BOOTS: 3,
    NUM_WARM_BOOTS: 4,
    NUM_PICTURES: 5,
    PICTURE_INTERVAL: 6,
    TIMELAPSE_INTERVAL: 7,
    INTERVAL_BEFORE_DPD: 8,
    LED_BRIGHTNESS: 9,
    CAMERA_ENABLED: 10,
    MD_INTERVAL: 11,
    FLASH_DURATION: 12,
    FLASH_LED: 13,
    MODEL_PROJECT: 14,
    MODEL_VERSION: 15,
    MODEL_THRESHOLD: 16,
    MD_SENSITIVITY: 17,
    TEST_MODE_BITS: 18,
    IMAGES_COUNT: 19,
    IMAGES_FILE_INDEX: 20,
    /** LED used to illuminate motion-detection frames while asleep: 0 = none, 1 = visible, 2 = IR */
    MD_FLASH_LED: 21,
    /** Brightness of the motion-detection illumination (percent; 16 hardware levels) */
    MD_FLASH_BRIGHTNESS_PERCENT: 22,
    /** AE Mean (0-255) below this means the scene is dark and the flash is needed */
    AE_DARK_THRESHOLD: 23,
    /** Minutes between periodic AE light checks (flash in AE mode, timelapse disabled). 0 disables */
    AE_CHECK_INTERVAL: 24,
    /** Last AE flash decision (0/1). Runtime state - not user-set */
    AE_FLASH_STATE: 25,
    /** Automatic light-based camera image switching: 0 = off (manual switchslot only), 1 = switch on each light verdict. Deployed at 0 since #304 */
    SLOT_SWITCH: 26,
    /** Software white-balance RED gain, Q8.8 (256 = 1.0x, 0 = correction off). RP3 colour camera only */
    WB_RED_GAIN: 27,
    /** Software white-balance BLUE gain, Q8.8 (256 = 1.0x, 0 = correction off). RP3 colour camera only */
    WB_BLUE_GAIN: 28,
    /** RP camera auto-exposure: 0 = off (init-table exposure), 1 = on. See firmware ae.c */
    CAM_AE_ENABLE: 29,
    /** RP camera auto-exposure target: raw bright-quartile (p75) luma, 0-250 (0 = built-in default) */
    CAM_AE_TARGET: 30,
    /** RP camera white balance: 0 = off, 1 = auto (grey-world per frame), 2 = manual op27/op28 */
    CAM_WB_MODE: 31,
    /**
     * LoRaWAN ping period in minutes; 0 = never try to join the network
     * (Charles Palmer, 6 October 2026, was RFU_1). On firmware before
     * ae_review (September 2026) this index was CAM_RESOLUTION, the hi-res
     * switch, so nothing writes it to a camera without the flash mode (op34).
     */
    LORAWAN_PING_MINUTES: 32,
    /**
     * Motion wake threshold: the camera wakes when more than this many of the
     * HM0360's 16 x 16 motion cells show motion. 1-255, firmware default 4
     * (Seeed PR #276). Reserved and ignored on firmware before it, which reports
     * 0; before ae_review (Sep 2026) it was MD_BLOCK_NUM_MAX. Read it through
     * `mdBlockThresholdOf`, which tells the three apart.
     */
    MD_BLOCK_THRESHOLD: 33,
    /** Capture flash mode: 0 = off, 1 = AE (light sensor decides), 2 = always on, 3 = time of day. See firmware flash_led_modes_proposal.md */
    FLASH_MODE: 34,
    /** FLASH_MODE time of day: minutes after midnight UTC when the flash turns on */
    FLASH_TOD_START: 35,
    /** FLASH_MODE time of day: minutes the flash stays on, wrapping past midnight */
    FLASH_TOD_DURATION: 36,
    /**
     * RP camera auto-exposure state, written by the firmware, not user-set:
     * the exposure in lines (8-5000) the AE loop last reached, restored at the
     * next wake when op29 is 1 so AE starts there instead of the init table's
     * 2368 lines (Seeed PR #283). 0 = none saved. Kept out of FACTORY_DEFAULTS.
     */
    CAM_AE_EXPOSURE: 37,
    /**
     * RP camera auto-exposure state, written by the firmware, not user-set:
     * the analog gain code (0-960 = 1x-16x) reached with op37, restored with
     * it (Seeed PR #283). Kept out of FACTORY_DEFAULTS.
     */
    CAM_AE_GAIN: 38,
} as const

/**
 * op32's factory default: the 12-hour ping the BLE processor has always used
 * ("Ping timer set to 43200s"). A reset writes it, so a reset camera matches
 * the firmware's own default.
 */
export const LORAWAN_PING_DEFAULT_MINUTES = 720

/**
 * op33 MD_BLOCK_THRESHOLD as the device reports it, or null when its firmware
 * has no threshold.
 *
 * The firmware of Seeed PR #276 made op33 the motion wake threshold and
 * replaces an out-of-range value at load, so it never reports 0. Firmware
 * before it reserves op33 and reports 0. Firmware before ae_review has no op34
 * and used op33 for MD_BLOCK_NUM_MAX. So a threshold is a value of 1 to 255 on
 * a table that reaches op34, and anything else means "no threshold here": the
 * reset leaves op33 alone, and the motion test keeps its old behaviour.
 *
 * The same firmware stopped sending a motion grid for the first image of a
 * burst (always empty), so this is also how the motion test knows whether its
 * first grid belongs to image 1 or image 2.
 */
export function mdBlockThresholdOf(ops: readonly string[] | null | undefined): number | null {
    if (!ops || ops.length <= OP_PARAMETER.FLASH_MODE) return null
    const value = Number(ops[OP_PARAMETER.MD_BLOCK_THRESHOLD])
    return Number.isInteger(value) && value >= 1 && value <= 255 ? value : null
}

/**
 * op13 FLASH_LED, by index: `FLASH_LED_LABELS[value]` names one.
 *
 * Lives beside OP_PARAMETER because it describes an op value rather than any
 * one screen. Four hand-written copies of this array had drifted apart before
 * it was centralised, disagreeing on whether index 1 was "Visible" or "White".
 */
export const FLASH_LED_LABELS = ['Off', 'White', 'IR'] as const

/**
 * op34 FLASH_MODE, by value: `FLASH_MODE_OP_LABELS[value]` names one.
 *
 * The same four modes the project's `flash_mode` column names in words; the
 * translation between the two vocabularies is in `utils/projectFlash.ts`.
 */
export const FLASH_MODE_OP_LABELS = ['Off', 'Light sensor', 'Always on', 'Time of day'] as const

/**
 * Test mode bitmask flags for OP_PARAMETER.TEST_MODE_BITS.
 * These control diagnostic capture behaviour on the Himax firmware.
 *
 * Nothing uses it since the Save BMP option was retired on 21 September 2026; it stays
 * until that is final (see useStartDeployment.ts), and the tag keeps knip quiet until then.
 * @public
 */
// eslint-disable-next-line no-bitwise
export const TEST_BIT_SAVE_BMP = 1 << 1  // bit 1 = 2, alternates between JPG and BMP files

/**
 * Factory default values for ALL operational parameters.
 * These match the firmware's behaviour when no MANIFEST folder exists on SD card.
 */
export const FACTORY_DEFAULTS: Record<number, number> = {
    [OP_PARAMETER.SEQUENCE_NUMBER]: 1,
    [OP_PARAMETER.NUM_NN_ANALYSES]: 0,
    [OP_PARAMETER.NUM_POSITIVE_NN_ANALYSES]: 0,
    [OP_PARAMETER.NUM_COLD_BOOTS]: 0,
    [OP_PARAMETER.NUM_WARM_BOOTS]: 0,
    [OP_PARAMETER.NUM_PICTURES]: 1,
    [OP_PARAMETER.PICTURE_INTERVAL]: 500,
    [OP_PARAMETER.TIMELAPSE_INTERVAL]: 0,
    [OP_PARAMETER.INTERVAL_BEFORE_DPD]: 1000,
    // 50, not the firmware's 5: at 5% the December 2026 field trial's photos
    // were unlit at night. The same as op22 below, on purpose (Victor, 22
    // December 2026): photos and motion frames are lit alike.
    [OP_PARAMETER.LED_BRIGHTNESS]: 50,
    [OP_PARAMETER.CAMERA_ENABLED]: 1,
    [OP_PARAMETER.MD_INTERVAL]: 0,
    [OP_PARAMETER.FLASH_DURATION]: 100,
    [OP_PARAMETER.FLASH_LED]: 0,
    [OP_PARAMETER.MODEL_PROJECT]: 0,
    [OP_PARAMETER.MODEL_VERSION]: 0,
    // A percent since Seeed PR #289, and 60 is that firmware's own default.
    // Older firmware reads it as the raw int8 output, (60 + 128) / 256 = 73%.
    [OP_PARAMETER.MODEL_THRESHOLD]: 60,
    [OP_PARAMETER.MD_SENSITIVITY]: 1,
    [OP_PARAMETER.TEST_MODE_BITS]: 0,
    [OP_PARAMETER.IMAGES_COUNT]: 0,
    [OP_PARAMETER.IMAGES_FILE_INDEX]: 0,
    [OP_PARAMETER.MD_FLASH_LED]: 2,
    // 50%: bench 5% was too dim for night-time motion detection at typical
    // camera-to-subject distances. The IR LED only fires during each MD
    // frame's integration window (HM0360 STROBE-gated, ~15 ms pulses).
    [OP_PARAMETER.MD_FLASH_BRIGHTNESS_PERCENT]: 50,
    [OP_PARAMETER.AE_DARK_THRESHOLD]: 65,
    // 0 = no periodic AE check while asleep (#304). The firmware only runs a
    // check when something consumes the verdict, so with SLOT_SWITCH off this
    // interval only bites when the project deploys op34 in AE mode, where the
    // per-capture check already covers it. 15 minutes of extra wakes bought
    // nothing but battery.
    //
    // That last part was wrong (18 December 2026): the per-capture check
    // needs a capture, and at dusk a quiet camera with an unlit motion sensor
    // takes none, so it never learns it is dark. A light-sensor project now
    // writes 30 here after the reset (`flashUpdates`). The reset's 0 stays
    // for every other mode.
    [OP_PARAMETER.AE_CHECK_INTERVAL]: 0,
    [OP_PARAMETER.AE_FLASH_STATE]: 0,
    // 0 = the deployment stays on the camera it started in (#304).
    //
    // 1 switches the active firmware slot after each AE light check, and
    // resetOps diff-writes this during every deployment, so every camera the
    // app had touched ran with it on. Each switch is a reboot into the other
    // image at the next sleep, and the gain-based rule carries no hysteresis
    // (Seeed#204), so marginal light made cameras oscillate between the colour
    // and mono slots for a whole dusk.
    //
    // The cost of this default is real: a camera deployed in daylight stays on
    // the colour slot overnight, and the IR flash only helps the mono one. Pick
    // the camera for the site on the device screen until the day/night choice
    // becomes a project setting the way the flash did (#282).
    //
    // Since 15 December 2026 it is one, carried by the flash columns: a
    // light-sensor IR project on a camera holding both images gets op26 = 1
    // and op24 = 30 written after this reset (`dayNightSwitch.ts`). This
    // default stays 0 for every other camera.
    [OP_PARAMETER.SLOT_SWITCH]: 0,
    [OP_PARAMETER.WB_RED_GAIN]: 286,
    [OP_PARAMETER.WB_BLUE_GAIN]: 326,
    // 29-36: firmware in-RAM defaults (fatfs_task.c op_parameter[],
    // ae_review_to_merge 931ef923). Including them means resetOps clears bench
    // experiments at deployment start and configVerification covers them. 32
    // is the LoRaWAN ping since 6 October 2026, and 33 the motion wake
    // threshold since Seeed PR #276 (reserved before it, see
    // mdBlockThresholdOf).
    //
    // op34 is 0: the flash mode is off after a reset, matching the firmware's
    // own default. It is not the value a deployed camera runs on - the
    // deployment writes op13 and op34 from the project straight after this
    // reset (#282) - and holding it at 0 here keeps the reset a clean slate,
    // so a bench-set always-on flash cannot follow the device into the field.
    // op35 and op36 are its time-of-day window, unused in the other modes.
    [OP_PARAMETER.CAM_AE_ENABLE]: 1,
    [OP_PARAMETER.CAM_AE_TARGET]: 110,
    [OP_PARAMETER.CAM_WB_MODE]: 1,
    // LoRaWAN on by default, as before op32 had a meaning; a deployment then
    // writes 0 for a project that does not require it (see configureLorawan)
    [OP_PARAMETER.LORAWAN_PING_MINUTES]: LORAWAN_PING_DEFAULT_MINUTES,
    // The firmware default since Seeed PR #276, which refuses 0. Written only
    // to firmware that has the threshold (resetToDefaults), so a reset on
    // older firmware is what it was.
    [OP_PARAMETER.MD_BLOCK_THRESHOLD]: 4,
    [OP_PARAMETER.FLASH_MODE]: 0,
    [OP_PARAMETER.FLASH_TOD_START]: 0,
    [OP_PARAMETER.FLASH_TOD_DURATION]: 0,
    // op37 CAM_AE_EXPOSURE and op38 CAM_AE_GAIN are deliberately absent. The
    // firmware writes them itself on every wake, so a reset to 0 at each
    // deployment would throw away the exposure the camera has reached, and the
    // first wakes at a bright site would start from the init table again;
    // configVerification would also flag values that change on every wake.
}



/**
 * Device settings interface
 * Only includes user-configurable parameters (5-13, 21-24, 27-28)
 */
/**
 * Tracking counters the factory reset always preserves - single source of
 * truth for executeResetToDefaults and DeviceResetScreen's display table.
 * (SEQUENCE_NUMBER is handled separately: preserved only once non-zero.)
 * Lives here rather than resetToDefaults.ts because useDeviceSettings and
 * that workflow import each other - a module-level Set there evaluates
 * before the cycle resolves and OP_PARAMETER is still undefined.
 */
export const RESET_PRESERVED_OPS: ReadonlySet<number> = new Set<number>([
    OP_PARAMETER.NUM_NN_ANALYSES,
    OP_PARAMETER.NUM_POSITIVE_NN_ANALYSES,
    OP_PARAMETER.NUM_COLD_BOOTS,
    OP_PARAMETER.NUM_WARM_BOOTS,
    OP_PARAMETER.NUM_PICTURES,
    OP_PARAMETER.IMAGES_COUNT,
    OP_PARAMETER.IMAGES_FILE_INDEX,
])

export interface DeviceSettings {
    numPictures?: number              // Index 5 - Images per trigger (default: 1)
    pictureInterval?: number           // Index 6 - Interval between images in ms (default: 500)
    timelapseInterval?: number         // Index 7 - Timelapse interval in seconds, 0=disabled (default: 0)
    intervalBeforeDpd?: number         // Index 8 - Inactivity timeout in ms (default: 1000)
    ledBrightness?: number             // Index 9 - LED brightness 0-100%, 0=dim (default: 50)
    // Note: OP_PARAMETER.CAMERA_ENABLED (Index 10) is removed. The firmware permanently defaults it to 1.
    motionDetectInterval?: number      // Index 11 - Motion detection interval in ms, 0=disabled (default: 0)
    flashDuration?: number             // Index 12 - Flash duration in ms (default: 100)
    flashLed?: number                  // Index 13 - LED mask: 0=off, 1=visible, 2=IR (default: 0)
    mdFlashLed?: number                // Index 21 - MD illumination LED while asleep: 0=none, 1=visible, 2=IR (default: 2)
    mdFlashBrightness?: number         // Index 22 - MD illumination brightness in percent (default: 50)
    aeDarkThreshold?: number           // Index 23 - AE mean (0-255) below which the scene is dark (default: 65)
    aeCheckInterval?: number           // Index 24 - Minutes between periodic AE light checks, 0=off (default: 15)
    wbRedGain?: number                 // Index 27 - Software WB red gain, Q8.8 (256=1.0x, 0=off). RP3 only (default: 286)
    wbBlueGain?: number                // Index 28 - Software WB blue gain, Q8.8 (256=1.0x, 0=off). RP3 only (default: 326)
}

export interface QuiesceOptions {
    quickMode?: boolean
    isEndDeployment?: boolean
    cachedOps?: string[] | null
    sessionScope?: any
}

/** A lost link ends the quiesce at once. Any other failed write is a failed step, and the quiesce goes on. */
const isLostLink = (err: unknown): boolean => {
    const errMsg = err instanceof Error ? err.message : String(err)
    return errMsg.includes('disconnected') || errMsg.includes('found') || errMsg.includes('cleared')
}

export interface UseDeviceSettingsReturn {
    updateSettings: (device: ExtendedPeripheral, settings: Partial<DeviceSettings>) => Promise<void>
    applyPreset: (device: ExtendedPeripheral, preset: 'default' | 'motion-detect' | 'timelapse') => Promise<void>
    quiesceDevice: (device: ExtendedPeripheral, options?: QuiesceOptions) => Promise<void>
    resetToDefaults: (device: ExtendedPeripheral, onProgress?: (step: string, progress: number) => void) => Promise<void>
    isUpdating: boolean
}

/**
 * Hook for managing device operational parameters stored in CONFIG.TXT on SD card
 * 
 * @example
 * ```tsx
 * const { updateSettings, applyPreset, isUpdating } = useDeviceSettings({
 *     device: bleDevice,
 *     onSettingsUpdated: () => log('Settings updated!'),
 *     onError: (err) => Alert.alert('Error', err.message)
 * })
 * 
 * // Update individual settings
 * await updateSettings({ motionDetectInterval: 2000 })
 * 
 * // Apply a preset configuration
 * await applyPreset('motion-detect')
 * ```
 */
export const useDeviceSettings = (options?: { onSettingsUpdated?: () => void, onError?: (err: Error) => void }): UseDeviceSettingsReturn => {
    const { onSettingsUpdated, onError } = options || {}
    const [isUpdating, setIsUpdating] = useState(false)

    // Safety: Track if component is still mounted to avoid state updates/commands after unmount
    const isMounted = useRef(true)
    useEffect(() => {
        isMounted.current = true
        return () => { isMounted.current = false }
    }, [])

    /**
     * Update multiple operational parameters on the device
     */
    const updateSettings = useCallback(async (device: ExtendedPeripheral, settings: Partial<DeviceSettings>) => {
        if (!device || !device.connected) {
            const error = new Error('No device connected')
            if (onError) onError(error)
            return
        }

        try {
            setIsUpdating(true)
            log('[useDeviceSettings] Updating settings:', settings)

            // Map settings to parameter index/value pairs
            const updates: Array<{ index: number; value: number }> = []

            if (settings.numPictures !== undefined) {
                updates.push({ index: OP_PARAMETER.NUM_PICTURES, value: settings.numPictures })
            }
            if (settings.pictureInterval !== undefined) {
                updates.push({ index: OP_PARAMETER.PICTURE_INTERVAL, value: settings.pictureInterval })
            }
            if (settings.timelapseInterval !== undefined) {
                updates.push({ index: OP_PARAMETER.TIMELAPSE_INTERVAL, value: settings.timelapseInterval })
            }
            if (settings.intervalBeforeDpd !== undefined) {
                updates.push({ index: OP_PARAMETER.INTERVAL_BEFORE_DPD, value: settings.intervalBeforeDpd })
            }
            if (settings.ledBrightness !== undefined) {
                updates.push({ index: OP_PARAMETER.LED_BRIGHTNESS, value: settings.ledBrightness })
            }
            if (settings.motionDetectInterval !== undefined) {
                updates.push({ index: OP_PARAMETER.MD_INTERVAL, value: settings.motionDetectInterval })
            }
            if (settings.flashDuration !== undefined) {
                updates.push({ index: OP_PARAMETER.FLASH_DURATION, value: settings.flashDuration })
            }
            if (settings.flashLed !== undefined) {
                updates.push({ index: OP_PARAMETER.FLASH_LED, value: settings.flashLed })
            }
            if (settings.mdFlashLed !== undefined) {
                updates.push({ index: OP_PARAMETER.MD_FLASH_LED, value: settings.mdFlashLed })
            }
            if (settings.mdFlashBrightness !== undefined) {
                updates.push({ index: OP_PARAMETER.MD_FLASH_BRIGHTNESS_PERCENT, value: settings.mdFlashBrightness })
            }
            if (settings.aeDarkThreshold !== undefined) {
                updates.push({ index: OP_PARAMETER.AE_DARK_THRESHOLD, value: settings.aeDarkThreshold })
            }
            if (settings.aeCheckInterval !== undefined) {
                updates.push({ index: OP_PARAMETER.AE_CHECK_INTERVAL, value: settings.aeCheckInterval })
            }
            if (settings.wbRedGain !== undefined) {
                updates.push({ index: OP_PARAMETER.WB_RED_GAIN, value: settings.wbRedGain })
            }
            if (settings.wbBlueGain !== undefined) {
                updates.push({ index: OP_PARAMETER.WB_BLUE_GAIN, value: settings.wbBlueGain })
            }

            // Camera is always enabled by firmware.

            const session = createBleSession(device)
            let currentOps: string[] | null = null
            try {
                currentOps = await session.execute(commandRegistry.getops)
            } catch (err) {
                logWarn('[useDeviceSettings] Pre-fetch Ops bulk fetch failed, proceeding blindly', err)
            }

            // Send each update with a small delay to avoid overwhelming the device
            for (const { index, value } of updates) {
                // Safety check before each step
                if (!isMounted.current || !device.connected) {
                    throw new Error('Update cancelled: Device disconnected or component unmounted')
                }

                if (currentOps && currentOps.length > index) {
                    if (currentOps[index] === value.toString()) {
                        log(`[useDeviceSettings] Skipping parameter ${index} (already ${value})`)
                        continue
                    }
                }

                log(`[useDeviceSettings] Setting parameter ${index} to ${value}`)
                await session.execute(() => commandRegistry.setop({ index, value }))
            }

            log('[useDeviceSettings] All settings updated successfully')
            if (onSettingsUpdated) {
                onSettingsUpdated()
            }
        } catch (error) {
            logError('[useDeviceSettings] Error updating settings:', error)
            const err = error instanceof Error ? error : new Error('Failed to update settings')
            if (onError) {
                onError(err)
            } else {
                Alert.alert('Error', 'Failed to update device settings')
            }
        } finally {
            setIsUpdating(false)
        }
    }, [onSettingsUpdated, onError])

    /**
     * Apply a preset configuration
     */
    const applyPreset = useCallback(async (device: ExtendedPeripheral, preset: 'default' | 'motion-detect' | 'timelapse') => {
        log(`[useDeviceSettings] Applying preset: ${preset}`)

        const settings: Partial<DeviceSettings> = {
            numPictures: 3,
            pictureInterval: 1500,
            timelapseInterval: 60,
            ledBrightness: 5,
            // Camera enabled is assumed to always be true by firmware defaults
            motionDetectInterval: 1000,
            flashDuration: 100,
            flashLed: 0
        }

        if (preset === 'motion-detect') {
            Object.assign(settings, {
                timelapseInterval: 0,
                pictureInterval: 500
            })
        } else if (preset === 'timelapse') {
            Object.assign(settings, {
                motionDetectInterval: 0,
                timelapseInterval: 900,
                numPictures: 1,
                pictureInterval: 0
            })
        }

        await updateSettings(device, settings)
    }, [updateSettings])

    /**
     * Safely quiesces the device (stops autonomous capture triggers but keeps camera enabled).
     * 
     * Actions:
     * 1. Clear Motion Detection interval (Op 11 = 0)
     * 2. Clear Timelapse interval (Op 7 = 0)
     * 3. Enable Camera (Op 10 = 1) - Ensures device is ready for commands/preview unless isEndDeployment is true
     *
     * Each interval write is tried even when the other fails, and the quiesce
     * rejects at the end when either was not cleared, since a camera with an
     * interval still set goes on taking pictures (#607). A lost link rejects at once.
     *
     * @param options Quiesce configurations
     */
    const quiesceDevice = useCallback(async (device: ExtendedPeripheral, options?: QuiesceOptions) => {
        const logPrefix = '[DeviceSettings]'
        if (!device || !device.connected) {
            logWarn(`${logPrefix} Skipping quiesce: Device not connected`)
            return
        }

        log(`${logPrefix} Quiescing device (EndDeployment: ${options?.isEndDeployment})...`)
        try {
            if (!isMounted.current || !device.connected) return
            
            // Allow caller to inject existing session context to prevent overlapping flows
            const session = options?.sessionScope || createBleSession(device)
            let currentOps = options?.cachedOps
            
            if (!currentOps) {
                try {
                    currentOps = await session.execute(commandRegistry.getops)
                } catch (err) {
                    logWarn(`${logPrefix} Ops fetch failed, continuing without state`, err)
                }
            }

            // 2. Clear Intervals (Op 11 = 0, Op 7 = 0) - ALWAYS do this
            log(`${logPrefix} 2. Clearing Motion & Timelapse intervals...`)

            // This 0 is for good: a restore an interrupted photo left owed
            // must not turn a stopped camera's motion detection back on (#684)
            await forgetCapturePause(device.id)

            const notCleared: number[] = []
            for (const index of [OP_PARAMETER.MD_INTERVAL, OP_PARAMETER.TIMELAPSE_INTERVAL]) {
                if (!isMounted.current || !device.connected) return
                if (currentOps && currentOps[index] === '0') continue
                try {
                    await session.execute(() => commandRegistry.setop({ index, value: '0' }))
                } catch (err) {
                    // If the error is fatal, we stop.
                    if (isLostLink(err)) throw err
                    logWarn(`${logPrefix} Failed to clear op ${index}:`, err)
                    notCleared.push(index)
                }
            }

            if (!isMounted.current || !device.connected) return
            
            // 3. Optional Enable Camera (Op 10 = 1)
            // If optimizing for End Deployment, skip camera enable since we are disconnecting soon
            if (options?.isEndDeployment) {
                log(`${logPrefix} 3. Skipping Camera Enable due to end deployment...`)
            } else {
                log(`${logPrefix} 3. Enabling camera (Op 10=1)...`)
                try {
                    if (!isMounted.current || !device.connected) return
                    
                    if (!currentOps || currentOps[OP_PARAMETER.CAMERA_ENABLED] !== '1') {
                        await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.CAMERA_ENABLED, value: '1' }))
                    } else {
                        log(`${logPrefix} Camera already enabled (Op 10=1), skipping write.`)
                    }
                } catch (err) {
                     if (isLostLink(err)) throw err

                     logWarn(`${logPrefix} Check failed, forcing enable...`)
                     if (!isMounted.current || !device.connected) return
                     await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.CAMERA_ENABLED, value: '1' }))
                }
            }
            if (notCleared.length > 0) {
                throw new Error(`Quiesce incomplete: could not clear op ${notCleared.join(' and op ')}`)
            }
            log(`${logPrefix} Device quiesced successfully.`)
        } catch (error) {
            logError(`${logPrefix} Error quiescing device:`, error)
            throw error
        }
    }, [])

    /**
     * Full factory reset: reads current OPs, writes only those that differ
     * from FACTORY_DEFAULTS, erases any loaded AI model, clears the
     * deployment ID, and zeroes GPS.
     *
     * Each setop/setgps command receives a confirmation response from the
     * firmware, so no verification pass is needed.
     *
     * @param device The connected BLE device
     * @param onProgress Optional callback for progress updates (step description, 0-1 progress)
     */
    const resetToDefaults = useCallback(async (device: ExtendedPeripheral, onProgress?: (step: string, progress: number) => void) => {
        if (!device || !device.connected) {
            throw new Error('Device not connected')
        }

        try {
            setIsUpdating(true)
            const session = createBleSession(device)

            // The reset's 0 in op7 and op11 is a setting, which a restore an
            // interrupted photo left owed could not tell from its own (#684)
            await forgetCapturePause(device.id)
            await executeResetToDefaults(session, {
                onProgress,
                isCancelled: () => !isMounted.current || !device.connected
            })
        } catch (error) {
            logError('[ResetDefaults] Error during factory reset:', error)
            throw error
        } finally {
            setIsUpdating(false)
        }
    }, [])

    return {
        updateSettings,
        applyPreset,
        quiesceDevice,
        resetToDefaults,
        isUpdating
    }
}
