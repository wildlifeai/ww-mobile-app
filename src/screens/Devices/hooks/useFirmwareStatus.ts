import { useState, useCallback, useEffect, useRef } from 'react'

import { createBleSession } from '../../../ble/session/createBleSession'
import { commandRegistry, endOnAiNotResponding, isAiNotResponding } from '../../../ble/protocol/commandRegistry'
import ReferenceDataService from '../../../services/ReferenceDataService'
import Firmware from '../../../database/models/Firmware'
import { ExtendedPeripheral } from '../../../redux/slices/devicesSlice'
import { himaxStatus, himaxVersionOf, LatestHimaxBuilds } from '../../../services/himaxStatus'
import { HimaxVariant, SlotsReply } from '../../../utils/himaxFirmwareState'
import { logError, logWarn } from '../../../utils/logger'
import { convertBleToSemanticVersion } from '../../../utils/versionUtils'

// ────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────

export interface FirmwareComponentStatus {
    type: 'ble' | 'himax'
    currentVersion: string | null
    latestVersion: string | null
    latestFirmware: Firmware | null
    isOutdated: boolean
    /** Himax only: latest active firmware per camera variant (dual-image devices) */
    variants?: { RP3: Firmware | null; HM0360: Firmware | null }
    /**
     * Himax only: the camera whose build the catalogue lacks, set when the
     * device is behind the one build there is. Neither outdated nor up to
     * date: the update installs both images, so it waits for this one (#437)
     */
    missingVariant?: 'RP3' | 'HM0360' | null
    /**
     * Himax only: an update this phone ran stopped part way, so the camera may
     * be on the other camera's image (#374). Counts as outdated.
     */
    unfinished?: { endVariant: HimaxVariant; done: number; total: number } | null
}

interface UseFirmwareStatusOptions {
    device: ExtendedPeripheral | undefined
    initialBleVersion?: string | null
    initialHimaxVersion?: string | null
}

export interface UseFirmwareStatusReturn {
    isChecking: boolean
    lastChecked: Date | null
    statuses: Record<'ble' | 'himax', FirmwareComponentStatus>
    /** Runs the check, or, while one runs, returns that one (#613) */
    checkStatus: () => Promise<void>
    errorMsg: string | null
}

/**
 * The check's word when the BLE processor says the AI processor is not
 * responding (#613). A hung AI processor is awake, so waking it does nothing:
 * the BLE processor's `reset` restarts the camera once the link drops, and the
 * camera then advertises again only after its middle button.
 */
export const AI_NOT_ANSWERING_MSG =
    'The AI processor is not answering. Restart the camera: send reset in the Engineer Console and disconnect, or power cycle it. Then press its middle button to reconnect.'

/** The Bluetooth row for the version `ver` gave, null when it gave none, against the catalogue's latest */
const bleRow = (currentVersion: string | null, latest: Firmware | null): FirmwareComponentStatus => ({
    type: 'ble',
    currentVersion: currentVersion || 'Unknown',
    latestVersion: latest?.version || 'Unknown',
    latestFirmware: latest,
    isOutdated: !!latest?.version && currentVersion !== latest.version,
})

/** A row the check never read says so, rather than "Checking…" once the check is over */
const readOrUnknown = (row: FirmwareComponentStatus): FirmwareComponentStatus =>
    (row.currentVersion ? row : { ...row, currentVersion: 'Unknown' })

export function useFirmwareStatus({ device, initialBleVersion, initialHimaxVersion }: UseFirmwareStatusOptions): UseFirmwareStatusReturn {
    const [isChecking, setIsChecking] = useState(false)
    const [lastChecked, setLastChecked] = useState<Date | null>(null)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)

    const [statuses, setStatuses] = useState<Record<'ble' | 'himax', FirmwareComponentStatus>>({
        ble: { type: 'ble', currentVersion: initialBleVersion || null, latestVersion: null, latestFirmware: null, isOutdated: false },
        himax: { type: 'himax', currentVersion: initialHimaxVersion || null, latestVersion: null, latestFirmware: null, isOutdated: false },
    })

    const isMounted = useRef(true)
    const hasRunActiveCheck = useRef(false)
    // The check in progress, which a second call joins
    const running = useRef<Promise<void> | null>(null)
    useEffect(() => {
        isMounted.current = true
        return () => { isMounted.current = false }
    }, [])

    const runCheck = useCallback(async () => {
        if (!device?.connected) {
            // Never a silent no-op: this left the screen on its spinner forever
            // when the device slept/disconnected before the check ran
            setErrorMsg('Device not connected - wake it, reconnect via the scanner, then pull to refresh.')
            return
        }

        setIsChecking(true)
        setErrorMsg(null)
        hasRunActiveCheck.current = true

        // Overall deadline: a hung network fetch or a BLE query whose response
        // was lost previously left the screen on a spinner indefinitely
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        let timedOut = false
        const deadline = new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(() => {
                timedOut = true
                reject(new Error(
                    'Firmware status check timed out - the device may have gone to sleep. Wake it and pull to refresh.'))
            }, 30000)
        })
        // What the check has heard before a deadline cuts it short, see the catch
        const heard: { latest?: LatestHimaxBuilds; latestBle?: Firmware | null; bleVersion?: string | null } = {}
        // The losing branch of the race keeps running: guard its state writes
        // behind timedOut (a late success must not clobber the declared error)
        // and swallow its late rejection (already reported via the race).
        const work = (async () => {
            // 1. Fetch Latest Cloud Versions
            const latestBle = await ReferenceDataService.getLatestFirmware('ble')
            const latestHimax = await ReferenceDataService.getLatestFirmware('himax')
            // Dual-image devices hold one firmware per camera variant
            const latestRp3 = await ReferenceDataService.getLatestHimaxByVariant('RP3')
            const latestHm0360 = await ReferenceDataService.getLatestHimaxByVariant('HM0360')
            heard.latest = { RP3: latestRp3, HM0360: latestHm0360, any: latestHimax }
            heard.latestBle = latestBle

            let currentBleVersion: string | null = null
            let currentHimaxVersion: string | null = null
            
            // 2. Query Device Versions via BLE
            const session = createBleSession(device)
            try {
                // Device `version` typically returns something like "V0.2.0"
                const rawBleVer = await session.execute(() => commandRegistry.version())
                currentBleVersion = convertBleToSemanticVersion(rawBleVer as string)
                heard.bleVersion = currentBleVersion
            } catch (e) {
                logWarn('[FirmwareStatus] Failed to read BLE version:', e)
            }

            // The Bluetooth row now, whatever the AI processor does next: a
            // hung one hid the version the BLE processor had given (#613)
            if (currentBleVersion && isMounted.current && !timedOut) {
                const ble = bleRow(currentBleVersion, latestBle)
                setStatuses(prev => ({ ...prev, ble }))
            }

            // Both AI queries end on the BLE processor's "AI processor not
            // responding" (#613). Without that, `AI ver` and `AI slots` each
            // waited 8 s twice on a hung AI processor, past the deadline.
            try {
                // Query Himax version. The nRF wakes the Himax for any `AI` command,
                // so no separate wake is needed; `aiver` already allows for the
                // DPD wake in its timeout.
                const rawHimaxVer = await session.execute(() => endOnAiNotResponding(commandRegistry.aiver())) as string
                currentHimaxVersion = himaxVersionOf(rawHimaxVer)
            } catch (e) {
                // Not heard, and no `AI slots` either: the catch below judges
                // the camera as it does at the deadline
                if (isAiNotResponding(e)) throw e
                logWarn('[FirmwareStatus] Failed to read Himax version:', e)
            }

            // Which camera is running, to compare with that camera's build,
            // and whether it runs from the slot that boots next (#374)
            let slots: SlotsReply | null = null
            let aiStoppedAnswering = false
            try {
                slots = await session.execute(() => endOnAiNotResponding(commandRegistry.slots()))
            } catch (e) {
                // A version heard is judged without the slots, none as above
                aiStoppedAnswering = isAiNotResponding(e)
                if (aiStoppedAnswering && !currentHimaxVersion) throw e
                logWarn('[FirmwareStatus] Failed to read the AI slots (older firmware?):', e)
            }

            if (!isMounted.current || timedOut) return

            // 3. Compute Outdated Flags (himax: per camera, and an unfinished update, see himaxStatus)
            const himaxState = await himaxStatus(device.id, currentHimaxVersion, slots,
                { RP3: latestRp3, HM0360: latestHm0360, any: latestHimax })

            if (!isMounted.current || timedOut) return

            if (aiStoppedAnswering) setErrorMsg(AI_NOT_ANSWERING_MSG)
            setStatuses({
                ble: bleRow(currentBleVersion, latestBle),
                himax: {
                    type: 'himax',
                    currentVersion: currentHimaxVersion || 'Unknown',
                    latestVersion: latestHimax?.version || 'Unknown',
                    latestFirmware: latestHimax,
                    variants: { RP3: latestRp3, HM0360: latestHm0360 },
                    ...himaxState,
                },
            })

            setLastChecked(new Date())
        })()
        work.catch(() => {})
        try {
            await Promise.race([deadline, work])

        } catch (error) {
            if (!isMounted.current) return
            // The BLE processor said the AI processor is not answering (#613):
            // the check ends there, and the way out is a restart, not a wake
            const notAnswering = isAiNotResponding(error)
            const msg = notAnswering ? AI_NOT_ANSWERING_MSG : error instanceof Error ? error.message : String(error)
            if (notAnswering) {
                logWarn('[FirmwareStatus] The AI processor is not answering:', error)
            } else {
                logError('[FirmwareStatus] Check failed:', error)
            }
            setErrorMsg(msg)
            // A camera whose AI processor is across Seeed PR 284 and whose BLE
            // processor is not NACKs every AI command, so the check runs out of
            // time (#527, bench of 21 November 2026). That is the state an AI
            // update stops in at image 2, and this phone's record of it is what
            // releases the Bluetooth update (utils/firmwareOrder.ts). So when
            // the record says an update is half done, say so, with the BLE
            // version if it was heard. Without one, keep the last verdict. An
            // AI processor that is not answering is judged the same way (#613).
            if (heard.latest) {
                const latest = heard.latest
                const himaxState = await himaxStatus(device.id, null, null, latest)
                if (isMounted.current && himaxState.unfinished) {
                    logWarn('[FirmwareStatus] AI not heard, but this phone left its update half done:', himaxState.unfinished)
                    const { latestBle, bleVersion } = heard
                    // The latest builds too: right after the app starts there is
                    // no earlier check, and without them Check Firmware reads
                    // "Not checked" (bench, 21 November 2026)
                    setStatuses(prev => ({
                        ble: bleVersion === undefined ? prev.ble : bleRow(bleVersion, latestBle ?? null),
                        himax: {
                            type: 'himax',
                            currentVersion: 'Unknown',
                            latestVersion: latest.any?.version || 'Unknown',
                            latestFirmware: latest.any,
                            variants: { RP3: latest.RP3, HM0360: latest.HM0360 },
                            ...himaxState,
                        },
                    }))
                }
            }
            // With no last verdict, a row this check did not read says so (#613)
            if (isMounted.current) {
                setStatuses(prev => ({ ble: readOrUnknown(prev.ble), himax: readOrUnknown(prev.himax) }))
            }
        } finally {
            clearTimeout(deadlineTimer)
            if (isMounted.current) {
                setIsChecking(false)
            }
        }
    }, [device?.id, device?.connected]) // eslint-disable-line react-hooks/exhaustive-deps

    // One check at a time (#613). On 3 December 2026 the screen's focus and
    // this hook's connect effect both started one, and every query went out
    // twice, one check behind the other, past the deadline.
    const checkStatus = useCallback((): Promise<void> => {
        if (running.current) return running.current
        const check = runCheck().finally(() => { running.current = null })
        running.current = check
        return check
    }, [runCheck])

    // Auto-check on mount or connection
    useEffect(() => {
        if (device?.connected) {
            if (hasRunActiveCheck.current) {
                // If we've already done an active check, re-check actively on reconnect rather than silently with old cached params
                checkStatus()
                return
            }
            if (initialBleVersion && initialHimaxVersion) {
                // Perform a silent, cloud-only version metadata check
                const checkSilent = async () => {
                    setIsChecking(true)
                    setErrorMsg(null)
                    try {
                        const latestBle = await ReferenceDataService.getLatestFirmware('ble')
                        const latestHimax = await ReferenceDataService.getLatestFirmware('himax')
                        const latestRp3 = await ReferenceDataService.getLatestHimaxByVariant('RP3')
                        const latestHm0360 = await ReferenceDataService.getLatestHimaxByVariant('HM0360')

                        const currentBleVersion = convertBleToSemanticVersion(initialBleVersion)
                        const currentHimaxVersion = himaxVersionOf(initialHimaxVersion)

                        const bleOutdated = !!latestBle?.version && currentBleVersion !== latestBle.version
                        // No `slots` here: this path sends nothing (#268)
                        const himaxState = await himaxStatus(device.id, currentHimaxVersion, null,
                            { RP3: latestRp3, HM0360: latestHm0360, any: latestHimax })

                        if (!isMounted.current) return

                        // The snapshot was read by this connection seconds ago, so
                        // it is the device's answer. Re-querying "to be sure" sent
                        // ver, AI info and AI ver a second time on every connect
                        // and woke the Himax again (#268). The screen re-checks
                        // actively on focus return after a firmware update, which
                        // is the one case where the snapshot is stale.
                        setStatuses({
                            ble: {
                                type: 'ble',
                                currentVersion: currentBleVersion || 'Unknown',
                                latestVersion: latestBle?.version || 'Unknown',
                                latestFirmware: latestBle,
                                isOutdated: bleOutdated,
                            },
                            himax: {
                                type: 'himax',
                                currentVersion: currentHimaxVersion || 'Unknown',
                                latestVersion: latestHimax?.version || 'Unknown',
                                latestFirmware: latestHimax,
                                variants: { RP3: latestRp3, HM0360: latestHm0360 },
                                ...himaxState,
                            },
                        })
                        setLastChecked(new Date())
                    } catch (error) {
                        if (!isMounted.current) return
                        logError('[FirmwareStatus] Silent check failed:', error)
                    } finally {
                        if (isMounted.current) {
                            setIsChecking(false)
                        }
                    }
                }
                checkSilent()
            } else {
                checkStatus()
            }
        }
    }, [device?.connected, device?.id, checkStatus, initialBleVersion, initialHimaxVersion])

    return {
        isChecking,
        lastChecked,
        statuses,
        checkStatus,
        errorMsg,
    }
}
