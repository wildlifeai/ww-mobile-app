import { useCallback } from 'react'
import { ExtendedPeripheral } from '../redux/slices/devicesSlice'
import { createBleSession } from '../ble/session/createBleSession'
import { mdIntervalHold, testModeBitsHold } from '../ble/session/mdIntervalHold'
import { commandRegistry } from '../ble/protocol/commandRegistry'
import { OP_PARAMETER } from './useDeviceSettings'
import { DEFAULT_LORAWAN_PING_MINUTES } from '../utils/projectLorawanPing'
import { log, logError, logWarn } from '../utils/logger'
import { describeProjectFlash, FLASH_MODE_OP_VALUE, LIGHT_CHECK_INTERVAL_MINUTES, ProjectFlashColumns, resolveProjectFlashOps } from '../utils/projectFlash'
import { DEPLOYMENT_INTERVAL_BEFORE_DPD_MS, ProjectBurstColumns, resolveProjectBurstOps } from '../utils/projectBurst'
import { describeDetectionThreshold, ProjectDetectionThresholdColumns, resolveModelThresholdOp } from '../utils/projectDetectionThreshold'
import { formatGPSString } from '../utils/gpsUtils'
import { keepAwake } from '../ble/session/keepAwake'
import { flashHold } from '../ble/session/flashHold'
import { flashLedHold } from '../ble/session/flashLedHold'
import { forgetCapturePause } from '../ble/session/capturePause'
import { dayNightUpdates } from '../utils/dayNightSwitch'


export interface DeploymentConfig {
    deploymentId: string
    captureMethod: 'activity' | 'timelapse' | 'mixed' | 'unknown'
    motionInterval?: number
    timelapseInterval?: number
    location?: {
        latitude: number
        longitude: number
        altitude: number
    }
    recordGpsInImages?: boolean
    /**
     * op17 for the activity and mixed methods, from the project's
     * sensitivity via `mdSensitivityLevel`. Omitted means medium (2), the
     * database default. Timelapse writes 0 whatever this says.
     */
    mdSensitivity?: 1 | 2 | 3
    /**
     * The project's capture flash columns. Omitted leaves op13/op34 to op36
     * alone, which after a reset means no flash and no night IR - only the dev
     * deployment screen, which has no project of its own, should do that.
     */
    flash?: ProjectFlashColumns
    /**
     * The flash brightness in percent, chosen on Start Monitoring: op9 for
     * the photos and op22 for the motion frames, always the same value.
     * Written only with a `flash` that is on. Omitted leaves the reset's 50
     * in both.
     */
    flashBrightness?: number
    /**
     * The project's pictures per trigger and their interval, written as op5
     * and op6, with op8 raised to outlast the interval when there is more than
     * one capture. Omitted leaves op5 and op6 alone and op8 at 1000: the dev
     * deployment screen writes its own op5 and has no project interval.
     */
    burst?: ProjectBurstColumns
    /** The raw BMP is recorded alongside each JPEG, so op5 is doubled (#317). */
    recordRawBmp?: boolean
    /**
     * The project's detection threshold, written as op16 (#342). Omitted
     * leaves op16 at the reset's 60, the firmware's default.
     */
    detectionThreshold?: ProjectDetectionThresholdColumns
    /**
     * The project's `lorawan_required`, written as op32: the project's
     * check-in period when it is on, 0 (never join) when it is off, which also
     * stops the join failures at sites with no gateway. Omitted leaves the
     * reset's default, LoRaWAN on.
     */
    lorawanRequired?: boolean
    /** The project's check-in period, `resolveLorawanPingMinutes` (#551). Omitted is the default, 240. */
    lorawanPingMinutes?: number
    /**
     * Day/night camera switching, as `planDayNight` decided it: true writes
     * op26 = 1 and op24 for the periodic light check. False or omitted leaves
     * the reset's op26 = 0 and op24 = 0, so the camera keeps its image.
     */
    dayNightSwitching?: boolean
}

/**
 * op32 as a deployment writes it: the project's check-in period when the
 * project requires LoRaWAN (#532, #551), 0 when it does not. Null on firmware
 * without the flash mode (op34), which predates op32's LoRaWAN meaning: there
 * it was the hi-res switch, and is left alone. The deployment records the same
 * value, since the camera no longer sends its ping period and silence is
 * judged from it (ww-backend #372).
 */
export const deploymentPingMinutes = (required: boolean, periodMinutes: number, currentOps: string[]): number | null =>
    currentOps.length <= OP_PARAMETER.FLASH_MODE ? null : (required ? periodMinutes : 0)

/** One `setop` a deployment's configuration writes */
export type OpUpdate = { index: number, value: number }

/**
 * The op writes for the project's capture method, in the order they go out:
 * op10, the camera, last. Null for a method the app does not know, which
 * writes nothing.
 */
export const captureMethodUpdates = (config: DeploymentConfig): OpUpdate[] | null => {
    const updates: OpUpdate[] = []
    // The project's sensitivity, not a constant: every deployment used to
    // run at 1 whatever the project said (#316).
    const sensitivity = config.mdSensitivity ?? 2

    if (config.captureMethod === 'activity') {
        // Motion detection mode
        updates.push({ index: OP_PARAMETER.MD_SENSITIVITY, value: sensitivity })
        updates.push({ index: OP_PARAMETER.MD_INTERVAL, value: config.motionInterval || 1000 })
        updates.push({ index: OP_PARAMETER.TIMELAPSE_INTERVAL, value: 0 })
        updates.push({ index: OP_PARAMETER.INTERVAL_BEFORE_DPD, value: DEPLOYMENT_INTERVAL_BEFORE_DPD_MS })
        updates.push({ index: OP_PARAMETER.CAMERA_ENABLED, value: 1 }) // Enable last
    } else if (config.captureMethod === 'timelapse') {
        // Timelapse mode
        const interval = config.timelapseInterval || 300
        // op11 = 0 is what switches motion detection off. op17 is left as
        // the reset left it: since Seeed PR #276 it takes 1-3 only, and
        // the 0 this used to write is refused there.
        updates.push({ index: OP_PARAMETER.MD_INTERVAL, value: 0 })
        updates.push({ index: OP_PARAMETER.TIMELAPSE_INTERVAL, value: interval })
        updates.push({ index: OP_PARAMETER.INTERVAL_BEFORE_DPD, value: DEPLOYMENT_INTERVAL_BEFORE_DPD_MS })
        updates.push({ index: OP_PARAMETER.CAMERA_ENABLED, value: 1 }) // Enable last
    } else if (config.captureMethod === 'mixed') {
        // Mixed mode (Activity + Timelapse)
        const interval = config.timelapseInterval || 300
        updates.push({ index: OP_PARAMETER.MD_SENSITIVITY, value: sensitivity })
        updates.push({ index: OP_PARAMETER.MD_INTERVAL, value: config.motionInterval || 1000 })
        updates.push({ index: OP_PARAMETER.TIMELAPSE_INTERVAL, value: interval })
        updates.push({ index: OP_PARAMETER.INTERVAL_BEFORE_DPD, value: DEPLOYMENT_INTERVAL_BEFORE_DPD_MS })
        updates.push({ index: OP_PARAMETER.CAMERA_ENABLED, value: 1 }) // Enable last
    } else {
        return null
    }
    return updates
}

/**
 * The project's capture flash as op writes: op13 FLASH_LED, op9 and
 * op22 with the brightness when the caller has one and the flash is on, then op34 to op36,
 * then op24 for the light sensor mode. Firmware older than ae_review has no
 * op34 to op36, where the setop would bounce off its bounds check: op13 alone
 * still chooses the LED there, and the light verdict in op25 plays the part of
 * the mode.
 *
 * The light sensor mode also turns on the periodic light check (op24,
 * `LIGHT_CHECK_INTERVAL_MINUTES`), which the reset leaves at 0. Without it a
 * quiet camera at dusk never takes the reading that arms its night IR (18
 * December 2026). Every other mode keeps the reset's 0.
 */
export const flashUpdates = (flash: ProjectFlashColumns, currentOps: string[], brightness?: number): OpUpdate[] => {
    const { mode, led, windowStart, windowMinutes } = resolveProjectFlashOps(flash)
    const ledUpdates: OpUpdate[] = [{ index: OP_PARAMETER.FLASH_LED, value: led }]
    // One brightness for the photos (op9) and the motion frames (op22). With
    // the flash off there is nothing to be bright: the reset's values stay.
    // On a 23-entry table op22 is a flash duration, as in the reset.
    if (brightness !== undefined && led !== 0) {
        ledUpdates.push({ index: OP_PARAMETER.LED_BRIGHTNESS, value: brightness })
        if (currentOps.length > 23) ledUpdates.push({ index: OP_PARAMETER.MD_FLASH_BRIGHTNESS_PERCENT, value: brightness })
    }
    if (currentOps.length <= OP_PARAMETER.FLASH_TOD_DURATION) return ledUpdates
    const updates: OpUpdate[] = [
        ...ledUpdates,
        { index: OP_PARAMETER.FLASH_MODE, value: mode },
        { index: OP_PARAMETER.FLASH_TOD_START, value: windowStart },
        { index: OP_PARAMETER.FLASH_TOD_DURATION, value: windowMinutes },
    ]
    if (mode === FLASH_MODE_OP_VALUE.light_sensor) {
        updates.push({ index: OP_PARAMETER.AE_CHECK_INTERVAL, value: LIGHT_CHECK_INTERVAL_MINUTES })
    }
    return updates
}

/** The project's burst as op writes: op5, op6 and op8, in that order (see `configureBurst`) */
export const burstUpdates = (burst: ProjectBurstColumns, recordRawBmp = false): OpUpdate[] => {
    const { numPictures, pictureIntervalMs, intervalBeforeDpdMs } = resolveProjectBurstOps(burst, recordRawBmp)
    return [
        { index: OP_PARAMETER.NUM_PICTURES, value: numPictures },
        { index: OP_PARAMETER.PICTURE_INTERVAL, value: pictureIntervalMs },
        { index: OP_PARAMETER.INTERVAL_BEFORE_DPD, value: intervalBeforeDpdMs },
    ]
}

/** The project's detection threshold as op16 (see `configureDetectionThreshold`) */
export const thresholdUpdates = (threshold: ProjectDetectionThresholdColumns): OpUpdate[] =>
    [{ index: OP_PARAMETER.MODEL_THRESHOLD, value: resolveModelThresholdOp(threshold) }]

/** op32 as `deploymentPingMinutes` decides it, or nothing on firmware where op32 means something else */
export const lorawanUpdates = (required: boolean, periodMinutes: number, currentOps: string[]): OpUpdate[] => {
    const minutes = deploymentPingMinutes(required, periodMinutes, currentOps)
    return minutes === null ? [] : [{ index: OP_PARAMETER.LORAWAN_PING_MINUTES, value: minutes }]
}

/**
 * Every op `configure` writes for this configuration, whatever the device
 * held before: op19 and op20 by `setDeploymentId`, then the capture method,
 * flash, burst, threshold and LoRaWAN as the config asks. Built from the same
 * functions `configure` writes from, so the two cannot drift apart.
 *
 * The deployment's reset leaves these alone (`leaveToCaller`): it used to
 * write the factory value and the configuration then wrote the project's,
 * two writes where one does. On the bench on 15 December 2026 that was op6,
 * op8, op16, op17 and op32 on every start, 1.7 s on a slow link.
 */
export const configuredOps = (config: DeploymentConfig, currentOps: string[]): Set<number> => {
    const updates: OpUpdate[] = [
        { index: OP_PARAMETER.IMAGES_FILE_INDEX, value: 0 },
        { index: OP_PARAMETER.IMAGES_COUNT, value: 0 },
        ...(captureMethodUpdates(config) ?? []),
        ...(config.flash ? flashUpdates(config.flash, currentOps, config.flashBrightness) : []),
        ...(config.burst ? burstUpdates(config.burst, config.recordRawBmp) : []),
        ...(config.detectionThreshold ? thresholdUpdates(config.detectionThreshold) : []),
        ...(config.lorawanRequired !== undefined
            ? lorawanUpdates(config.lorawanRequired, config.lorawanPingMinutes ?? DEFAULT_LORAWAN_PING_MINUTES, currentOps)
            : []),
        ...dayNightUpdates(config.dayNightSwitching === true, currentOps),
    ]
    return new Set(updates.map(u => u.index))
}

export const useDeploymentConfiguration = () => {

    /**
     * Sets deployment ID on device using the modern single-line approach (AI setdid)
     * 
     * Note: The legacy OP-based approach (writing UUID chunks to OP indices 20-27) 
     * has been removed as firmware no longer supports those parameters.
     */
    const setDeploymentId = useCallback(async (
        session: any,
        deploymentId: string,
        location?: { latitude: number; longitude: number; altitude: number },
        recordGpsInImages?: boolean,
        currentOps?: string[]
    ): Promise<void> => {
        log('[DeployConfig] Setting deployment ID:', deploymentId)

        await session.execute(() => commandRegistry.setdid(deploymentId))
        log('[DeployConfig] Deployment ID set successfully via AI setdid')

        // Reset image directory counters so the new deployment starts at IMAGES.000
        // Firmware creates /MEDIA/<id>/IMAGES.<NNN>/ subdirectories but does not
        // auto-reset the index when setdid is called.
        if (!currentOps || currentOps.length <= OP_PARAMETER.IMAGES_FILE_INDEX || currentOps[OP_PARAMETER.IMAGES_FILE_INDEX] !== '0') {
            await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.IMAGES_FILE_INDEX, value: 0 }))
        } else {
            log('[DeployConfig] Skipping reset of Op 20 (already 0)')
        }

        if (!currentOps || currentOps.length <= OP_PARAMETER.IMAGES_COUNT || currentOps[OP_PARAMETER.IMAGES_COUNT] !== '0') {
            await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.IMAGES_COUNT, value: 0 }))
        } else {
            log('[DeployConfig] Skipping reset of Op 19 (already 0)')
        }
        
        log('[DeployConfig] Image directory counters handled (Op 19+20)')

        // Always enforce GPS writing based on privacy setting. formatGPSString
        // owns the wire format: the firmware splits on spaces and needs six
        // fields, so the decimal "lat,lon,alt" sent here before was one token,
        // silently discarded, and privacy mode never cleared anything (#315).
        if (recordGpsInImages && location) {
            const { latitude, longitude, altitude } = location
            await session.execute(() => commandRegistry.setgps(formatGPSString(latitude, longitude, altitude)))
            log('[DeployConfig] Real GPS location set as EXIF fallback')
        } else {
            // Zeroes if privacy enabled or no location provided
            await session.execute(() => commandRegistry.setgps(formatGPSString(0, 0, 0)))
            log('[DeployConfig] GPS zeroed out (Privacy mode or missing location)')
        }
    }, [])

    /**
     * Helper to apply updates sequentially. Each write is recorded in
     * `currentOps`, so a later step that writes the same parameter compares
     * against what this one left: op8 is written by the capture method and
     * then, for a burst, again by configureBurst.
     */
    const applyUpdates = useCallback(async (session: any, updates: { index: number, value: number }[], currentOps: string[]) => {
        for (const { index, value } of updates) {
            if (currentOps && currentOps.length > index) {
                if (currentOps[index] === value.toString()) {
                    log(`[DeployConfig] Skipping parameter ${index} (already ${value})`)
                    continue
                }
            }

            log(`[DeployConfig] Setting parameter ${index} to ${value}`)
            await session.execute(() => commandRegistry.setop({ index, value: value.toString() }))
            if (currentOps && currentOps.length > index) currentOps[index] = value.toString()
        }
    }, [])

    /**
     * Configures capture method settings (motion detection or timelapse)
     */
    const configureCaptureMethod = useCallback(async (
        session: any,
        config: DeploymentConfig,
        currentOps: string[]
    ): Promise<void> => {
        log('[DeployConfig] Configuring capture method:', config.captureMethod)

        const updates = captureMethodUpdates(config)
        if (!updates) {
            logWarn('[DeployConfig] Unknown capture method:', config.captureMethod)
            return
        }
        log(`[DeployConfig] ${config.captureMethod}: sensitivity ${config.mdSensitivity ?? 2}, timelapse ${config.timelapseInterval || 300} s`)
        await applyUpdates(session, updates, currentOps)
    }, [applyUpdates])

    /**
     * Writes the project's capture flash to the device: op34 FLASH_MODE, op13
     * FLASH_LED and, in time-of-day mode, op35/op36 for the window.
     *
     * The reset before this leaves op13 = 0 and op34 = 0, so without this step
     * a deployment captures unlit and, because the firmware's
     * `ledFlashIsActive()` also gates the STROBE-driven IR for motion frames,
     * sees nothing at night (#282). op21 (which LED lights those motion
     * frames) keeps its factory default, and op22 (how bright) follows op9; this only decides
     * whether the gate in front of them is open.
     */
    const configureFlash = useCallback(async (
        session: any,
        flash: ProjectFlashColumns,
        currentOps: string[],
        brightness?: number
    ): Promise<void> => {
        log(`[DeployConfig] Configuring capture flash: ${describeProjectFlash(flash)}, brightness ${brightness ?? 'from the reset'}`)
        if (currentOps.length <= OP_PARAMETER.FLASH_TOD_DURATION) {
            logWarn(`[DeployConfig] Firmware reports ${currentOps.length} parameters — writing the LED only, no flash mode`)
        }
        await applyUpdates(session, flashUpdates(flash, currentOps, brightness), currentOps)
    }, [applyUpdates])

    /**
     * Writes the project's burst to the device: op5 NUM_PICTURES, op6
     * PICTURE_INTERVAL and op8 INTERVAL_BEFORE_DPD, for motion and timelapse
     * alike (#317).
     *
     * The reset before this preserves op5, so without the write a device keeps
     * whatever count the card held, and it sets op6 to the factory 500 ms.
     * With the raw BMP recorded, op5 is twice the project value, because the
     * firmware alternates JPEG and BMP through the same count.
     *
     * op8 is the interval plus a second when there is a next capture to wait
     * for: the firmware sleeps mid-burst once op8 has run out (Seeed #208).
     * This runs after the capture method, so its op8 is the one that stays.
     */
    const configureBurst = useCallback(async (
        session: any,
        burst: ProjectBurstColumns,
        currentOps: string[],
        recordRawBmp = false
    ): Promise<void> => {
        const [numPictures, pictureInterval, intervalBeforeDpd] = burstUpdates(burst, recordRawBmp)
        log(`[DeployConfig] Configuring burst: op5 ${numPictures.value}${recordRawBmp ? ' (JPEG + BMP)' : ''}, op6 ${pictureInterval.value} ms, op8 ${intervalBeforeDpd.value} ms`)

        await applyUpdates(session, [numPictures, pictureInterval, intervalBeforeDpd], currentOps)
    }, [applyUpdates])

    /**
     * Writes the project's detection threshold to the device as op16
     * MODEL_THRESHOLD, the percent itself since Seeed PR #289 (#342, #520).
     *
     * The reset before this sets op16 to 60, the firmware's default, so a
     * project at 60% writes nothing here. Only a model on the device reads
     * op16; it is written whatever the model, since with none the value is
     * never read.
     */
    const configureDetectionThreshold = useCallback(async (
        session: any,
        threshold: ProjectDetectionThresholdColumns,
        currentOps: string[]
    ): Promise<void> => {
        log(`[DeployConfig] ${describeDetectionThreshold(threshold)}`)

        await applyUpdates(session, thresholdUpdates(threshold), currentOps)
    }, [applyUpdates])

    /** op32 from the project's `lorawan_required` and check-in period, as `deploymentPingMinutes` decides it */
    const configureLorawan = useCallback(async (
        session: any,
        required: boolean,
        periodMinutes: number,
        currentOps: string[]
    ): Promise<void> => {
        const updates = lorawanUpdates(required, periodMinutes, currentOps)
        if (updates.length === 0) {
            logWarn(`[DeployConfig] Firmware reports ${currentOps.length} parameters, so op32 is not the LoRaWAN ping on it; not writing it`)
            return
        }
        log(`[DeployConfig] LoRaWAN ${required ? `on, ping every ${updates[0].value} min` : 'off'} (op32 ${updates[0].value})`)
        await applyUpdates(session, updates, currentOps)
    }, [applyUpdates])

    /**
     * Complete deployment configuration in one atomic operation
     */
    const configure = useCallback(async (
        device: ExtendedPeripheral,
        config: DeploymentConfig,
        providedOps?: string[]
    ): Promise<void> => {
        log('[DeployConfig] Starting deployment configuration sequence...')
        const session = createBleSession(device)

        try {
            // op11 is the deployment's from here. A motion test holds it at the
            // same 1000 ms this writes, so an op11 restore a dropped test left
            // owed could not tell the two apart and would later put a deployed
            // camera back to 0, and a Start Monitoring card test still running
            // would restore over this write when it ends (#274). The reset
            // below clears op18 too, so an owed op18 restore goes the same way (#705).
            await mdIntervalHold.forget(device.id)
            await testModeBitsHold.forget(device.id)

            // Transaction pre-flight: fetch ops. A copy, because the steps
            // below record their writes in it and the caller's table is theirs.
            const currentOps: string[] = [...(providedOps || await session.execute(commandRegistry.getops))]

            // From here the deployment owns op8 (the capture method writes it,
            // and a burst raises it). A keepAwake hold or owed restore from
            // before must not put an earlier value back over it (#317).
            await keepAwake.forget(device.id)

            // The flash is the project's from here too: op34 and op13 are
            // written from it, and op9 and op22 here or by the reset before. A restore a
            // dropped bench test left owed would put the test's originals
            // back over them at the next motion test (#383, #387), and the
            // project's LED can be the very one the test held.
            await flashHold.forget(device.id)
            await flashLedHold.forget(device.id)

            // So are op7 and op11, motion detection and time-lapse: a restore
            // an interrupted photo left owed applies where the camera reads
            // 0, and a project without one of them writes 0 here (#684).
            await forgetCapturePause(device.id)

            // 1. Set deployment ID (with auto-fallback and GPS enforce)
            await setDeploymentId(session, config.deploymentId, config.location, config.recordGpsInImages, currentOps)

            // 2. Configure capture settings
            await configureCaptureMethod(session, config, currentOps)

            // 3. Capture flash from the project, when the caller has one
            if (config.flash) {
                await configureFlash(session, config.flash, currentOps, config.flashBrightness)
            }

            // 4. Pictures per trigger, their interval and the op8 that
            // outlasts it, likewise. Last of the op8 writers on purpose.
            if (config.burst) {
                await configureBurst(session, config.burst, currentOps, config.recordRawBmp)
            }

            // 5. The detection threshold (op16), likewise
            if (config.detectionThreshold) {
                await configureDetectionThreshold(session, config.detectionThreshold, currentOps)
            }

            // 6. LoRaWAN on or off (op32), likewise
            if (config.lorawanRequired !== undefined) {
                await configureLorawan(session, config.lorawanRequired, config.lorawanPingMinutes ?? DEFAULT_LORAWAN_PING_MINUTES, currentOps)
            }

            // 7. Day/night camera switching (op26) and its periodic light
            // check (op24), when the caller's plan turned it on. Last, so the
            // camera cannot switch image while the earlier writes go out.
            if (config.dayNightSwitching) {
                log('[DeployConfig] Day/night switching on (op26 1); the light-sensor flash above set the light check timer')
                await applyUpdates(session, dayNightUpdates(true, currentOps), currentOps)
            }

            log('[DeployConfig] Deployment configuration complete (Atomic)')
        } catch (error) {
            logError('[DeployConfig] Configuration transaction failed:', error)
            throw new Error(`Failed to configure deployment: ${error}`)
        }
    }, [setDeploymentId, configureCaptureMethod, configureFlash, configureBurst, configureDetectionThreshold, configureLorawan, applyUpdates])

    return {
        configure,
        setDeploymentId,
        configureCaptureMethod,
        configureFlash,
        configureBurst,
        configureDetectionThreshold,
        configureLorawan,
    }
}
