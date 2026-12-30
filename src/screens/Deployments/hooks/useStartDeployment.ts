import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Alert } from 'react-native'
import { useAppSelector } from '../../../redux'
import { Q } from '@nozbe/watermelondb'
import database from '../../../database'
import { useFocusEffect } from '@react-navigation/native'
import { DeploymentService } from '../../../services/DeploymentService'
import { DeploymentPhotoService } from '../../../services/DeploymentPhotoService'
import ProjectService from '../../../services/ProjectService'
import { projectsToDeployInto, startRefusal, START_REFUSED_TITLE } from '../../../services/deploymentAccess'
import { captureMethodRefusal } from '../../../utils/projectCaptureMethod'
import ReferenceDataService from '../../../services/ReferenceDataService'
import Device from '../../../database/models/Device'
import Deployment from '../../../database/models/Deployment'
import { DeviceService } from '../../../services/DeviceService'
import { useBleSession } from '../../../hooks/useBleSession'
import { commandRegistry } from '../../../ble/protocol/commandRegistry'
import { checkSdCard } from '../../../ble/workflows/checkSdCard'
import { withCapturePause } from '../../../ble/session/capturePause'
import { requestFastInterval, releaseFastInterval } from '../../../ble/protocol/connectionPriority'
import {
    testLorawan, lorawanRequiredWarning, lorawanRetryingWarning, LORAWAN_REQUIRED_WARNING, lorawanRegistrationWarning, LORAWAN_REGISTRATION_WARNING,
    requestLorawanCheckIn, describeLorawanCheckIn, LORAWAN_OFF_NO_DEVEUI,
} from '../../../ble/workflows/lorawanPing'
import { sleep } from '../../../utils/helpers'
import { selfTestCache } from '../../../ble/protocol/selfTestCache'
import { parseSelfTestBits, SelfTestBit, SD_CARD_POWER_CYCLE_HINT, SD_CARD_UNREADABLE, HM0360_POWER_CYCLE_HINT, NIGHT_SENSOR_WARNING } from '../../../utils/deviceSelfTest'
import { useSelfTestAck } from '../../../hooks/useSelfTestAck'
import { useBleActions } from '../../../providers/BleEngineProvider'
import { deploymentPingMinutes, useDeploymentConfiguration } from '../../../hooks/useDeploymentConfiguration'
import { deploymentLorawanOn, resolveLorawanPingMinutes } from '../../../utils/projectLorawanPing'
import { useBle } from '../../../hooks/useBle'
import { useGPSLocation } from '../../../hooks/useGPSLocation'
import type { GPSLocation } from '../../../redux/slices/locationSlice'
import { lastKnownPosition, MapPoint, needsPin, StartLocation } from '../../../utils/startLocation'
import type { StartLocationPrompt } from '../components/StartLocationPicker'
import { useDeviceSettings, OP_PARAMETER } from '../../../hooks/useDeviceSettings'
import { FINISH_STEP_COMPLETE, useDeploymentProgress } from '../../../hooks/useDeploymentProgress'
import { useMonitoringActions } from '../../../hooks/useMonitoringActions'
import * as pipeline from '../../../ble/workflows/deploymentPipeline'
import { FileTransferError } from '../../../ble/protocol/fileTransfer/fileTransferTypes'

import { log, logError, logWarn } from '../../../utils/logger'
import { selectCurrentOrganisation } from '../../../redux/slices/authSlice'
import { ProjectWithDetails } from '../../../types/project'
import { InitPayload } from '../../../navigation/types'
import type { UseFirmwareStatusReturn } from '../../Devices/hooks/useFirmwareStatus'
import { calculateDistance } from '../../../utils/gpsUtils'
import { CAMERA_VARIANT_LABELS, CameraVariant, parseVariant } from '../../../utils/cameraVariant'
import { checkFlashAgainstCamera } from '../../../utils/flashCameraMatch'
import { needsLevelCheck, planDayNight, projectWantsDayNight, DAY_NIGHT_CHECK_INTERVAL_MINUTES } from '../../../utils/dayNightSwitch'
import { DEFAULT_CAPTURE_FLASH_BRIGHTNESS } from '../../../utils/captureFlashBrightness'
import { mdSensitivityLevel } from '../../../utils/mdSensitivity'
import { withoutArchived } from '../../../utils/projectArchive'

interface UseStartDeploymentParams {
    deviceId?: string
    bleDeviceId?: string
    projectId?: string
    navigation: any
    initPayload?: InitPayload
}

/**
 * The builds the screen last read from the camera, for the deployment record
 * and the model transfer. The screen reads them again after Update software, so
 * they can differ from the connection's `initPayload` (#559). Null asks the
 * camera itself.
 */
/** How long Reconnect tries before saying the camera did not answer */
const RECONNECT_TIMEOUT_MS = 20000

export interface CameraFirmware {
    bleVersion: string | null
    aiVersion: string | null
}

/**
 * The firmware status's latest reading as a CameraFirmware. It is read again
 * after Update software; unknown, or still being read, is null, so the start
 * asks the camera itself (#559).
 */
export const cameraFirmwareFrom = (
    { isChecking, statuses }: Pick<UseFirmwareStatusReturn, 'isChecking' | 'statuses'>,
): CameraFirmware => {
    const known = (version: string | null) => (!isChecking && version && version !== 'Unknown' ? version : null)
    return { bleVersion: known(statuses.ble.currentVersion), aiVersion: known(statuses.himax.currentVersion) }
}


/** A model the camera's Bluetooth processor is too old to receive (#289), in Start Monitoring's words */
export const SOFTWARE_TOO_OLD_FOR_MODEL = "The camera's software is too old for this model. Update software, then start monitoring."

/**
 * Site Name fills in by itself only from an earlier site this close to the
 * phone, in metres as calculateDistance returns. Farther ones are offered,
 * never chosen: a camera 150 km from the nearest site was saved under that
 * site's name (#572).
 */
const SITE_AUTOFILL_RADIUS_M = 200

/**
 * How old the start's first `getops` may be when the model sync uses it. It
 * goes out while the server is asked about an open deployment, and the read
 * wakes the AI processor for the 1000 ms the model sync must start in (see
 * step 1-2). Older than this, the sync reads again rather than risk it.
 */
const EARLY_OPS_FRESH_MS = 500

/**
 * Start pressed with no location fix. The project's GPS setting decides
 * whether the photos lose anything too: without it they carry 0,0 anyway.
 */
const askNoLocation = (recordsGpsInImages: boolean) => new Promise<'retry' | 'without'>(resolve => {
    Alert.alert(
        'No location',
        recordsGpsInImages
            ? 'The phone has not found its location. The deployment will have no place on the map, and its photos will have no GPS.'
            : 'The phone has not found its location. The deployment will have no place on the map.',
        [
            { text: 'Try again', onPress: () => resolve('retry') },
            { text: 'Start without location', onPress: () => resolve('without') },
        ],
        { cancelable: false },
    )
})

export const useStartDeployment = ({
    deviceId,
    bleDeviceId,
    projectId: initialProjectId,
    navigation,
    initPayload
}: UseStartDeploymentParams) => {
    // Selectors
    const devices = useAppSelector(state => state.devices)
    const bleDevice = devices[bleDeviceId || '']
    const user = useAppSelector(state => state.authentication.user)
    const currentOrganisation = useAppSelector(selectCurrentOrganisation)

    // BLE Hooks
    const { disconnectDevice, connectDevice } = useBle()
    const { quiesceDevice } = useDeviceSettings()
    
    // NEW EVENT-FIRST ARCHITECTURE (SHADOW MODE)
    const bleSession = useBleSession(bleDevice)
    // const { initialize } = useBleInitialization()
    const { configure: startConfigure } = useDeploymentConfiguration()
    useBleActions()

    // GPS Location
    const { getLocation, location: gpsLocation } = useGPSLocation()
    // The phone's location request still on the way, if any: Try again waits
    // for it rather than asking a second time
    const locationRequestRef = useRef<Promise<GPSLocation | null> | null>(null)
    // While "No location" or its Try again is open, a request that fails says
    // nothing itself, so the GPS hook's alert does not stack on "No location"
    const noLocationOpenRef = useRef(false)

    /** Ask the phone where it is, keeping the request until it settles */
    const requestLocation = useCallback(async (showAlert: boolean): Promise<GPSLocation | null> => {
        const request = getLocation({ showAlert: () => showAlert && !noLocationOpenRef.current })
        locationRequestRef.current = request
        try {
            return (await request) ?? null
        } finally {
            if (locationRequestRef.current === request) locationRequestRef.current = null
        }
    }, [getLocation])

    /**
     * Asks "No location" until the operator picks Start without location
     * (null) or Try again brings a fix (returned). The start uses what this
     * returns, because the press's closure still holds the hook's state from
     * before Try again.
     */
    const locationOrStartWithout = useCallback(async (recordsGpsInImages: boolean): Promise<GPSLocation | null> => {
        noLocationOpenRef.current = true
        try {
            while (await askNoLocation(recordsGpsInImages) === 'retry') {
                const fix = await (locationRequestRef.current ?? requestLocation(false))
                if (fix) return fix
            }
            return null
        } finally {
            noLocationOpenRef.current = false
        }
    }, [requestLocation])

    // The map open on Start Monitoring, if any: drag the pin to the camera (#601)
    const [locationPrompt, setLocationPrompt] = useState<StartLocationPrompt | null>(null)

    /** Opens the map until the operator places the pin (returned) or, with no fix, starts without one (null) */
    const askPin = useCallback((fix: StartLocation | null, start: MapPoint) =>
        new Promise<StartLocation | null>(resolve => {
            setLocationPrompt({
                fix,
                start,
                resolve: location => {
                    setLocationPrompt(null)
                    resolve(location)
                },
            })
        }), [])

    // Advanced Settings State
    const [batteryLevel, setBatteryLevel] = useState<number | null>(initPayload?.batteryLevel ?? null)
    const [sdCardStatus, setSdCardStatus] = useState<{ total: number; free: number } | null>(initPayload?.sdCardStatus || null)

    
    // Refs for DFU
    const isDfuInProgress = useRef(false)



    const [formState, setFormState] = useState({
        notes: '',
        cameraHeight: '',
        flashBrightness: DEFAULT_CAPTURE_FLASH_BRIGHTNESS,
        testImagePath: undefined as string | undefined
    })

    // Phone photos of the deployment site (local file:// paths until uploaded)
    const [deploymentPhotoPaths, setDeploymentPhotoPaths] = useState<string[]>([])

    // Capture format used to be a choice here: JPEG only, or JPEG plus a raw
    // BMP. The BMP was a quality trial (bmp-ingestion-analysis.md), the
    // default until 5 September 2026 and opt-in from the advanced settings
    // after that. Retired on 21 September 2026 (Victor): it doubled the
    // captures and the card usage for pictures nobody compared any more.
    // Commented out rather than deleted, with `TEST_BIT_SAVE_BMP` still in
    // useDeviceSettings, until it is certain nothing wants it back; the
    // matching card is commented out in AdvancedSettingsSection.
    //
    //   const [recordJpegOnly, setRecordJpegOnly] = useState(true)

    const [submitting, setSubmitting] = useState(false)
    const [project, setProject] = useState<any>(null)
    const [deployableProjects, setDeployableProjects] = useState<ProjectWithDetails[]>([])
    // The picker offers the projects this account may deploy into (#450). The
    // one the scanner chose stays in it when it is not one of them, so the
    // field still names it while the screen says why it cannot be used.
    const availableProjects = useMemo<ProjectWithDetails[]>(() => (
        project && !deployableProjects.some(p => p.id === project.id)
            ? [project, ...deployableProjects]
            : deployableProjects
    ), [project, deployableProjects])
    // Why this account may not start a deployment in the chosen project, or
    // null: shown under the picker, and again on the press
    const [startRefusalReason, setStartRefusalReason] = useState<string | null>(null)
    const [sensitivityLabel, setSensitivityLabel] = useState<string>('')
    
    // Site Name (Location Name) States
    const [locationName, setLocationName] = useState<string>('')
    const [availableLocations, setAvailableLocations] = useState<{label: string, value: string}[]>([])
    const [isCustomLocation, setIsCustomLocation] = useState<boolean>(true)
    const lastLocationCalculationRef = useRef<{lat: number, lon: number} | null>(null)
    
    // UI State for Initialization Header
    const [device, setDevice] = useState<Device | undefined>()
    const [isInitializing, _setIsInitializing] = useState(false) // Hardcoded false as initialization now happens upstream
    const [initProgress, _setInitProgress] = useState(1.0)
    const [initStep, _setInitStep] = useState('Complete')
    const [initErrors, setInitErrors] = useState<{ selftest?: string; setUtc?: string; deviceHealth?: string[] }>(initPayload?.initErrors || {})
    const aiProcessorFailed = initPayload?.aiProcessorFailed ?? false

    // Shared progress dialog state
    const progress = useDeploymentProgress()
    const deploymentIdRef = useRef<string | null>(null)

    // Connection Guard Refs
    const isNavigatingAway = useRef(false)
    const isStartDeploymentInProgress = useRef(false)

    // Shared monitoring actions
    const monitoring = useMonitoringActions({
        bleDevice,
        disconnectDevice,
        quiesceDevice,
        userId: user?.id,
        navigation,
        deploymentIdRef,
        isNavigatingAway,
        progress,
    })

    // Standard BLE initialization plus initialization guard
    // const hasRunInitialization = useRef(false)
    const bleDeviceRef = useRef(bleDevice)

    
    // Memoized handlers to prevent infinite loops in child components
    const handleImageCaptured = useCallback((path: string) => {
        setFormState(prev => ({ ...prev, testImagePath: path }))
    }, [])

    const handleAddDeploymentPhoto = useCallback((path: string) => {
        setDeploymentPhotoPaths(prev => [...prev, path])
    }, [])

    const handleRemoveDeploymentPhoto = useCallback((path: string) => {
        setDeploymentPhotoPaths(prev => prev.filter(p => p !== path))
        DeploymentPhotoService.removeLocalPhoto(path)
    }, [])

    const handleNotesChange = useCallback((notes: string) => {
        setFormState(prev => ({ ...prev, notes }))
    }, [])

    const handleCameraHeightChange = useCallback((text: string) => {
        setFormState(prev => ({ ...prev, cameraHeight: text }))
    }, [])

    const handleFlashBrightnessChange = useCallback((flashBrightness: number) => {
        setFormState(prev => ({ ...prev, flashBrightness }))
    }, [])

    useEffect(() => {
        bleDeviceRef.current = bleDevice
    }, [bleDevice])  



    const loadProjectAndDevice = useCallback(async () => {
        try {
            log('[DeploymentDetails] Loading project:', initialProjectId);
            
            const [deviceData] = await Promise.all([
                DeviceService.getDeviceById(deviceId as string)
            ])
            
            setDevice(deviceData)

            if (initialProjectId) {
                const proj = await ProjectService.getProjectById(initialProjectId)
                log('[DeploymentDetails] Project loaded:', proj?.name, 'capture_method_id:', proj?.capture_method_id);
                setProject(proj)
                
                if (user?.id && currentOrganisation?.id) {
                    const projs = await ProjectService.getProjectsForUserInOrganisation(user.id, currentOrganisation.id)
                    setDeployableProjects(await projectsToDeployInto(user.id, withoutArchived(projs)))
                }

                // The sensitivity names a capture method's; no method, no label
                if (proj?.capture_method_id && proj.activity_detection_sensitivity_id) {
                    const sensitivities = await ReferenceDataService.getActivitySensitivity()
                    const sensitivity = sensitivities.find((s: any) => String(s.id) === String(proj.activity_detection_sensitivity_id))
                    setSensitivityLabel(sensitivity ? sensitivity.value : 'Unknown')
                }
            } else {
                logWarn('[DeploymentDetails] No projectId provided');
            }
        } catch (error) {
            logError('[DeploymentDetails] Error in loadProjectAndDevice:', error)
        }
    }, [initialProjectId, deviceId, user?.id, currentOrganisation?.id])

    useFocusEffect(
        useCallback(() => {
            if (initialProjectId || deviceId) {
                loadProjectAndDevice()
            }
            requestLocation(true)
        }, [initialProjectId, deviceId, loadProjectAndDevice, requestLocation])
    )

    // From the phone's roles, so offline too (#450)
    useEffect(() => {
        let isMounted = true
        if (!project?.id) {
            setStartRefusalReason(null)
            return
        }
        // A project with no capture method would deploy a camera that takes no pictures (#561)
        const noCapture = captureMethodRefusal(project.capture_method_id)
        startRefusal(user?.id, project.id)
            .then(reason => { if (isMounted) setStartRefusalReason(reason ?? noCapture) })
            .catch(err => logWarn('[DeploymentDetails] Role check failed:', err))
        return () => { isMounted = false }
    }, [project?.id, project?.capture_method_id, user?.id])

    // Location Name logic based on GPS and Project Deployments
    useEffect(() => {
        let isMounted = true
        const updateClosestLocations = async () => {
            if (!project?.id || !gpsLocation) return

            const lat = gpsLocation.latitude
            const lon = gpsLocation.longitude

            // Check if we need to recalculate (moved > 80m)
            if (lastLocationCalculationRef.current) {
                const dist = calculateDistance(
                    lat, lon,
                    lastLocationCalculationRef.current.lat, lastLocationCalculationRef.current.lon
                )
                if (dist < 80) {
                    return // No significant movement
                }
            }

            lastLocationCalculationRef.current = { lat, lon }

            try {
                const deploymentsCollection = database.get<Deployment>('deployments')
                const pastDeployments = await deploymentsCollection.query(
                    Q.where('project_id', project.id),
                    Q.where('latitude', Q.notEq(null)),
                    Q.where('longitude', Q.notEq(null))
                ).fetch()

                if (!isMounted) return

                if (pastDeployments.length === 0) {
                    setAvailableLocations([])
                    setIsCustomLocation(true)
                    return
                }

                // Group by locationName and find distance
                const locationsMap = new Map<string, number>()
                pastDeployments.forEach(d => {
                    if (!d.locationName) return
                    const dist = calculateDistance(lat, lon, d.latitude!, d.longitude!)
                    
                    if (!locationsMap.has(d.locationName) || dist < locationsMap.get(d.locationName)!) {
                        locationsMap.set(d.locationName, dist)
                    }
                })

                if (locationsMap.size === 0) {
                    setAvailableLocations([])
                    setIsCustomLocation(true)
                    return
                }

                // Sort by distance
                const sorted = Array.from(locationsMap.entries())
                    .sort((a, b) => a[1] - b[1])
                    .slice(0, 3) // Top 3

                const ops = sorted.map(([name]) => ({ label: name, value: name }))
                setAvailableLocations(ops)

                const [closestName, closestMetres] = sorted[0]
                if (closestMetres <= SITE_AUTOFILL_RADIUS_M) {
                    setLocationName(closestName)
                    setIsCustomLocation(false)
                } else {
                    // None that close: start empty, and drop a name filled in before the phone moved
                    setLocationName('')
                    setIsCustomLocation(true)
                }
            } catch (err) {
                logError('[Deployment] Failed to calculate closest locations', err)
            }
        }

        updateClosestLocations()

        return () => {
            isMounted = false
        }
    }, [project?.id, gpsLocation])

    const handleProjectChange = useCallback(async (projectId: string) => {
        if (!projectId || projectId === project?.id) return;
        
        const newProject = availableProjects.find(p => p.id === projectId);
        if (!newProject) return;

        log('[DeploymentDetails] Project changed by user:', projectId)
        setProject(newProject);

        if (newProject.capture_method_id && newProject.activity_detection_sensitivity_id) {
            const sensitivities = await ReferenceDataService.getActivitySensitivity()
            const sensitivity = sensitivities.find((s: any) => String(s.id) === String(newProject.activity_detection_sensitivity_id))
            setSensitivityLabel(sensitivity ? sensitivity.value : 'Unknown')
        } else {
            setSensitivityLabel('')
        }
    }, [availableProjects, project?.id]);

    /** Replace the device-health warnings that start with `prefix` by `warning`, or drop them for null. */
    const setOwnWarning = useCallback((prefix: string, warning: string | null) => {
        setInitErrors(prev => {
            const others = (prev.deviceHealth || []).filter(msg => !msg.startsWith(prefix))
            return { ...prev, deviceHealth: warning ? [...others, warning] : others }
        })
    }, [])

    // The self-test the pre-deployment checks found, on screen in the warnings.
    // Once shown, bit 12 is acknowledged in the background so the camera stops
    // reporting it on every connection. Its warning stays for this visit (#589).
    useSelfTestAck({
        session: bleSession,
        bits: initPayload?.selfTestBits ?? null,
        bleVersion: initPayload?.deviceFirmwareVersion,
    })

    // The record's DevEUI, null when it has none, undefined until the record is read
    const recordDeviceEui = device ? (device.deviceEui || null) : undefined

    // Test whether the LoRaWAN network hears the camera, once per connection,
    // with the same test as the LoRaWAN Signal row (#348, #552). A failure
    // warns and never stops the deployment. Keyed on the camera's id and its
    // DevEUI, not its record, which changes often: each test uses one of the
    // camera's 10 downlinks a day on The Things Network. It waits for the
    // record, because a camera with no DevEUI on it is sent nothing (#619).
    useEffect(() => {
        let isMounted = true;
        const checkLorawan = async () => {
             if (project?.lorawan_required && bleDevice?.connected && bleSession && recordDeviceEui !== undefined) {
                  log('[Deployment] Project requires LoRaWAN. Testing the network...')
                  // While the camera tries again the warning says so; the result replaces it (#560)
                  const result = await testLorawan(bleSession, bleDevice.id, recordDeviceEui, attempt => {
                      if (isMounted) setOwnWarning(LORAWAN_REQUIRED_WARNING, lorawanRetryingWarning(attempt))
                  })
                  log(`[Deployment] LoRaWAN test: ${result.outcome}${result.signal ? `, RSSI ${result.signal.rssi} dBm, SNR ${result.signal.snr} dB` : ''}`)
                  if (isMounted) setOwnWarning(LORAWAN_REQUIRED_WARNING, lorawanRequiredWarning(result))
             } else if (!project?.lorawan_required) {
                 if (isMounted) setOwnWarning(LORAWAN_REQUIRED_WARNING, null)
             }
        }
        checkLorawan()
        return () => { isMounted = false }
    }, [project?.lorawan_required, bleDevice?.connected, bleDevice?.id, recordDeviceEui]) // eslint-disable-line react-hooks/exhaustive-deps

    // A camera with no DevEUI on its record sends messages that reach no
    // project (#552). Needs no connection.
    useEffect(() => {
        setOwnWarning(LORAWAN_REGISTRATION_WARNING, project?.lorawan_required && device ? lorawanRegistrationWarning(device.deviceEui) : null)
    }, [project?.lorawan_required, device, device?.deviceEui, setOwnWarning])

    // Navigation Interceptor
    useEffect(() => {
        const unsubscribe = navigation.addListener('beforeRemove', (e: any) => {
            if (isNavigatingAway.current) {
                return
            }

            const actionType = e.data.action.type;
            if (actionType === 'GO_BACK' || actionType === 'POP') {
                e.preventDefault()

                log('[Deployment] Intercepting back navigation. Disconnecting and redirecting to Deployments.')
                isNavigatingAway.current = true

                if (bleDevice) {
                    bleSession?.execute(commandRegistry.disconnect).finally(() => disconnectDevice(bleDevice)).catch((err: any) => logWarn('[Deployment] Auto-disconnect failed:', err))
                }

                navigation.navigate('Home', undefined, { pop: true })
            }
        })

        return () => unsubscribe()
    }, [navigation, bleDevice]) // eslint-disable-line react-hooks/exhaustive-deps

    // Robust Connection Lost Alert
    useEffect(() => {
        if (!isInitializing && !submitting && bleDevice && !bleDevice.connected && !isNavigatingAway.current && !isStartDeploymentInProgress.current && !isDfuInProgress.current) {
            if (monitoring.isMonitoring) {
                logWarn('[Monitor] Connection lost. Auto-navigating to home.')
                Alert.alert('Connection Lost', 'Connection lost. The device continues recording.', [{ text: 'OK' }])
                isNavigatingAway.current = true
                navigation.navigate('Home', undefined, { pop: true })
            } else {
                // During setup the screen says so itself and offers Reconnect, keeping
                // what was entered (#571). An alert raised while the phone camera was in
                // front never showed, and its OK went back and lost the form.
                logWarn('[Deployment] Connection lost during setup; offering Reconnect')
            }
        }
    }, [bleDevice, submitting, navigation, isInitializing, monitoring.isMonitoring])  

    // Reconnect in place after the link dropped during setup (#571). The camera
    // advertises again only after its middle button, so the screen asks for that
    // first. Nothing else is written: the connection needs no setup of its own here.
    const [isReconnecting, setIsReconnecting] = useState(false)
    const [reconnectFailed, setReconnectFailed] = useState(false)
    const connectionLost = !!bleDevice && !bleDevice.connected && !monitoring.isMonitoring && !submitting
    useEffect(() => {
        if (bleDevice?.connected) setReconnectFailed(false)
    }, [bleDevice?.connected])
    const handleReconnect = useCallback(async () => {
        if (!bleDevice || bleDevice.connected || isReconnecting) return
        setIsReconnecting(true)
        setReconnectFailed(false)
        try {
            const result = await connectDevice({ ...bleDevice, connected: false }, RECONNECT_TIMEOUT_MS)
            if (!result?.connected) setReconnectFailed(true)
        } catch (e) {
            logWarn('[Deployment] Reconnect failed:', e)
            setReconnectFailed(true)
        } finally {
            setIsReconnecting(false)
        }
    }, [bleDevice, isReconnecting, connectDevice])

    const handleStartDeployment = useCallback(async (cameraFirmware?: CameraFirmware) => {
        // What the camera runs: the screen's latest reading when it passes one,
        // else what the connection read (#559)
        const bleVersion = cameraFirmware ? cameraFirmware.bleVersion : initPayload?.deviceFirmwareVersion
        const aiVersion = cameraFirmware ? cameraFirmware.aiVersion : initPayload?.himaxFirmwareVersion
        if (!bleDevice?.connected) {
            Alert.alert('Camera Not Connected', "Press the camera's middle button, then tap Reconnect at the top of the screen.", [{ text: 'OK' }])
            return
        }
        if (!project || !user) {
            Alert.alert('Error', 'Missing project or user information. Please wait for data to load.')
            return
        }
        if (!bleSession) {
            Alert.alert('Error', 'BLE session not available.')
            return
        }
        if (aiProcessorFailed) {
            const health = initErrors.deviceHealth ?? []
            // A missing card blocks on its own since #303: the deployment has
            // nowhere to write. Named first so the operator is told about the
            // card and not about the camera.
            const hasSdCardError = health.some(w => /no sd card/i.test(w))
            const hasCameraError = health.some(w => w.includes('Camera Error') || w.includes('Camera system not enabled') || w.includes('Neural Network Error'))
            // A night sensor that did not start usually needs a power cycle, not a cable (#477)
            const hasNightSensorError = health.includes(NIGHT_SENSOR_WARNING)
            Alert.alert(
                hasSdCardError ? 'SD Card Missing or Unreadable' : hasCameraError ? 'Critical AI Processor Error' : 'AI Processor Not Responding',
                hasSdCardError
                    ? `${SD_CARD_UNREADABLE} Every image and setting a deployment writes goes to the card, so monitoring cannot start without one. ${SD_CARD_POWER_CYCLE_HINT}`
                    : hasCameraError
                        ? `The AI processor has reported a critical camera or hardware error. Starting monitoring is blocked. ${hasNightSensorError ? HM0360_POWER_CYCLE_HINT : 'Please check the camera module connections or hardware configuration.'}`
                        : 'The AI processor did not wake up during pre-deployment checks. The device cannot start monitoring. Please try reconnecting or check the hardware.',
                [{ text: 'OK' }]
            )
            return
        }

        setSubmitting(true)
        isStartDeploymentInProgress.current = true

        // 0. Whether this account may deploy into the project at all. The
        // server refuses a viewer's deployment (ww-backend 52_deployments.sql),
        // so a viewer is stopped here, before the server is asked or anything
        // is written to the camera (#450). Asked again at the press, from the
        // phone's roles: a sync may have changed them since the screen opened.
        //
        // 0a. A project with no capture method writes no capture settings, so
        // the camera would never take a picture by itself (#561).
        const refusal = await startRefusal(user.id, project.id) ?? captureMethodRefusal(project.capture_method_id)
        if (refusal) {
            setStartRefusalReason(refusal)
            setSubmitting(false)
            isStartDeploymentInProgress.current = false
            Alert.alert(START_REFUSED_TITLE, refusal)
            return
        }
        progress.reset('Starting deployment...')

        // The 15 ms link for every command of the start. The camera slows the
        // link to 195 ms 20 s after connecting, and an operator filling in the
        // form taps Start well after that: on the bench on 15 December 2026 a
        // start took 9.0 s at 195 ms and 4.9 s at 15 ms, the same commands at
        // 0.35 s and 0.14 s each. Asked now so it is in place by the first
        // command, given back when the start ends either way.
        const linkId = bleDevice.id
        await requestFastInterval(linkId)

        // 0b. A camera has one open deployment at a time, and the server refuses
        // a second (ww-backend #324). The scanner sent one open on this phone to
        // End Deployment; this asks the server about one the phone does not
        // hold (#448), before anything is written to the camera. Offline, or
        // when the server cannot be asked, it warns and carries on.
        //
        // The camera's first command, `getops`, is a read, so it goes out
        // alongside the question rather than after it: the server took 0.6 to
        // 2.7 s on the bench, all of it time the camera waited. Only when no
        // location question comes between them, as 0c explains.
        progress.addLog('Checking the server for an open deployment on this camera...')
        progress.setFinishStep('Checking the server...')
        const openDeploymentCheck = DeploymentService.checkServerForOpenDeployment(deviceId || '', user.id)
        const locationNeedsAsking = !gpsLocation || needsPin(gpsLocation)
        let earlyOps: Promise<{ ops: string[]; at: number }> | null = null
        if (!locationNeedsAsking) {
            earlyOps = bleSession.execute(commandRegistry.getops).then(ops => ({ ops, at: Date.now() }))
            // Awaited in the try below; a start the server stops never reads it
            earlyOps.catch(() => {})
        }
        const openDeployment = await openDeploymentCheck
        if (openDeployment.kind === 'open') {
            releaseFastInterval(linkId)
            progress.setIsFinishing(false)
            setSubmitting(false)
            isStartDeploymentInProgress.current = false
            Alert.alert('Already Deployed', openDeployment.message)
            return
        }
        if (openDeployment.kind === 'unchecked') progress.addLog(openDeployment.message)

        // 0c. No location fix: the deployment would have no place on the map,
        // and the camera would stamp 0,0 on a project's GPS photos. A fix
        // worse than 30 m would place it wrong: on #588, two blocks off from
        // an indoor fix. Asked after every check that can stop the start, so
        // nobody chooses for a start that is refused anyway, and before the
        // first camera command: the getops below starts the AI processor's
        // 1000 ms window for the model sync, which an open question would let
        // run out. With no fix the map starts at the last known position; with
        // none, "No location" asks as before, and a fix its Try again brings
        // is checked like any other (#601).
        let startLocation: StartLocation | null = gpsLocation
        let placed = false
        if (!startLocation) {
            progress.setFinishStep('Finding the location...')
            const lastKnown = await lastKnownPosition()
            if (lastKnown) {
                startLocation = await askPin(null, lastKnown)
                placed = true
            } else {
                startLocation = await locationOrStartWithout(!!project.record_gps_in_images)
            }
        }
        if (startLocation && !placed && needsPin(startLocation)) {
            progress.setFinishStep('Checking the location...')
            startLocation = await askPin(startLocation, startLocation)
            placed = true
        }
        if (!startLocation) log('[Deployment] No location fix, starting without one')
        else if (placed) log(`[Deployment] Location placed on the map: ${startLocation.latitude}, ${startLocation.longitude}`)

        const cb = {
            addLog: progress.addLog,
            setStep: progress.setFinishStep,
            setProgress: progress.setFinishProgress,
        }

        // LoRaWAN on as the project asks, but off for a camera with no DevEUI
        // on its record, as in a project without it (#619): no metrics read,
        // op32 0 and 0 on the record, and no check-in request
        const lorawanOn = deploymentLorawanOn(project.lorawan_required, device?.deviceEui)

        try {
            progress.addLog('Retrieving current parameters...')
            progress.setFinishStep('Reading parameters...')
            progress.setFinishProgress(0.02)
            const early = earlyOps ? await earlyOps : null
            const currentOps = early?.ops ?? await bleSession.execute(commandRegistry.getops)
            log(`[Deployment] Pre-flight OPs: ${currentOps.join(' ')}`)
            // The read that opens the model sync's window, as the note below
            // says. One taken while the server was still answering may have
            // let that window run out: the model sync then reads for itself.
            const opsForModelSync = early && Date.now() - early.at > EARLY_OPS_FRESH_MS ? undefined : currentOps

            // 1-2. Shared pipeline steps
            // IMPORTANT: AI model sync must run BEFORE time sync.
            // The getops() call above wakes the AI processor from DPD. The firmware has
            // a 1000ms inactivity timer that shuts down the IMAGE task. setutc is handled
            // by the BLE module (not the AI processor), so it does NOT reset this timer.
            // If syncTime runs first, the IMAGE task dies before loadmodel arrives.
            // A `ver` reading already held spares the model transfer its own (#289)
            // True when it loaded or erased a model, which leaves the RP3 off
            // until the next sleep: the light check sleeps the camera first (#686)
            const modelChanged = await pipeline.syncAiModel(bleDevice, bleSession, project.model_id, cb, true, opsForModelSync, bleVersion)
            // The camera asks for its own interval around a file transfer, and
            // Android applies whichever request came last: after a model copy
            // the settings ran at 0.4 s a command instead of 0.15 s (bench,
            // 15 December 2026). Ask again so the rest of the start is fast.
            if (modelChanged) await requestFastInterval(linkId)
            await pipeline.syncTime(bleSession, cb)

            // 4. Gather snapshot data (unique to production deployment)
            progress.addLog('Gathering snapshot data...')
            progress.setFinishStep('Reading metrics...')
            progress.setFinishProgress(0.2)
            
            let lorawanRssi: number | undefined
            let lorawanSnr: number | undefined

            if (bleDevice && lorawanOn) {
                try {
                    progress.addLog('Reading LoRaWAN metrics...')
                    const networkResp = await bleSession?.execute(commandRegistry.network)
                    if (networkResp && networkResp.joined) {
                        lorawanRssi = networkResp.rssi
                        lorawanSnr = networkResp.snr
                        progress.addLog(`LoRaWAN metrics: RSSI ${lorawanRssi}, SNR ${lorawanSnr}`)
                    }
                } catch (e) {
                    logWarn('Failed to read LoRaWAN metrics:', e)
                    progress.addLog('Skipped LoRaWAN metrics (not available)')
                }
            }

            // Both builds the camera runs: the LoRaWAN message no longer says (#534)
            const firmwareIds = await pipeline.resolveFirmwareIds(bleSession, { bleVersion, aiVersion })

            // 5. Create deployment record
            progress.addLog('Creating deployment record...')
            progress.setFinishStep('Creating record...')
            progress.setFinishProgress(0.3)

            const newDeployment = await DeploymentService.createDeployment({
                name: locationName || 'Automated Deployment',
                projectId: project.id,
                deviceId: deviceId || '',
                setupBy: user.id,
                locationName: locationName || 'Automated Deployment',
                cameraHeight: formState.cameraHeight ? parseFloat(formState.cameraHeight) : undefined,
                latitude: startLocation?.latitude,
                longitude: startLocation?.longitude,
                altitude: startLocation?.altitude ?? undefined,
                accuracy: startLocation?.accuracy ?? undefined,
                captureMethodId: project.capture_method_id,
                aiModelId: project.model_id,
                deviceEui: device?.deviceEui,
                batteryLevelAtStart: batteryLevel ?? undefined,
                sdCardTotalKbAtStart: sdCardStatus?.total,
                sdCardAvailableKbAtStart: sdCardStatus?.free,
                bleFirmwareId: firmwareIds.bleFirmwareId,
                himaxFirmwareId: firmwareIds.himaxFirmwareId,
                // What configuration writes as op32 below, for silence (#532)
                lorawanPingMinutes: deploymentPingMinutes(lorawanOn, resolveLorawanPingMinutes(project), currentOps) ?? undefined,
                lorawanRssiAtStart: lorawanRssi,
                lorawanSnrAtStart: lorawanSnr,
                startComments: formState.notes,
                cameraImagePaths: deploymentPhotoPaths,
            })
            deploymentIdRef.current = newDeployment.id
            setDeploymentStartTime(newDeployment.deploymentStart || new Date())
            progress.addLog(`Deployment created: ${newDeployment.id.substring(0, 8)}...`)

            // Upload site photos in the background; failures are retried on later syncs
            if (deploymentPhotoPaths.length > 0) {
                DeploymentPhotoService.uploadPendingPhotos(newDeployment.id, user.id)
                    .catch((e) => logWarn('[Deployment] Photo upload deferred:', e))
            }

            // 6. Reset OPs to factory defaults before applying deployment config.
            // The only reset this deployment gets (connecting is read-only, #268):
            // a device that cannot be reset must not be deployed with whatever a
            // previous deployment or an Engineer Console session left on it.
            // Day/night camera switching, decided before the reset so the
            // reset leaves op24 and op26 to step 7. Only a project whose flash
            // is the light sensor with the IR LED asks for it, and only then is
            // `AI slots` worth a command here; 7c reuses the reply.
            let slotsReply: { running: string; slotA: string; slotB: string } | null = null
            if (projectWantsDayNight(project)) {
                try {
                    slotsReply = (await bleSession?.execute(commandRegistry.slots)) ?? null
                } catch (slotsError) {
                    logWarn('[Deployment] Could not read the camera images for day/night switching:', slotsError)
                }
            }
            // A build the app does not know shows its switching guards in a light
            // check. After a model change that check sleeps the camera first,
            // so the one in 7c no longer has to.
            let sleepBeforeLightCheck = modelChanged
            let reportsLevel = false
            if (needsLevelCheck(project, slotsReply, currentOps, aiVersion)) {
                progress.addLog('Checking that the camera can switch between day and night...')
                reportsLevel = await pipeline.reportsLightLevel(bleSession, bleDevice.id, { afterModelChange: sleepBeforeLightCheck })
                sleepBeforeLightCheck = false
            }
            const dayNight = planDayNight(project, slotsReply, currentOps, aiVersion, reportsLevel)
            if (dayNight.kind === 'off' && dayNight.reason === 'camera') {
                progress.addLog(`\u26a0\ufe0f ${dayNight.message}`)
            }

            // What step 7 writes, built once: the reset leaves those ops to it
            const deviceConfig: pipeline.PipelineDeviceConfig = {
                deploymentId: newDeployment.id,
                captureMethodId: project.capture_method_id,
                timelapseInterval: project.timelapse_interval_seconds || 300,
                recordGpsInImages: project.record_gps_in_images || false,
                gpsLocation: startLocation,
                flash: project,
                // op9 and op22: photos and motion frames are lit alike
                flashBrightness: formState.flashBrightness,
                // The same value the screen shows the operator (#316)
                mdSensitivity: mdSensitivityLevel(sensitivityLabel),
                // Pictures per trigger (op5) and their interval (op6), from
                // the project since #317. op5 is in RESET_PRESERVED_OPS and
                // op6 is reset to 500, so both are written here, and op8 is
                // raised past the interval when there is more than one.
                burst: project,
                // The detection threshold (op16), from the project since
                // #342. The reset sets op16 to 60, the firmware's default.
                detectionThreshold: project,
                // LoRaWAN on or off (op32) as the project asks: its check-in
                // period when it is required (#551), 0 (never join) when not,
                // or when the camera's record has no DevEUI (#619)
                lorawanRequired: lorawanOn,
                lorawanPingMinutes: resolveLorawanPingMinutes(project),
                // op26 and op24, when the plan above turned switching on
                dayNightSwitching: dayNight.kind === 'on',
            }

            let opsAfterReset: string[] = currentOps
            try {
                // The reset returns the op table as it now stands. Configuring
                // against the pre-reset snapshot instead would skip every write
                // whose old value happened to match, leaving the device on the
                // factory default the reset had just written (#282).
                // Each op step 7 writes is left to it: one write, not two
                opsAfterReset = (await pipeline.resetOps(bleSession, cb, currentOps, pipeline.deploymentConfiguredOps(deviceConfig, currentOps))) ?? currentOps
            } catch (resetError) {
                logError('[Deployment] OP reset failed, aborting deployment:', resetError)
                progress.addLog('OP reset failed, aborting deployment')
                throw new Error('The device could not be reset to defaults. Reconnect and try again.')
            }

            // 7. Configure device OPs for this specific deployment (shared pipeline)
            try {
                await pipeline.configureDevice(bleDevice, startConfigure, deviceConfig, cb, opsAfterReset)
            } catch (configError) {
                logError('[Deployment] Configuration failed:', configError)
                progress.addLog('Configuration failed, aborting deployment')
                throw configError
            }

            // 7b. The raw BMP used to be written here, as TEST_MODE_BITS bit 1
            // plus a doubled picture count so the alternating file types yielded
            // one of each. Retired on 21 September 2026, see the note by the
            // state above. op18 is not preserved by the reset, so it is 0 by now
            // and no longer needs writing. To bring it back, pass
            // `recordRawBmp: !recordJpegOnly` to configureDevice above, which
            // doubles op5 (#317), and write op18 here:
            //
            //   const testModeBits = recordJpegOnly ? 0 : TEST_BIT_SAVE_BMP
            //   await bleSession?.execute(() => commandRegistry.setop({ index: OP_PARAMETER.TEST_MODE_BITS, value: testModeBits }))
            //   progress.addLog(`Capture format: ${recordJpegOnly ? 'JPEG only' : 'JPEG + BMP'}`)

            // 7c. Light verdict for the deployment log: which camera mode the
            // deployment starts in, and when light is re-checked. Non-fatal
            // throughout; on any failure fall back to the pre-flight snapshot.
            //
            // The op table is read FIRST, because op25 only moves when the
            // firmware runs a light check and `lightSensor_isRequired()` is true
            // only for op34 mode 1 or op26. Since #304 both are off unless the
            // project asked for the AE flash, so the capture this step used to
            // take unconditionally could not refresh anything.
            //
            // It was not free. On the bench on 20 September 2026 that capture
            // cost 21 s: the IMX708 failed to power on (three I2C writes to
            // 0x0100 returned -60), the firmware logged `IMX708 on by app fail`,
            // moved the image task to 'Capturing' anyway, told the app nothing
            // and slept. Only a chance motion wake completed it (#269). Paying
            // that for a value that cannot change is what #304 calls an
            // unnecessary light sensor check.
            //
            // When one is needed it is measured with `AI light`, a throwaway
            // single-frame AE check: about a second, no image file, no flash and
            // no file transfer. Nothing here needs a photograph.
            // The freshest table this step actually read back from the device,
            // carried out to 7d. Deliberately NOT the same variable as `ops`
            // below: that one falls back to the pre-reset snapshot when the
            // device read fails, and a pre-reset table would tell 7d about the
            // model that was on the device *before* this deployment configured
            // it. Only genuine post-configuration reads land here, so 7d can
            // either trust it or read for itself.
            let latestDeviceOps: string[] | null = null

            try {
                progress.addLog('Checking light conditions...')
                progress.setFinishStep('Checking light...')
                progress.setFinishProgress(0.9)

                const opAt = (table: string[] | null | undefined, index: number): number | null => {
                    if (!table || index >= table.length) return null
                    const value = parseInt(table[index] ?? '', 10)
                    return isNaN(value) ? null : value
                }

                let ops: string[] | null = null
                try {
                    ops = (await bleSession?.execute(commandRegistry.getops)) ?? null
                    latestDeviceOps = ops
                } catch (readError) {
                    logWarn('[Deployment] Could not read ops for the light verdict:', readError)
                }

                // Which camera this deployment will actually use. Worth one
                // command now that #304 has stopped the device switching slots
                // on its own: whatever is active here is what the deployment
                // keeps. Non-fatal, and 'unknown' is reported as unknown rather
                // than guessed (#321).
                let camera: CameraVariant = slotsReply ? parseVariant(slotsReply.running) : 'unknown'
                if (!slotsReply) {
                    try {
                        const slots = await bleSession?.execute(commandRegistry.slots)
                        if (slots) camera = parseVariant(slots.running)
                    } catch (slotsError) {
                        logWarn('[Deployment] Could not read the active camera:', slotsError)
                    }
                }

                // Would a check here produce a reading, or move nothing at all?
                const lightSensorRuns = opAt(ops, OP_PARAMETER.SLOT_SWITCH) === 1
                    || opAt(ops, OP_PARAMETER.FLASH_MODE) === 1
                let freshReading = false

                if (lightSensorRuns && bleSession && bleDevice) {
                    const outcome = await pipeline.measureLight(bleSession, bleDevice.id, { afterModelChange: sleepBeforeLightCheck })
                    let measured = outcome === 'ok'

                    if (outcome === 'unsupported') {
                        // Firmware without `AI light`. There every capture runs
                        // the check, so a photo is the only way to refresh op25.
                        // The deployment has just turned motion detection or
                        // time-lapse on, so both go off for the photo and back
                        // after it, or on the next connection if the link drops
                        // first (#684).
                        try {
                            await withCapturePause(bleSession, bleDevice.id, () => bleSession.execute(() => commandRegistry.capture(1, 500)))
                            measured = true
                        } catch (captureError) {
                            logWarn('[Deployment] Light-check capture failed, using last known decision:', captureError)
                        }
                    }

                    try {
                        const opsAfter = await bleSession.execute(commandRegistry.getops)
                        if (opsAfter) {
                            ops = opsAfter
                            latestDeviceOps = opsAfter
                            // `measured`, not merely "did not fail". A timeout means
                            // the command was acknowledged and the reading never
                            // arrived, so op25 is exactly as stale as it was before;
                            // so is it when the fallback capture throws. Calling
                            // either a fresh reading is the bug this step was
                            // rewritten to stop telling.
                            freshReading = measured && opAt(ops, OP_PARAMETER.AE_FLASH_STATE) !== null
                        }
                    } catch (readError) {
                        logWarn('[Deployment] Could not re-read ops after the light check:', readError)
                    }
                } else if (!lightSensorRuns) {
                    log('[Deployment] No light check would run (op26 and op34 both off); not measuring')
                }

                // Pre-reset snapshot as the last resort: op25 persists across
                // sleep, so the last session's decision is still meaningful.
                if (opAt(ops, OP_PARAMETER.AE_FLASH_STATE) === null) ops = currentOps

                const flashState = opAt(ops, OP_PARAMETER.AE_FLASH_STATE)
                const checkInterval = opAt(ops, OP_PARAMETER.AE_CHECK_INTERVAL)
                const autoSwitch = opAt(ops, OP_PARAMETER.SLOT_SWITCH)

                if (flashState !== null) {
                    const dark = flashState === 1
                    const readingTag = freshReading
                        ? 'Light check'
                        : 'Light check (last recorded, not measured now)'
                    progress.addLog(`${readingTag}: ${dark ? 'DARK' : 'BRIGHT'}`)

                    const intervalKnown = checkInterval !== null
                    if (autoSwitch === 1) {
                        // The deployment's own `AI light` is passive and never
                        // switches, so the move waits for the camera's next
                        // check of its own: after a photo, or the op24 timer.
                        const wanted: CameraVariant = dark ? 'HM0360' : 'RP3'
                        const modeName = dark ? 'night mode (black & white, IR flash)' : 'day mode (colour, no flash)'
                        const within = intervalKnown && checkInterval! > 0 ? checkInterval! : DAY_NIGHT_CHECK_INTERVAL_MINUTES
                        progress.addLog(camera === wanted
                            ? `Auto day/night switching is ON. The camera is already in ${modeName}.`
                            : `Auto day/night switching is ON, so the camera moves to ${modeName} at its next light check, after a photo or within ${within} min.`)
                        progress.addLog(intervalKnown && checkInterval! > 0
                            ? `Light is re-checked after every photo and every ${checkInterval} min while asleep.`
                            : 'Light is re-checked after every photo.')
                    } else {
                        progress.addLog(camera === 'unknown'
                            ? 'Auto day/night switching is OFF: this deployment stays on the camera that is active now, which could not be read. Check it on the device screen.'
                            : `Auto day/night switching is OFF: this deployment stays on the ${CAMERA_VARIANT_LABELS[camera]} camera. Set the camera for the site on the device screen if it is the wrong one.`)
                    }
                } else {
                    progress.addLog(autoSwitch === 1
                        ? 'Light conditions unknown. Auto day/night switching is ON, so the device decides at its first check.'
                        : 'Light conditions unknown. Auto day/night switching is OFF, so this deployment keeps the camera that is active now.')
                }

                // #321: the flash and the camera are chosen in different places
                // and nothing compared them. An IR flash in front of the colour
                // camera is invisible to it (IR-cut filter), so the LED drains
                // the battery and the night frames are black. Reported, never
                // corrected by the app itself. With day/night switching on, the
                // colour camera by day under a light-sensor IR flash is the plan
                // working, not a mismatch: the camera moves to black & white at dusk.
                const flashVsCamera = checkFlashAgainstCamera(project, camera, autoSwitch === 1)
                if (flashVsCamera.kind === 'mismatch') {
                    const mark = flashVsCamera.severity === 'broken' ? '\u26a0\ufe0f' : '\u2139\ufe0f'
                    progress.addLog(`${mark} ${flashVsCamera.message}`)
                } else if (flashVsCamera.kind === 'unknown') {
                    progress.addLog('Could not read the active camera, so the flash and camera were not checked against each other.')
                }
            } catch (lightError) {
                logWarn('[Deployment] Light check failed (non-fatal):', lightError)
            }

            // 7d. Model verification: read back op14/15 and say LOUDLY whether
            // the NN is actually armed for this deployment. Guards the whole
            // class of silent-modelless starts (bench 21 Jul: sessions logged
            // 'motion detected' forever because resetOps had erased the model
            // after syncAiModel loaded it).
            try {
                // Reuse the table 7c already read back. It is taken after the
                // last `setop`, and everything issued since is a read: `slots`,
                // plus `AI light` on the deployments that need it, and when
                // that one runs 7c re-reads the table afterwards anyway. None
                // of them touch op14/op15. Asking the device for the same 37
                // values a second time cost about 300 ms of every deployment,
                // measured on the bench on 21 September 2026. When 7c came back
                // with nothing, read for ourselves rather than guess.
                const finalOps = latestDeviceOps
                    ?? (await bleSession?.execute(commandRegistry.getops))
                if (!finalOps) {
                    // A failed read must NOT masquerade as 'NO MODEL LOADED'
                    throw new Error('No operational parameters returned from device')
                }
                const modelId = parseInt(finalOps[OP_PARAMETER.MODEL_PROJECT] ?? '0', 10) || 0
                const modelVer = parseInt(finalOps[OP_PARAMETER.MODEL_VERSION] ?? '0', 10) || 0
                if (project.model_id && modelId !== 0) {
                    progress.addLog(`AI model active on device (ID ${modelId} v${modelVer})`)
                } else if (project.model_id && modelId === 0) {
                    progress.addLog('NO MODEL LOADED. The camera will capture on motion but nothing will be classified. Re-run the deployment or check the model sync log above.')
                } else {
                    progress.addLog('No on-device AI model for this project (motion-capture only)')
                }
            } catch (verifyError) {
                logWarn('[Deployment] Model verification read failed (non-fatal):', verifyError)
            }

            // Last: the camera's first check-in now, on this deployment, rather
            // than a whole period later when the LoRaWAN test joined it already.
            // With no DevEUI on the record the log says LoRaWAN is off instead (#619).
            if (project.lorawan_required && bleSession) {
                progress.addLog(lorawanOn ? describeLorawanCheckIn(await requestLorawanCheckIn(bleSession)) : LORAWAN_OFF_NO_DEVEUI)
            }

            progress.setFinishStep(FINISH_STEP_COMPLETE)
            progress.setFinishProgress(1.0)
            progress.setIsSuccess(true)
            progress.addLog('Deployment started successfully')
            progress.addLog('Transitioning to live monitor...')
            releaseFastInterval(linkId)

            // Straight to monitoring: the live monitor says the camera is
            // running, and a fixed 1.5 s pause here was the last of the wait
            progress.setIsFinishing(false)
            monitoring.setIsMonitoring(true)
            isStartDeploymentInProgress.current = false

        } catch (error) {
            logError('Deployment failed:', error)
            releaseFastInterval(linkId)
            progress.setIsFinishing(false)
            // Nothing else clears it: without this a stopped start left the button
            // spinning and the project picker locked until the screen was left
            setSubmitting(false)
            if (error instanceof FileTransferError && error.reason === 'BLE_FIRMWARE_TOO_OLD') {
                // Said as the page says it: no processors, and the one update for it (#529)
                Alert.alert('Update software', SOFTWARE_TOO_OLD_FOR_MODEL)
            } else {
                Alert.alert('Error', 'Failed to start deployment: ' + (error as any).message)
            }
            isStartDeploymentInProgress.current = false
        }
    }, [formState.cameraHeight, formState.flashBrightness, formState.notes, bleDevice, bleSession, project, user, deviceId, startConfigure, progress, monitoring, batteryLevel, device?.deviceEui, gpsLocation, locationName, sdCardStatus?.free, sdCardStatus?.total, aiProcessorFailed, initPayload?.deviceFirmwareVersion, initPayload?.himaxFirmwareVersion, initErrors.deviceHealth, deploymentPhotoPaths, sensitivityLabel, locationOrStartWithout, askPin])

    const handleFinishDismiss = useCallback(() => {
        progress.setIsFinishing(false)
        if (progress.isSuccess) {
            monitoring.setIsMonitoring(true)
        }
    }, [progress, monitoring])

    const [helpVisible, setHelpVisible] = useState(false)
    const [helpTitle, setHelpTitle] = useState('')
    const [helpContent, setHelpContent] = useState('')

    const showHelp = useCallback((title: string, content: string) => {
        setHelpTitle(title)
        setHelpContent(content)
        setHelpVisible(true)
    }, [])

    const handleDismissHelp = useCallback(() => {
        setHelpVisible(false)
    }, [])

    // Each check shows on its button while it is on the wire, for at least
    // MIN_CHECKING_MS: `battery` answers in under a quarter of a second, and a
    // re-check that lands on the same figure otherwise looks like a dead button.
    const MIN_CHECKING_MS = 600
    const [isCheckingBattery, setIsCheckingBattery] = useState(false)
    const [isCheckingSdCard, setIsCheckingSdCard] = useState(false)

    const handleBatteryCheck = useCallback(async () => {
        if (!bleDevice || !bleDevice.connected) return
        const started = Date.now()
        setIsCheckingBattery(true)
        try {
            const batteryLevelValue = await bleSession?.execute(commandRegistry.battery)
            if (batteryLevelValue) {
                setBatteryLevel(batteryLevelValue)
            }
        } catch (error) {
            logError('Battery check failed:', error)
            Alert.alert('Error', 'Failed to check battery level')
        } finally {
            await sleep(Math.max(0, MIN_CHECKING_MS - (Date.now() - started)))
            setIsCheckingBattery(false)
        }
    }, [bleDevice, bleSession])

    const handleSdCardCheck = useCallback(async () => {
        if (!bleDevice || !bleDevice.connected) return
        const started = Date.now()
        setIsCheckingSdCard(true)
        try {
            // SHADOW MODE: Try new architecture
            if (bleSession) {
                try {
                    const sdStatus = await checkSdCard(bleSession)
                    setSdCardStatus({ total: sdStatus.totalSpaceKb, free: sdStatus.freeSpaceKb })
                    return
                } catch (err: any) {
                    // Try to determine the exact cause from the self-test bits. The
                    // `AI info` that just failed woke the device, and the wake's
                    // broadcast is usually already in the cache; only ask if not.
                    try {
                        let bits: number | null = selfTestCache.getFresh(bleDevice.id, Date.now() - 10_000)?.bits ?? null
                        if (bits === null) {
                            const statusStr = await bleSession?.execute<string>(commandRegistry.selftest)
                            bits = parseSelfTestBits(statusStr)
                        }
                        // eslint-disable-next-line no-bitwise
                        if (bits !== null && (bits & (1 << SelfTestBit.AI_NO_SD_CARD))) {
                            Alert.alert('SD Card Missing or Unreadable', `${SD_CARD_UNREADABLE} ${SD_CARD_POWER_CYCLE_HINT}`, [{ text: 'OK' }])
                            setSdCardStatus(null)
                            return
                        }
                    } catch (selftestErr) {
                        logWarn('Selftest check failed during SD card error handling:', selftestErr)
                    }

                    throw err; // Re-throw if it was some other error (e.g. timeout)
                }
            }
        } catch (error) {
            logError('SD card check failed:', error)
            Alert.alert('Error', 'Failed to check SD card status')
        } finally {
            await sleep(Math.max(0, MIN_CHECKING_MS - (Date.now() - started)))
            setIsCheckingSdCard(false)
        }
    }, [bleSession]) // eslint-disable-line react-hooks/exhaustive-deps



    // Keep track of start time when deployment is created
    const [deploymentStartTime, setDeploymentStartTime] = useState<Date | null>(null)

    return {
        formState, submitting, project, availableProjects, startRefusalReason, sensitivityLabel,
        device, bleDevice, isInitializing, initProgress, initStep, initErrors, aiProcessorFailed,
        finishProgress: progress.finishProgress, finishStep: progress.finishStep,
        finishLogs: progress.finishLogs, isFinishing: progress.isFinishing,
        isStartSuccess: progress.isSuccess,
        isMonitoring: monitoring.isMonitoring,
        deploymentStartTime,
        handleMonitorDisconnect: monitoring.handleMonitorDisconnect,
        handleStopMonitoring: monitoring.handleStopMonitoring,
        isStoppingMonitoring: monitoring.isStoppingMonitoring,
        isNavigatingAway, handleImageCaptured, handleNotesChange, handleProjectChange,
        handleCameraHeightChange, handleFlashBrightnessChange, handleStartDeployment, handleFinishDismiss,
        // Deployment site photos
        deploymentPhotoPaths, handleAddDeploymentPhoto, handleRemoveDeploymentPhoto,
        helpVisible, helpTitle, helpContent, showHelp, handleDismissHelp,
        // Dropdown & Additional Location State
        locationName, setLocationName, availableLocations, isCustomLocation, setIsCustomLocation,
        // Advanced Settings Exports
        batteryLevel, sdCardStatus,
        handleBatteryCheck, handleSdCardCheck,
        isCheckingBattery, isCheckingSdCard,
        // Capture format (advanced), retired 21 September 2026, see the state above
        //   recordJpegOnly, setRecordJpegOnly,
        // DFU control
        isDfuInProgress,
        // The link dropped during setup, and reconnecting in place (#571)
        connectionLost, isReconnecting, reconnectFailed, handleReconnect,
        // The map that places the deployment when the fix is not good enough (#601)
        locationPrompt,
    }
}
