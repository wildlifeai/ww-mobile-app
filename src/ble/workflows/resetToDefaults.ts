import { BleSession } from '../session/createBleSession'
import { commandRegistry } from '../protocol/commandRegistry'
import { log, logWarn } from '../../utils/logger'
import { formatGPSString } from '../../utils/gpsUtils'
import { FACTORY_DEFAULTS, OP_PARAMETER, RESET_PRESERVED_OPS, mdBlockThresholdOf } from '../../hooks/useDeviceSettings'

export interface ResetToDefaultsOptions {
    onProgress?: (step: string, progress: number) => void
    isCancelled?: () => boolean
    currentOps?: string[] | null
    skipIdentityReset?: boolean
    /**
     * Keep the loaded AI model: skip erasemodel AND leave op14/op15
     * (MODEL_PROJECT/MODEL_VERSION) untouched. Deployment flows must set
     * this - syncAiModel is the model authority there, and the old
     * behaviour erased the freshly-synced model AFTER the sync step
     * (pipeline order: syncAiModel -> ... -> resetOps), so every model
     * deployment started modelless: MD wakes fired but the NN never ran.
     */
    preserveModel?: boolean
    /**
     * Ops the caller writes straight after the reset, whatever they hold:
     * left as they are here, since the factory value would only be
     * overwritten. The Start Monitoring reset passes `configuredOps` (the
     * configuration's own list), which spared five writes a start on the
     * bench on 15 December 2026. The returned table shows these as the device
     * holds them, so the caller's diff-write still writes each one that differs.
     */
    leaveToCaller?: ReadonlySet<number>
}

/**
 * Full factory reset: reads current OPs, writes only those that differ
 * from FACTORY_DEFAULTS, erases any loaded AI model, clears the
 * deployment ID, and zeroes GPS.
 *
 * Each setop/setgps command receives a confirmation response from the
 * firmware, so no verification pass is needed.
 *
 * Returns the op table as it stands after the reset - the snapshot it read,
 * with every value it wrote applied - or null when the ops could not be read.
 * Callers that keep configuring the device must use this rather than their own
 * pre-reset snapshot: a diff-write against stale values skips exactly the
 * parameters the reset has just changed underneath it.
 */
export async function executeResetToDefaults(
    session: Pick<BleSession, 'execute'>,
    options?: ResetToDefaultsOptions
): Promise<string[] | null> {
    const { onProgress, isCancelled } = options || {}

    // Step 1: Read current OPs (this also wakes the device from DPD)
    onProgress?.('Reading current parameters...', 0.1)
    log('[ResetDefaults] Reading current operational parameters...')
    let currentOps: string[] | null = options?.currentOps !== undefined ? options.currentOps : null
    if (options?.currentOps === undefined) {
        try {
            currentOps = await session.execute(commandRegistry.getops)
            log(`[ResetDefaults] Current OPs: ${currentOps?.join(' ')}`)
        } catch (err) {
            logWarn('[ResetDefaults] Could not read current OPs, will write all defaults', err)
        }
    } else {
        log(`[ResetDefaults] Using provided current OPs: ${currentOps?.join(' ')}`)
    }

    if (isCancelled && isCancelled()) throw new Error('Reset cancelled')

    // Step 2: Diff against FACTORY_DEFAULTS — only write what differs
    const opsToWrite: { index: number; value: number }[] = []
    for (const [indexStr, defaultValue] of Object.entries(FACTORY_DEFAULTS)) {
        const index = parseInt(indexStr, 10)

        // 1) Do not reset sequence number if it is higher than 0
        if (index === OP_PARAMETER.SEQUENCE_NUMBER && currentOps && currentOps.length > index) {
            if (parseInt(currentOps[index], 10) > 0) continue
        }

        // 1a) Device capability gate: never write an op the connected firmware
        // does not report. Pre-camera-stack firmware has a 23-entry table where
        // indices 21/22 mean FLASH_LED_START_TIME/DURATION - writing the newer
        // MD-flash defaults there would silently program wrong behaviour
        // (writes beyond the table merely bounce off the firmware bounds check,
        // but 21/22 exist with different semantics).
        if (currentOps && currentOps.length > 0) {
            if (index >= currentOps.length) continue
            if (currentOps.length <= 23 &&
                (index === OP_PARAMETER.MD_FLASH_LED ||
                 index === OP_PARAMETER.MD_FLASH_BRIGHTNESS_PERCENT)) {
                continue
            }
            // op32 was CAM_RESOLUTION, the hi-res switch, on firmware before
            // ae_review, which is also the firmware without the flash mode
            // (op34). The LoRaWAN default there would turn hi-res on.
            if (index === OP_PARAMETER.LORAWAN_PING_MINUTES && currentOps.length <= OP_PARAMETER.FLASH_MODE) {
                continue
            }
            // op33 is the motion wake threshold only on firmware that reports
            // one: reserved before Seeed PR #276, and MD_BLOCK_NUM_MAX before
            // ae_review. Writing the default there would change nothing or
            // the wrong setting, so the reset stays what it was on that firmware.
            if (index === OP_PARAMETER.MD_BLOCK_THRESHOLD && mdBlockThresholdOf(currentOps) === null) {
                continue
            }
        }

        // 1b) Preserve the model binding when the caller owns model state
        if (options?.preserveModel &&
            (index === OP_PARAMETER.MODEL_PROJECT || index === OP_PARAMETER.MODEL_VERSION)) {
            continue
        }

        // 2) Do not reset tracking parameters and counters
        if (RESET_PRESERVED_OPS.has(index)) {
            continue
        }

        // 3) Nor an op the caller is about to write anyway
        if (options?.leaveToCaller?.has(index)) continue

        if (currentOps && currentOps.length > index && currentOps[index] === defaultValue.toString()) continue
        opsToWrite.push({ index, value: defaultValue })
    }

    // Check if model needs erasing.
    //
    // A failed read is NOT taken as "a model is loaded". This used to read
    // `!currentOps || ...`, so a flaky getops erased the on-device neural
    // network: the most destructive thing this workflow does, triggered by the
    // least reliable input to it. Everything else here degrades safely when the
    // read fails (it writes all defaults, which is recoverable), and erasing a
    // model is not, since getting it back is a slow BLE transfer.
    //
    // The cost of the safer default is a stale model surviving a reset when the
    // read failed. That is visible in the op table afterwards and the operator
    // can run it again; an erase cannot be undone from this screen.
    const hasModel = !!currentOps &&
        ((currentOps.length > OP_PARAMETER.MODEL_PROJECT && currentOps[OP_PARAMETER.MODEL_PROJECT] !== '0') ||
         (currentOps.length > OP_PARAMETER.MODEL_VERSION && currentOps[OP_PARAMETER.MODEL_VERSION] !== '0'))

    if (!currentOps) {
        logWarn('[ResetDefaults] Parameters unreadable, so the AI model is left alone. Re-run once the device responds if it needs erasing.')
    }

    log(`[ResetDefaults] ${opsToWrite.length} OPs need writing, model loaded: ${hasModel}`)

    // Step 3: Erase AI model if one is loaded (never in deployment flows -
    // erasing here destroyed the flash cache the sync step had just ensured)
    if (hasModel && !options?.preserveModel) {
        onProgress?.('Erasing AI model...', 0.2)
        log('[ResetDefaults] Erasing AI model...')
        try {
            await session.execute(() => commandRegistry.erasemodel())
            log('[ResetDefaults] AI model erased')
        } catch (err) {
            logWarn('[ResetDefaults] erasemodel failed (may not have a model loaded):', err)
        }
    }

    if (isCancelled && isCancelled()) throw new Error('Reset cancelled')

    // Step 4: Write OPs that differ from defaults
    let opsWritten = 0
    for (const { index, value } of opsToWrite) {
        if (isCancelled && isCancelled()) {
            throw new Error('Reset cancelled')
        }

        log(`[ResetDefaults] Setting OP ${index} = ${value}`)
        await session.execute(() => commandRegistry.setop({ index, value }))
        opsWritten++

        // Progress: 0.3 to 0.7 across all OP writes
        const progress = opsToWrite.length > 0
            ? 0.3 + (opsWritten / opsToWrite.length) * 0.4
            : 0.7
        onProgress?.(`Resetting parameter ${index}...`, progress)
    }

    // Step 5: Clear deployment ID
    if (!options?.skipIdentityReset) {
        onProgress?.('Clearing deployment ID...', 0.8)
        log('[ResetDefaults] Clearing deployment ID...')
        await session.execute(() => commandRegistry.setdid(null))
    } else {
        log('[ResetDefaults] Skipping clearing deployment ID (skipIdentityReset = true)')
    }

    if (isCancelled && isCancelled()) throw new Error('Reset cancelled')

    // Step 6: Zero GPS
    if (!options?.skipIdentityReset) {
        onProgress?.('Zeroing GPS...', 0.9)
        log('[ResetDefaults] Zeroing GPS...')
        // In the firmware's own format: a bare '0,0,0' is one token its parser
        // discards, so the reset used to leave the last real position in EXIF (#315)
        await session.execute(() => commandRegistry.setgps(formatGPSString(0, 0, 0)))
    } else {
        log('[ResetDefaults] Skipping zeroing GPS (skipIdentityReset = true)')
    }

    onProgress?.('Reset complete', 1.0)
    log(`[ResetDefaults] Factory reset complete. ${opsWritten} OPs written.`)

    if (!currentOps) return null

    // The op table as the device now holds it: the snapshot plus what was
    // written. Nothing here re-reads the device - every setop above was
    // confirmed by the firmware, and a getops costs a full BLE round trip.
    const resultingOps = [...currentOps]
    for (const { index, value } of opsToWrite) {
        if (index < resultingOps.length) resultingOps[index] = value.toString()
    }
    return resultingOps
}
