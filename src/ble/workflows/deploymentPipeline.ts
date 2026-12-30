/**
 * deploymentPipeline: pure async functions for shared BLE deployment steps.
 *
 * These are NOT hooks. They are stateless pipeline stages used by both
 * useStartDeployment and useDevDeployment during their start-deployment flows.
 */

import { BleSession } from '../session/createBleSession'
import { AI_NOT_ANSWERING_MSG, commandRegistry, isAiNotResponding } from '../protocol/commandRegistry'
import { awaitAeRegisters } from '../protocol/awaitAeRegisters'
import { bleEventBus, BleEvent } from '../protocol/eventBus'
import { parseLightCheck } from '../protocol/lightCheck'
import { runFileTransferPipeline } from '../protocol/fileTransfer'
import { crc16ccitt } from '../protocol/fileTransfer/crc16ccitt'
import { FileTransferError } from '../protocol/fileTransfer/fileTransferTypes'
import ReferenceDataService from '../../services/ReferenceDataService'
import FirmwareService from '../../services/FirmwareService'
import { himaxVersionOf } from '../../services/himaxStatus'
import { convertBleToSemanticVersion } from '../../utils/versionUtils'
import AiModelService from '../../services/AiModelService'
import AiModel from '../../database/models/AiModel'
import { ExtendedPeripheral } from '../../redux/slices/devicesSlice'

import { executeResetToDefaults } from './resetToDefaults'
import { log, logWarn } from '../../utils/logger'
import { describeProjectFlash, ProjectFlashColumns, resolveProjectFlash } from '../../utils/projectFlash'
import { describeProjectBurst, ProjectBurstColumns } from '../../utils/projectBurst'
import { describeDetectionThreshold, ProjectDetectionThresholdColumns } from '../../utils/projectDetectionThreshold'
import { describeModelFile, isTfliteModel } from '../../utils/tfliteModel'
import { captureMethodOf } from '../../utils/projectCaptureMethod'
import { configuredOps, DeploymentConfig } from '../../hooks/useDeploymentConfiguration'

interface ProgressCallbacks {
    addLog: (msg: string) => void
    setStep: (step: string) => void
    setProgress: (progress: number) => void
}

/**
 * Step 1: Sync device UTC clock to phone time.
 */
export async function syncTime(
    session: BleSession,
    { addLog, setStep, setProgress }: ProgressCallbacks
): Promise<void> {
    addLog('Performing final time check...')
    setStep('Checking time...')
    setProgress(0.05)
    await session.execute(commandRegistry.setutc)
    addLog('Time check complete')
}

/**
 * Reset all operational parameters to factory defaults (step 5 of the Start
 * Monitoring pipeline in 05-DEVICE-FLOWS.md, step 4b of the dev deployment).
 *
 * Ensures the device has a clean slate before deployment. Prevents leftover
 * state from MD tests (TEST_MODE_BITS=8), Engineer Console sessions or
 * previous deployments from contaminating the new deployment.
 *
 * Uses diff-based logic: reads current OPs via getop -1, only writes
 * values that differ from FACTORY_DEFAULTS. Each setop receives a
 * confirmation response, so no verification pass is needed.
 *
 * This is the only reset a deployment gets: connecting no longer runs one
 * (#268), so a refused write here is a failed deployment, not a warning.
 * The error propagates; the caller aborts.
 *
 * Returns the op table as it stands after the reset (null if the ops were
 * unreadable). Pass it to `configureDevice` instead of the pre-reset snapshot,
 * or the diff-write there skips the parameters the reset has just changed.
 */


export async function resetOps(
    session: BleSession,
    { addLog, setStep, setProgress }: ProgressCallbacks,
    currentOps?: string[],
    /** Ops `configureDevice` writes next: see `deploymentConfiguredOps` */
    leaveToCaller?: ReadonlySet<number>
): Promise<string[] | null> {
    addLog('Resetting operational parameters...')
    setStep('Resetting device...')
    setProgress(0.06)

    try {
        const opsAfterReset = await executeResetToDefaults(session, {
            currentOps,
            skipIdentityReset: true,
            // syncAiModel owns model state in the deployment pipeline - the
            // reset must not erase the model it just loaded (op14/15 + flash)
            preserveModel: true,
            leaveToCaller,
            onProgress: (step) => {
                log(`[ResetOps] ${step}`)
            }
        })
        addLog('Device parameters reset successfully')
        setProgress(0.09)
        return opsAfterReset
    } catch (e) {
        logWarn('[ResetOps] Reset failed:', e)
        addLog('Parameter reset failed, the device may still carry settings from a previous session')
        throw e
    }
}


/**
 * How long the light check waits for the `Sleep` after `AI dpd`. A backstop,
 * not the trigger: the Sleep is. Above the longest op8 a deployment writes
 * (3 s, a burst at the 2 s maximum interval), so firmware without `AI dpd`
 * still sleeps inside it.
 */
const MODEL_CHANGE_SLEEP_WAIT_MS = 5000

/**
 * Run one light check on the device, without taking a photo.
 *
 * `AI light` is a throwaway single-frame AE check: no image file, no flash, no
 * file transfer, about a second, against 13 to 50 seconds for a capture. The
 * deployment used to take a capture here purely to refresh op25, which cost 21 s
 * on the bench on 20 September 2026 when the IMX708 failed to power on and the
 * firmware swallowed the error (#269, #304).
 *
 * Two-phase, so the command is watched only for failure and the reading is
 * awaited from the telemetry that follows. See `awaitAeRegisters`.
 *
 * Returns `unsupported` for firmware built without the command, which answers
 * `Unrecognised`. Callers that need op25 refreshed on such a device must fall
 * back to a capture; on that firmware every capture runs the check anyway.
 *
 * `afterModelChange`: `syncAiModel` sent `AI loadmodel` or `AI erasemodel` in
 * this connection. Both switch the RP3 off until the AI processor next sleeps
 * (Seeed issue 231), and Start Monitoring keeps it awake from the load to here,
 * so the check failed with `No frame` 7 s later on every RP3 camera whose model
 * was updated (WILD-SIFK, WILD-CAAE, WILD-C2LD, 7 December 2026, #686). The
 * check then sends `AI dpd` first and waits for the `Sleep`, and `AI light`
 * wakes the processor with the camera on, as Device Check does before its first
 * photo (#653).
 */
export async function measureLight(
    session: BleSession,
    deviceId: string,
    { afterModelChange = false }: { afterModelChange?: boolean } = {}
): Promise<'ok' | 'timeout' | 'unsupported' | 'failed'> {
    if (afterModelChange) {
        try {
            await session.execute(() => commandRegistry.aidpd())
        } catch (e) {
            // A failure here leaves the light check to say so, and firmware
            // without `AI dpd` still sleeps once its op8 inactivity period runs out
            logWarn('[Deployment] AI dpd before the light check failed, waiting for the sleep timer:', e)
        }
        if (!(await session.waitForSleep(MODEL_CHANGE_SLEEP_WAIT_MS))) {
            logWarn('[Deployment] no Sleep after the model change, the light check may fail with No frame')
        }
    }

    const pending = awaitAeRegisters(deviceId)

    // The registers are awaited directly; the command's own promise resolves on
    // the acknowledgement line and reaches callers late, by up to 1.3 s on a
    // busy session, with the block already in hand. Watching it for failure
    // still makes firmware without `AI light` fail fast rather than sitting out
    // the timeout.
    const commandFailure: Promise<Error | null> = session.execute(() => commandRegistry.light())
        .then(() => { log('[Deployment] light acked'); return null })
        .catch((e: any) => (e instanceof Error ? e : new Error(String(e?.message ?? e))))

    try {
        const registers = await Promise.race([
            pending.promise,
            commandFailure.then(err => {
                if (!err) return pending.promise
                throw err
            }),
        ])
        if (!registers) {
            logWarn('[Deployment] no AE register block within the light timeout')
            return 'timeout'
        }
        log(`[Deployment] light: AE mean ${registers.aeMean}, gain ${registers.analogGain}, converged ${registers.aeConverged}`)
        return 'ok'
    } catch (e: any) {
        const message = e instanceof Error ? e.message : String(e?.message ?? e)
        if (/unrecognised/i.test(message)) {
            log('[Deployment] device has no `AI light`; falling back to a capture')
            return 'unsupported'
        }
        logWarn('[Deployment] light check failed:', e)
        return 'failed'
    } finally {
        // Torn down once the race has settled, never inside the losing branch.
        pending.cancel()
    }
}

/**
 * Does this camera's light check report a light level? Runs one and reads the
 * `AE light check` line, which arrives before the register block `measureLight`
 * waits for. A level means the firmware has the switching guards
 * (`utils/dayNightSwitch.ts`). False when no check could be read.
 */
export async function reportsLightLevel(
    session: BleSession,
    deviceId: string,
    options: { afterModelChange?: boolean } = {}
): Promise<boolean> {
    let found = false
    const listener = (event: BleEvent & { type: 'TEXT_LINE' }) => {
        if (event.deviceId !== deviceId) return
        const check = parseLightCheck(event.line)
        if (check && check.level !== null) found = true
    }
    bleEventBus.on('textLine', listener)
    try {
        await measureLight(session, deviceId, options)
    } finally {
        bleEventBus.removeListener('textLine', listener)
    }
    log(`[Deployment] light check reports a level: ${found}`)
    return found
}

/**
 * A model failure that stops the deployment rather than warning. Each is
 * thrown where `syncAiModel` decides to stop, and passed through the catch at
 * its end that turns any other model failure into a warning: files the phone
 * cannot get (#333), a file that is not a TFLite model, and a `loadmodel` the
 * camera never answers (#428).
 */
class ModelStopError extends Error {}

/**
 * Stops the deployment when the phone's copy of the model is not a TFLite
 * model, before any of it reaches the camera. The Himax copies the file to
 * flash before it looks inside, and one it cannot parse halts it (Seeed #241).
 * A new download cannot help: the file in storage is the one that is wrong.
 */
function refuseUnlessTflite(model: AiModel, bytes: Uint8Array, addLog: (msg: string) => void): void {
    if (isTfliteModel(bytes)) return
    const what = describeModelFile(bytes)
    addLog(`AI model "${model.name}" is not a TFLite model (the file ${what}), stopping`)
    throw new ModelStopError(
        `This project's AI model "${model.name}" is not a TFLite model (the file ${what}), so the camera cannot load it. ` +
        'Nothing was written to the camera. The model\'s file needs replacing before this project can be deployed.'
    )
}

/**
 * Finds the project's model on the phone, with the firmware IDs it loads
 * under, or throws a message that names what is missing. Reference data may
 * not have synced yet, so a model not found locally gets one sync and a
 * second look.
 */
async function resolveTargetModel(
    modelId: string,
    addLog: (msg: string) => void
): Promise<{ model: AiModel; firmwareIds: { firmwareModelId: number; versionNumber: number } }> {
    let model = await AiModelService.getModelById(modelId)

    if (!model) {
        addLog('Model not found locally, syncing reference data...')
        try {
            await ReferenceDataService.syncReferenceData()
        } catch (e) {
            logWarn('[Deployment] Reference sync before the model lookup failed:', e)
        }
        model = await AiModelService.getModelById(modelId)
    }

    if (!model) {
        addLog(`AI model ${modelId.substring(0, 8)} not found after sync, stopping`)
        throw new Error(
            `This project's AI model (${modelId.substring(0, 8)}) is not on this phone, even after a sync. ` +
            'Check the phone is online and the model is validated or deployed, then try again.'
        )
    }

    try {
        const firmwareIds = await ReferenceDataService.getFirmwareIds(model)
        return { model, firmwareIds }
    } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        addLog(`AI model "${model.name}" cannot be loaded: ${reason}`)
        throw new Error(`This project's AI model "${model.name}" cannot be loaded on the camera. ${reason}`)
    }
}

/**
 * Step 3: Ensure the correct AI model is loaded on the device.
 *
 * Compares the device's currently loaded model (from ops[14]/ops[15]) against
 * the project's target model. Transfers + loads if mismatched.
 *
 * @param eraseStaleModels  If true and no model is assigned, erase any model
 *                          currently on the device. Used by production deployments
 *                          but not dev deployments.
 * @param bleFirmwareVersion  The `ver` reading the caller already holds, such
 *                          as the pre-deployment checks'. Passed to each
 *                          transfer so a camera that clears the BLE firmware
 *                          floor costs no extra command (#289).
 *
 * Holds the phone's model cache while it runs, so the offline pre-download
 * removes no model file this step may read, whatever Settings, Offline says
 * (#345).
 *
 * Resolves true when it sent `AI loadmodel` or `AI erasemodel`. Both switch the
 * RP3 off until the AI processor next sleeps, so a light check or a capture in
 * the same wake fails with `No frame` (Seeed issue 231, #686). Pass it to
 * `measureLight` as `afterModelChange`.
 */
export async function syncAiModel(...args: Parameters<typeof syncAiModelHeld>): Promise<boolean> {
    const releaseModels = AiModelService.holdCache()
    try {
        return await syncAiModelHeld(...args)
    } finally {
        releaseModels()
    }
}

async function syncAiModelHeld(
    device: ExtendedPeripheral,
    session: BleSession,
    modelId: string | null | undefined,
    { addLog, setStep, setProgress }: ProgressCallbacks,
    eraseStaleModels: boolean = false,
    currentOps?: string[],
    bleFirmwareVersion?: string | null
): Promise<boolean> {
    addLog('Checking AI model...')
    setStep('AI Model...')
    setProgress(0.10)

    // Set as `AI loadmodel` or `AI erasemodel` goes out, whatever comes back:
    // the firmware switches the camera off before it acts on either
    let cameraStopped = false

    if (modelId) {
        // 1. Resolve the target model and its firmware IDs. A project that
        // names a model must not deploy without it: this runs before the
        // deployment is created and before anything is written to the device,
        // so refusing here leaves both untouched (#290).
        const target = await resolveTargetModel(modelId, addLog)
        try {
            const { model: targetModel, firmwareIds } = target
            const { firmwareModelId: numericId, versionNumber: numericVer } = firmwareIds
            const { modelExt: tflExt, labelsExt } = AiModelService.getModelFileExtensions(targetModel)
            // Uppercase: both the app's transfer validator and the firmware's
            // fileRx require uppercase 8.3 names - a lowercase extension
            // ('1V1.tfl') failed validation BEFORE any transfer, so the model
            // never reached the SD card (bench 21 Jul). FAT is case-insensitive,
            // so loadmodel finds the file either way.
            const tflFilename = `${numericId}V${numericVer}.${tflExt}`.toUpperCase()
            const labelsFilename = `${numericId}V${numericVer}.${labelsExt}`.toUpperCase()

            // 3. Check current OPs to see if model is already loaded
            const ops = currentOps || await session.execute(() => commandRegistry.getops())
            if (!ops || ops.length < 16) throw new Error('Insufficient operational parameters from device.')
            const currentId = parseInt(ops[14] ?? '0', 10) || 0
            const currentVer = parseInt(ops[15] ?? '0', 10) || 0

            if (currentId === numericId && currentVer === numericVer) {
                addLog('AI model up to date')
                return false
            }

            addLog(`Model mismatch (Device: ${currentId}v${currentVer}, Target: ${numericId}v${numericVer})`)

            // 4. Check SD card for existing files (same pattern as ModelValidationTestScreen)
            addLog('Checking SD card for existing model files...')
            setStep('Checking SD card...')
            setProgress(0.12)

            let hasTfl = false
            let hasLabels = false
            try {
                const files = await session.execute(commandRegistry.dir) as string[]
                hasTfl = files.some(f => f.toUpperCase().includes(tflFilename.toUpperCase()))
                hasLabels = files.some(f => f.toUpperCase().includes(labelsFilename.toUpperCase()))

                if (hasTfl) addLog(`✅ ${tflFilename} found on SD card`)
                else addLog(`📥 ${tflFilename} not on SD card`)
                if (hasLabels) addLog(`✅ ${labelsFilename} found on SD card`)
                else if (targetModel.labelsPath) addLog(`📥 ${labelsFilename} not on SD card`)
            } catch (dirError) {
                logWarn('SD card dir check failed, assuming files missing:', dirError)
                addLog('Could not list SD card, will attempt transfer')
            }

            // 4a. A matching name is not a matching file. Check the contents.
            //
            // Until this existed, a file whose name matched was assumed correct
            // and skipped, and `dir` matching is a substring test at that. The
            // failure is not hypothetical: a card still holding the one-line
            // `unknown` labels file from before ww-website#139 kept those labels
            // through every later deployment, and the documented workaround was
            // to delete the file or reformat the card by hand. The device named
            // both classes wrongly for as long as that file survived.
            //
            // The device computes CRC16-CCITT over a file with `crc`, and the
            // app computes the same over the bytes it would have sent, so the
            // two are directly comparable. A file that differs is treated as
            // missing and retransferred below.
            //
            // Deliberately non-fatal in both directions. Verifying needs the
            // real bytes, so it downloads them, and a phone in the field may
            // have no connectivity: if the download or the `crc` command fails
            // we keep the old name-only behaviour rather than blocking a
            // deployment over a check we could not run. The one exception is
            // a phone copy that is not a model: the card's file either matches
            // it or would be replaced by it, and loading either halts the
            // camera (#428).
            if (hasTfl || hasLabels) {
                try {
                    const localFiles = await AiModelService.ensureFilesDownloaded(targetModel)
                    const expected: Array<{ filename: string, uri: string | null, present: boolean, clear: () => void }> = [
                        { filename: tflFilename, uri: localFiles.modelUri, present: hasTfl, clear: () => { hasTfl = false } },
                        { filename: labelsFilename, uri: localFiles.labelsUri, present: hasLabels, clear: () => { hasLabels = false } },
                    ]

                    for (const file of expected) {
                        if (!file.present || !file.uri) continue
                        const bytes = await AiModelService.readModelAsBytes(file.uri)
                        if (!bytes) continue
                        if (file.filename === tflFilename) refuseUnlessTflite(targetModel, bytes, addLog)
                        const want = crc16ccitt(bytes)
                        const onCard = await session.execute(() => commandRegistry.crc(file.filename))
                        const wantHex = `0x${want.toString(16).toUpperCase().padStart(4, '0')}`

                        // Compared as numbers: upper-casing the reply turned its
                        // `0x` into `0X`, so every file read as different and
                        // was sent again on every deployment (bench, 29 Sep 2026)
                        if (parseInt(onCard.crc, 16) !== want || onCard.sizeBytes !== bytes.length) {
                            addLog(`♻️ ${file.filename} on the card does not match the model (card ${onCard.crc}, ${onCard.sizeBytes} bytes; expected ${wantHex}, ${bytes.length} bytes). Replacing it`)
                            file.clear()
                        } else {
                            addLog(`✅ ${file.filename} on the card matches (${wantHex})`)
                        }
                    }
                } catch (verifyError) {
                    if (verifyError instanceof ModelStopError) throw verifyError
                    logWarn('Could not verify the model files already on the card:', verifyError)
                    addLog('Could not check the files on the card; using the ones that are there')
                }
            }

            // 5. Only download and transfer files that are missing
            if (!hasTfl || (!hasLabels && targetModel.labelsPath)) {
                const onPhone = await AiModelService.isDownloaded(targetModel)
                addLog(onPhone ? 'Model files are on this phone' : 'Downloading missing model files...')
                setStep(onPhone ? 'Reading model...' : 'Downloading model...')
                setProgress(0.14)

                // The files have to come from somewhere, and offline the phone's
                // cache is the only place. Until #333 a failed download was the
                // warning below and the deployment went out without its model;
                // the first deployment of a model somewhere without signal always
                // did. Nothing has been written to the camera yet (every step so
                // far is a read), and the deployment is created after this, so
                // stopping here leaves both untouched. The offline pre-download
                // (OfflinePrefetchService) fills this cache after each sync.
                let localFiles: { modelUri: string, labelsUri: string | null }
                try {
                    localFiles = await AiModelService.ensureFilesDownloaded(targetModel)
                } catch (downloadError) {
                    const reason = downloadError instanceof Error ? downloadError.message : String(downloadError)
                    logWarn('[Deployment] Model files could not be obtained:', downloadError)
                    addLog(`AI model "${targetModel.name}" is not on the camera or this phone, and could not be downloaded (${reason}), stopping`)
                    throw new ModelStopError(
                        `This project's AI model "${targetModel.name}" could not be downloaded, ` +
                        'and it is not on the camera or this phone. Check the phone\'s connection and start again.'
                    )
                }

                // Transfer TFL if missing
                if (!hasTfl) {
                    const modelBytes = await AiModelService.readModelAsBytes(localFiles.modelUri)
                    if (!modelBytes) {
                        throw new Error(`Failed to read model bytes from ${localFiles.modelUri}`)
                    }
                    refuseUnlessTflite(targetModel, modelBytes, addLog)
                    addLog(`Transferring ${tflFilename}...`)
                    setStep('Transferring model...')
                    // Live feedback: a model is minutes of BLE transfer, and the
                    // old mapping moved the overall bar 4% total - invisible.
                    // The step line carries percentage + KB (throttled to whole
                    // percents; onProgress fires per packet).
                    let lastPct = -1
                    await runFileTransferPipeline(device, {
                        filename: tflFilename,
                        data: modelBytes,
                        bleFirmwareVersion,
                        onProgress: (p) => {
                            setProgress(0.14 + (p.percentage / 100) * 0.04)
                            if (p.percentage !== lastPct) {
                                lastPct = p.percentage
                                setStep(`Transferring model… ${p.percentage}% (${Math.round(p.bytesSent / 1024)}/${Math.round(p.totalBytes / 1024)} KB)`)
                            }
                        }
                    })
                    addLog(`✅ ${tflFilename} transferred`)
                }

                // Transfer labels if missing
                if (!hasLabels && localFiles.labelsUri) {
                    addLog(`Transferring ${labelsFilename}...`)
                    const labelsBytes = await AiModelService.readModelAsBytes(localFiles.labelsUri)
                    if (!labelsBytes) {
                        throw new Error(`Failed to read label bytes from ${localFiles.labelsUri}`)
                    }
                    await runFileTransferPipeline(device, {
                        filename: labelsFilename,
                        data: labelsBytes,
                        bleFirmwareVersion,
                        onProgress: (p) => setStep(`Transferring labels… ${p.percentage}%`)
                    })
                    addLog(`✅ ${labelsFilename} transferred`)
                }
            } else {
                addLog('All model files present on SD card, skipping transfer')
            }

            // 6. Load the target model
            // NOTE: Do NOT call erasemodel before loadmodel: it destroys the
            // flash-cached copy, forcing a slow SD→flash re-copy (~62 × 4KB writes).
            // The firmware's loadmodel command handles replacement on its own.
            // If the model is already in flash, it loads instantly (~23ms).
            addLog('Loading model...')
            setStep('Loading model...')
            setProgress(0.19)
            try {
                cameraStopped = true
                await session.execute(() => commandRegistry.loadmodel(numericId, numericVer))
            } catch (loadError) {
                // A refusal is a reply from a camera that is still running, and
                // stays the warning below. Silence is not: a file the Himax
                // cannot parse halts it (Seeed #241), and from then on it
                // answers commands but never captures or sleeps until it is
                // restarted. Starting the deployment anyway left a camera that
                // recorded nothing while the app said it was (#428).
                // The BLE processor saying the AI processor is not answering
                // is silence too, said sooner (#615).
                const silent = loadError instanceof Error && loadError.message === 'TIMEOUT'
                if (silent || isAiNotResponding(loadError)) {
                    addLog(`The camera did not answer loadmodel for "${targetModel.name}", stopping`)
                    throw new ModelStopError(silent
                        ? `The camera did not confirm it loaded this project's AI model "${targetModel.name}", and may have stopped working. ` +
                          'Power cycle the camera (unplug it or remove the battery), reconnect and start again.'
                        : AI_NOT_ANSWERING_MSG
                    )
                }
                throw loadError
            }
            addLog('AI model loaded successfully')

        } catch (e) {
            // Files the phone cannot get, a file that is not a model and a
            // `loadmodel` the camera never answers stop the deployment. A
            // transfer that fails, or a `loadmodel` the camera refuses, stays a
            // warning: the camera still records.
            if (e instanceof ModelStopError) throw e
            // A transfer refused over the BLE firmware stops it too, for the
            // same reasons as the files: the refusal comes before anything is
            // written to the camera or the deployment is created, a second
            // attempt meets the same firmware, and the operator can fix it by
            // updating the BLE firmware. As a warning, every deployment of that
            // camera would go out without its model (#289).
            if (e instanceof FileTransferError && e.reason === 'BLE_FIRMWARE_TOO_OLD') {
                addLog('The camera\'s BLE firmware is too old to receive the model, stopping')
                throw e
            }
            logWarn('Failed to update AI model:', e)
            addLog('⚠️ AI model update FAILED. The deployment will record but not classify. See device log.')
        }
    } else if (eraseStaleModels) {
        // No AI model assigned, check if device has a stale model loaded
        try {
            const ops = currentOps || await session.execute(() => commandRegistry.getops())
            const currentId = ops && ops.length > 14 ? parseInt(ops[14] ?? '0', 10) || 0 : 0

            if (currentId !== 0) {
                addLog(`Device has stale model (ID: ${currentId}), erasing...`)
                cameraStopped = true
                await session.execute(() => commandRegistry.erasemodel())
                addLog('Stale AI model erased')
            } else {
                addLog('No AI model required, device clear')
            }
        } catch (e) {
            logWarn('Failed to check/erase device model:', e)
            addLog('Could not verify device model state, continuing...')
        }
    } else {
        addLog('No AI model required')
    }
    return cameraStopped
}

/**
 * The catalogue rows of the builds the camera runs, for the deployment record.
 * The LoRaWAN message carries no firmware version since ww-hardware PR #81, so
 * the deployment is the only record of it, and the website's Realtime page
 * reads it there (#534). `ver` answers padded ("00.30.61") where the catalogue
 * writes "0.30.61"; `AI ver` answers the build stamp the catalogue holds. A
 * reply the caller already has is used, else the camera is asked. Either id is
 * left out when its build is not in the phone's catalogue.
 */
export async function resolveFirmwareIds(
    session: Pick<BleSession, 'execute'>,
    known: { bleVersion?: string | null; aiVersion?: string | null } = {},
): Promise<{ bleFirmwareId?: string; himaxFirmwareId?: string }> {
    const ids: { bleFirmwareId?: string; himaxFirmwareId?: string } = {}
    try {
        const ver = known.bleVersion || await session.execute(() => commandRegistry.version())
        const id = ver ? await FirmwareService.getFirmwareIdByVersion('ble', convertBleToSemanticVersion(ver)) : null
        if (id) ids.bleFirmwareId = id
        else logWarn(`[Deployment] No catalogue row for BLE firmware ${ver ?? '(no reply)'}`)
    } catch (e) {
        logWarn('[Deployment] Could not read the BLE firmware version:', e)
    }
    try {
        const aiVer = known.aiVersion || await session.execute(() => commandRegistry.aiver()) as string
        const id = aiVer ? await FirmwareService.getFirmwareIdByVersion('himax', himaxVersionOf(aiVer).trim()) : null
        if (id) ids.himaxFirmwareId = id
        else logWarn(`[Deployment] No catalogue row for AI firmware ${aiVer ?? '(no reply)'}`)
    } catch (e) {
        logWarn('[Deployment] Could not read the AI firmware version:', e)
    }
    return ids
}

/** What the deployment asks of the camera, in the project's terms */
export interface PipelineDeviceConfig {
    deploymentId: string
    captureMethodId: number
    timelapseInterval: number
    recordGpsInImages: boolean
    gpsLocation?: { latitude: number; longitude: number; altitude?: number | null } | null
    flash?: ProjectFlashColumns | null
    /** op9 and op22 in percent, from Start Monitoring. Omitted leaves the reset's 50 in both. */
    flashBrightness?: number
    /** op17 from the project's sensitivity, see `mdSensitivityLevel`. */
    mdSensitivity?: 1 | 2 | 3
    /** op5, op6 and the op8 that outlasts op6, from the project (#317). Omitted leaves op5 and op6 alone. */
    burst?: ProjectBurstColumns | null
    /** Doubles op5 so each JPEG keeps its raw BMP. */
    recordRawBmp?: boolean
    /** op16 from the project's detection threshold (#342). Omitted leaves the reset's 60. */
    detectionThreshold?: ProjectDetectionThresholdColumns | null
    /** op32 from the project's LoRaWAN setting. Omitted leaves the reset's default, on. */
    lorawanRequired?: boolean
    /** The project's check-in period for op32 (#551) */
    lorawanPingMinutes?: number
    /** op26 = 1 and op24, when `planDayNight` turned day/night switching on. Omitted leaves the reset's 0. */
    dayNightSwitching?: boolean
}

/** The same config in the terms `useDeploymentConfiguration` writes from */
function toDeploymentConfig(config: PipelineDeviceConfig): DeploymentConfig {
    return {
        deploymentId: config.deploymentId,
        captureMethod: captureMethodOf(config.captureMethodId),
        motionInterval: 1000,
        timelapseInterval: config.timelapseInterval || 300,
        recordGpsInImages: config.recordGpsInImages || false,
        location: config.gpsLocation && config.gpsLocation.latitude !== undefined && config.gpsLocation.longitude !== undefined ? {
            latitude: config.gpsLocation.latitude,
            longitude: config.gpsLocation.longitude,
            altitude: config.gpsLocation.altitude || 0
        } : undefined,
        flash: config.flash ?? undefined,
        flashBrightness: config.flashBrightness,
        mdSensitivity: config.mdSensitivity,
        burst: config.burst ?? undefined,
        recordRawBmp: config.recordRawBmp,
        detectionThreshold: config.detectionThreshold ?? undefined,
        lorawanRequired: config.lorawanRequired,
        lorawanPingMinutes: config.lorawanPingMinutes,
        dayNightSwitching: config.dayNightSwitching,
    }
}

/**
 * The ops `configureDevice` will write for this config, for `resetOps` to
 * leave alone. `currentOps` is the table before the reset: only its length is
 * read, which decides the flash mode and op32, and a reset does not change it.
 */
export function deploymentConfiguredOps(config: PipelineDeviceConfig, currentOps: string[]): Set<number> {
    return configuredOps(toDeploymentConfig(config), currentOps)
}

/**
 * Step 4: Configure device operational parameters via the deployment configuration hook.
 *
 * `currentOps` must be the op table as it stands now, which after step 5's
 * reset means `resetOps`' return value, not the snapshot taken before it.
 */
export async function configureDevice(
    device: ExtendedPeripheral,
    startConfigure: (device: ExtendedPeripheral, config: DeploymentConfig, providedOps?: string[]) => Promise<void>,
    config: PipelineDeviceConfig,
    { addLog, setStep, setProgress }: ProgressCallbacks,
    currentOps?: string[]
): Promise<void> {
    addLog('Configuring device settings...')
    setStep('Configuring device...')
    setProgress(0.5)

    log('[Deployment] Configuring device via standardized hook...')

    await startConfigure(device, toDeploymentConfig(config), currentOps)

    if (config.flash !== undefined) {
        const brightness = config.flashBrightness !== undefined && resolveProjectFlash(config.flash).mode !== 'off'
            ? `, brightness ${config.flashBrightness}%`
            : ''
        addLog(`Capture flash: ${describeProjectFlash(config.flash)}${brightness}`)
    }
    // The awake figure is the op8 written: a burst keeps the camera up past
    // its interval, a single picture keeps the usual 1000 ms (#317)
    if (config.burst !== undefined) addLog(describeProjectBurst(config.burst, config.recordRawBmp))
    if (config.detectionThreshold !== undefined) addLog(describeDetectionThreshold(config.detectionThreshold))
    if (config.dayNightSwitching) addLog('Day/night switching: on. Black & white with IR flash at night, colour by day.')
    addLog('Device configuration successful')
    log('[Deployment] Device configuration successful')
}
