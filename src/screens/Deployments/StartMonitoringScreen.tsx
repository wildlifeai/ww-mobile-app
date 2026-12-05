import { useEffect, useCallback, useMemo, useRef } from 'react'
import { StyleSheet, View } from 'react-native'

import { useNavigation, useRoute, RouteProp, useIsFocused } from '@react-navigation/native'
import { WWScreenView } from '../../components/ui/WWScreenView'
import { WWButton } from '../../components/ui/WWButton'
import { RootStackParamList } from '../../navigation/types'
import { Text, Button, IconButton, TextInput, useTheme } from 'react-native-paper'
import { WWSelect } from '../../components/ui/WWSelect'
import { WWIcon } from '../../components/ui/WWIcon'
import { StatusInitializationHeader } from '../Devices/components/InitializationHeader'
import { NativeStackNavigationProp } from '@react-navigation/native-stack'
import { useGetAiModelsQuery } from '../../redux/api/projectsApi'

import { LoRaWANAction } from './components/LoRaWANAction'
import { CameraViewAction } from './components/CameraViewAction'
import { SitePhotoAction } from './components/SitePhotoAction'
import { MotionTestAction } from './components/MotionTestAction'
import { FieldBox } from '../../components/ui/FieldBox'
import { FieldGroup } from '../../components/ui/FieldGroup'
import { HelpDialog } from '../../components/ui/HelpDialog'
import { FinishProgressDialog } from '../Devices/components/FinishProgressDialog'
import { AdvancedSettingsSection } from './components/AdvancedSettingsSection'
import { DeploymentMonitorView } from './components/DeploymentMonitorView'
import { CameraDisconnectedBanner } from './components/CameraDisconnectedBanner'

import { useStartDeployment, cameraFirmwareFrom } from './hooks/useStartDeployment'
import { useFirmwareStatus } from '../Devices/hooks/useFirmwareStatus'
import { useSoftwareState } from './hooks/useSoftwareState'
import { useModelOnPhone } from '../../hooks/useOfflineFiles'
import { ExtendedPeripheral } from '../../redux/slices/devicesSlice'
import { resolveProjectFlash, shortFlashLabel } from '../../utils/projectFlash'
import { SD_CARD_POWER_CYCLE_HINT, SD_CARD_UNREADABLE, HM0360_POWER_CYCLE_HINT, NIGHT_SENSOR_WARNING } from '../../utils/deviceSelfTest'
import { shortBurstLabel } from '../../utils/projectBurst'
import { motionSensitivityLabel } from '../../utils/motionSensitivityLabel'


type StartMonitoringDetailsRouteProp = RouteProp<RootStackParamList, 'StartMonitoringDetailsStep'>;

/** The Project box's help */
const PROJECT_HELP = 'The project this deployment belongs to. Its settings go to the camera when monitoring starts, and the icons under it show them.'

export const StartMonitoringDetailsStep = () => {
    const theme = useTheme()
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>()
    const route = useRoute<StartMonitoringDetailsRouteProp>()

    const { projectId, deviceId, bleDeviceId, initPayload } = route.params || {}

    const isFirstFocus = useRef(true)
    const isFocused = useIsFocused()

    // Destructure everything from hook first
    const {
        formState, submitting, project, availableProjects, startRefusalReason, sensitivityLabel,
        device, bleDevice, isInitializing, initProgress, initStep, initErrors, aiProcessorFailed,
        canFormatSdCard, isFormattingSdCard, handleFormatSdCard,
        finishProgress, finishStep, finishLogs, isFinishing, isStartSuccess,
        handleImageCaptured,
        deploymentPhotoPaths, handleAddDeploymentPhoto, handleRemoveDeploymentPhoto,
        handleNotesChange, handleProjectChange,
        handleCameraHeightChange, handleStartDeployment, handleFinishDismiss,
        helpVisible, helpTitle, helpContent, showHelp, handleDismissHelp,
        // Dropdown & Additional Location State
        locationName, setLocationName, availableLocations, isCustomLocation, setIsCustomLocation,
        // Advanced Settings
        batteryLevel, sdCardStatus,
        handleBatteryCheck, handleSdCardCheck,
        isCheckingBattery, isCheckingSdCard,
        // recordJpegOnly, setRecordJpegOnly, retired 21 September 2026 (see useStartDeployment)
        isMonitoring, handleMonitorDisconnect, handleStopMonitoring, isStoppingMonitoring,
        deploymentStartTime,
        // DFU control
        isDfuInProgress,
        connectionLost, isReconnecting, reconnectFailed, handleReconnect,
    } = useStartDeployment({ deviceId, bleDeviceId, projectId, navigation, initPayload })
    const connectedCamera = bleDevice?.connected ? bleDevice : undefined

    useEffect(() => {
        const deviceName = device?.name || bleDevice?.name || 'Device'
        let title = deviceName
        if (isMonitoring) {
            title = `${deviceName} - Monitoring`
        }
        navigation.setOptions({ title })
    }, [device?.name, bleDevice?.name, navigation, isMonitoring])

    // Reset DFU flag when this screen regains focus (after returning from SoftwareUpdateScreen)
    useEffect(() => {
        const unsubscribe = navigation.addListener('focus', () => {
            if (isDfuInProgress.current) {
                isDfuInProgress.current = false
            }
        })
        return () => unsubscribe()
    }, [navigation, isDfuInProgress])

    const firmwareStatus = useFirmwareStatus({ 
        device: bleDevice as ExtendedPeripheral | undefined,
        initialBleVersion: initPayload?.deviceFirmwareVersion,
        initialHimaxVersion: initPayload?.himaxFirmwareVersion,
    })

    // Re-check firmware status when this screen regains focus
    // (e.g. after returning from SoftwareUpdateScreen with a successful update)
    useEffect(() => {
        if (isFocused && bleDevice?.connected) {
            if (isFirstFocus.current) {
                isFirstFocus.current = false
                return // Skip active BLE query on initial mount-focus
            }
            firmwareStatus.checkStatus()
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isFocused, bleDevice?.connected])

    // The camera's software in one word, and one update for all of it (#529)
    const software = useSoftwareState(firmwareStatus)
    const openSoftwareUpdate = () => {
        const id = bleDevice?.id || bleDeviceId
        if (!id) return
        // Suppress the disconnect alert while the camera restarts
        isDfuInProgress.current = true
        navigation.navigate('SoftwareUpdateScreen', { deviceId: id })
    }
    // A half-done update shows even with the AI processor not answering: across
    // Seeed PR #284 that is the state it leaves until it is finished (#527)
    const showSoftwareBanner = software === 'unfinished' || (software === 'available' && !aiProcessorFailed)

    const headerLeft = useCallback(() => (
        <IconButton
            icon="arrow-left"
            onPress={handleMonitorDisconnect}
        />
    ), [handleMonitorDisconnect])

    // Task 6: Override header back button when monitoring (like Engineer Console)
    useEffect(() => {
        navigation.setOptions({
            headerLeft: isMonitoring ? headerLeft : undefined,
        })
    }, [isMonitoring, navigation, headerLeft])

    const { data: aiModels } = useGetAiModelsQuery()
    const aiModelName = useMemo(() => {
        if (!project?.model_id || !aiModels) return null
        const model = aiModels.find(m => m.id === project.model_id)
        return model ? `${model.name} v${model.version}` : null
    }, [project?.model_id, aiModels])
    // Offline, a model the phone does not have stops the start unless the
    // camera already carries it (#333), so say which it is before the press
    const modelOnPhone = useModelOnPhone(project?.model_id)

    const hasCameraError = useMemo(() => {
        const warnings = initErrors.deviceHealth || []
        return warnings.some(w => w.includes('Camera Error') || w.includes('Camera system not enabled') || w.includes('Neural Network Error'))
    }, [initErrors.deviceHealth])

    // A night sensor that did not start usually needs a power cycle, not a cable (#477)
    const hasNightSensorError = useMemo(
        () => (initErrors.deviceHealth || []).includes(NIGHT_SENSOR_WARNING),
        [initErrors.deviceHealth],
    )

    // A missing card blocks on its own since #303, and the blocker below says
    // so instead of blaming the camera.
    const hasSdCardError = useMemo(() => {
        const warnings = initErrors.deviceHealth || []
        return warnings.some(w => /no sd card/i.test(w))
    }, [initErrors.deviceHealth])



    // Sanity Check: Ensure required params are present
    if (!deviceId) {
        return (
            <WWScreenView>
                <View style={styles.errorContainer}>
                    <Text variant="headlineMedium" style={styles.errorTitle}>Error</Text>
                    <Text variant="bodyLarge" style={styles.errorMessage}>
                        Missing Device ID. Unable to proceed with monitoring.
                    </Text>
                    <Button mode="contained" onPress={() => navigation.goBack()}>
                        <Text>Go Back</Text>
                    </Button>
                </View>
            </WWScreenView>
        )
    }

    if (isMonitoring) {
        return (
            <>
                <DeploymentMonitorView
                    device={bleDevice as any}
                    captureMethodId={project?.capture_method_id}
                    deploymentStartTime={deploymentStartTime}
                    onContinueMonitoring={handleMonitorDisconnect}
                    onStopMonitoring={handleStopMonitoring}
                    isStoppingMonitoring={isStoppingMonitoring}
                />
                <FinishProgressDialog
                    visible={isFinishing}
                    progress={finishProgress}
                    step={finishStep}
                    logs={finishLogs}
                    isComplete={!isStoppingMonitoring && finishProgress >= 1}
                    onDismiss={() => {}}
                    loadingTitle="Stopping Monitoring"
                    successTitle="Monitoring Stopped"
                    hideOkButton={true}
                />
            </>
        )
    }

    return (
        <WWScreenView style={styles.screenView}>
            <View style={styles.container}>
                {/* Initialization Header */}
                {(device || bleDevice) && (
                    <StatusInitializationHeader
                        isInitializing={isInitializing}
                        initProgress={initProgress}
                        initStep={initStep}
                        initErrors={initErrors}
                        theme={theme}
                        warningHintText="You can still start monitoring, but please report these errors."
                    />
                )}

                {/* The link dropped during setup: reconnect in place (#571) */}
                {connectionLost && (
                    <CameraDisconnectedBanner isReconnecting={isReconnecting} reconnectFailed={reconnectFailed} onReconnect={handleReconnect} />
                )}

                {/* AI Processor Failure, or no SD card: the critical blocker */}
                {aiProcessorFailed && (
                    <View style={{ backgroundColor: '#FFEBEE', marginBottom: 16, padding: 12, borderRadius: 8, borderWidth: 1, borderColor: '#EF5350' }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
                            <WWIcon source="alert-octagon" size={24} color="#C62828" />
                            <Text variant="titleSmall" style={{ color: '#C62828', marginLeft: 8, flex: 1, fontWeight: 'bold' }}>
                                {hasSdCardError ? 'SD Card Missing or Unreadable' : hasCameraError ? 'Critical AI Processor Error' : 'AI Processor Not Responding'}
                            </Text>
                        </View>
                        <Text variant="bodySmall" style={{ color: '#C62828', marginBottom: 8 }}>
                            {hasSdCardError
                                ? `${SD_CARD_UNREADABLE} Every image and setting a deployment writes goes to the card, so monitoring cannot start without one. ${SD_CARD_POWER_CYCLE_HINT}`
                                : hasCameraError
                                    ? `The AI processor has reported a critical camera or hardware error. Starting monitoring is blocked. ${hasNightSensorError ? HM0360_POWER_CYCLE_HINT : 'Please check the camera module connections or hardware configuration.'}`
                                    : 'The AI processor (camera module) did not wake up after multiple attempts. The device cannot start monitoring without it. Please go back and try reconnecting to the device.'}
                        </Text>
                        {/* A card the camera cannot mount may only need a format (#630) */}
                        {hasSdCardError && canFormatSdCard && (
                            <Button
                                mode="outlined"
                                textColor="#C62828"
                                icon="sd"
                                style={styles.formatSdCardButton}
                                loading={isFormattingSdCard}
                                disabled={isFormattingSdCard || !connectedCamera}
                                onPress={handleFormatSdCard}
                            >
                                {isFormattingSdCard ? 'Formatting SD card...' : 'Format SD card'}
                            </Button>
                        )}
                        <Button
                            mode="contained"
                            buttonColor="#C62828"
                            textColor="#FFFFFF"
                            icon="arrow-left"
                            disabled={isFormattingSdCard}
                            onPress={() => navigation.goBack()}
                        >
                            <Text style={{ color: '#FFFFFF' }}>Back to Scanner</Text>
                        </Button>
                    </View>
                )}

                {/* Software update banner: a title and one button (#529) */}
                {showSoftwareBanner && (
                    <View style={{ backgroundColor: '#FFF3E0', marginBottom: 16, padding: 12, borderRadius: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
                            <WWIcon source="alert-circle-outline" size={24} color="#E65100" />
                            <Text variant="titleSmall" style={{ color: '#E65100', marginLeft: 8, flex: 1 }}>
                                {software === 'unfinished' ? 'Software update not finished' : 'Software update available'}
                            </Text>
                        </View>
                        <Button
                            mode="contained"
                            buttonColor="#E65100"
                            textColor="#FFFFFF"
                            onPress={openSoftwareUpdate}
                        >
                            <Text style={{ color: '#FFFFFF' }}>Update software</Text>
                        </Button>
                    </View>
                )}

                {/* Project and its icons, one panel (26 October 2026 redesign) */}
                <FieldGroup>
                        <View style={styles.projectSelectContainer}>
                            <FieldBox title="Project" onHelp={() => showHelp('Project', PROJECT_HELP)}>
                            <WWSelect
                                value={project?.id || ''}
                                options={availableProjects.map((p) => ({ label: p.name, value: p.id }))}
                                onChange={handleProjectChange}
                                disabled={submitting || isInitializing}
                            />
                            </FieldBox>
                            {/* Why this account may not deploy into the chosen
                                project: a viewer, or no role in it (#450).
                                Start says it again on the press. */}
                            {startRefusalReason && (
                                <Text variant="labelSmall" style={[styles.startRefusal, { color: theme.colors.error }]}>
                                    {startRefusalReason}
                                </Text>
                            )}
                        </View>

                        {/* Feature icons row */}
                        <View style={styles.featureIconsRow}>
                            {project?.capture_method_id === 1 && (
                                <View style={styles.featureIcon}>
                                    <WWIcon source="motion-sensor" size={22} color={theme.colors.onSurfaceVariant} />
                                    <Text variant="labelSmall" style={styles.featureLabel}>
                                        {motionSensitivityLabel(sensitivityLabel) || 'Motion'}
                                    </Text>
                                </View>
                            )}
                            {project?.capture_method_id === 2 && (
                                <View style={styles.featureIcon}>
                                    <WWIcon source="timer-outline" size={22} color={theme.colors.onSurfaceVariant} />
                                    <Text variant="labelSmall" style={styles.featureLabel}>
                                        {project.timelapse_interval_seconds ? `${project.timelapse_interval_seconds}s` : 'Timelapse'}
                                    </Text>
                                </View>
                            )}
                            {project?.lorawan_required && (
                                <View style={styles.featureIcon}>
                                    <WWIcon source="access-point" size={22} color={theme.colors.onSurfaceVariant} />
                                    <Text variant="labelSmall" style={styles.featureLabel}>LoRaWAN</Text>
                                </View>
                            )}
                            {project?.record_gps_in_images && (
                                <View style={styles.featureIcon}>
                                    <WWIcon source="satellite-variant" size={22} color={theme.colors.onSurfaceVariant} />
                                    <Text variant="labelSmall" style={styles.featureLabel}>GPS</Text>
                                </View>
                            )}
                            {aiModelName && (
                                <View style={styles.featureIcon}>
                                    <WWIcon source="brain" size={22} color={theme.colors.onSurfaceVariant} />
                                    <Text variant="labelSmall" style={styles.featureLabel}>{aiModelName}</Text>
                                </View>
                            )}
                            {/* The flash the deployment will write (op13/op34): it also
                                decides whether motion frames get IR light at night. */}
                            {project && (
                            <View style={styles.featureIcon}>
                                <WWIcon
                                    source={resolveProjectFlash(project).mode === 'off' ? 'flash-off' : 'flash'}
                                    size={22}
                                    color={theme.colors.onSurfaceVariant}
                                />
                                <Text variant="labelSmall" style={styles.featureLabel}>{shortFlashLabel(project)}</Text>
                            </View>
                            )}
                            {/* Pictures per trigger, written as op5 (#317) */}
                            {project && (
                            <View style={styles.featureIcon}>
                                <WWIcon source="camera-burst" size={22} color={theme.colors.onSurfaceVariant} />
                                <Text variant="labelSmall" style={styles.featureLabel}>{shortBurstLabel(project)}</Text>
                            </View>
                            )}
                        </View>

                        {modelOnPhone && (
                            <Text
                                variant="labelSmall"
                                style={[styles.modelOnPhone, { color: modelOnPhone === 'ready' ? theme.colors.onSurfaceVariant : theme.colors.error }]}
                            >
                                {modelOnPhone === 'ready' ? 'Model ready on this phone' : 'Model not downloaded: connect to download'}
                            </Text>
                        )}

                </FieldGroup>

                {/* The camera tested in place: what it sees, what wakes it, and LoRaWAN */}
                <FieldGroup>
                {/* A camera that dropped the link gets no new tests until it is back (#571) */}
                <CameraViewAction device={connectedCamera} onImageCaptured={handleImageCaptured} onShowHelp={showHelp} />

                {/* Motion projects only: test the detector where the camera points */}
                <MotionTestAction device={connectedCamera} project={project} onShowHelp={showHelp} />

                {project?.lorawan_required ? <LoRaWANAction device={connectedCamera} deviceEui={device?.deviceEui} onShowHelp={showHelp} /> : null}
                </FieldGroup>

                {/* What the person records about the site */}
                <FieldGroup>
                <FieldBox title="Notes" onHelp={() => showHelp('Notes', 'Anything worth recording about this deployment: location details, bait used, weather, or what the camera is watching.')}>
                    <TextInput
                        value={formState.notes}
                        onChangeText={handleNotesChange}
                        mode="outlined"
                        multiline
                        numberOfLines={3}
                    />
                </FieldBox>

                {/* Site Photo: the phone's picture of the Watcher in place */}
                <SitePhotoAction
                    photoPaths={deploymentPhotoPaths}
                    onAddPhoto={handleAddDeploymentPhoto}
                    onRemovePhoto={handleRemoveDeploymentPhoto}
                    onShowHelp={showHelp}
                    disabled={submitting || isInitializing}
                />
                </FieldGroup>

                <AdvancedSettingsSection
                    cameraHeight={formState.cameraHeight}
                    onCameraHeightChange={handleCameraHeightChange}
                    locationName={locationName}
                    onLocationNameChange={setLocationName}
                    availableLocations={availableLocations}
                    isCustomLocation={isCustomLocation}
                    setIsCustomLocation={setIsCustomLocation}
                    batteryLevel={batteryLevel}
                    sdCardStatus={sdCardStatus}
                    handleBatteryCheck={handleBatteryCheck}
                    handleSdCardCheck={handleSdCardCheck}
                    isCheckingBattery={isCheckingBattery}
                    isCheckingSdCard={isCheckingSdCard}
                    isInitializing={isInitializing}
                    bleDeviceConnected={!!bleDevice?.connected}
                    onShowHelp={showHelp}
                    firmwareStatus={firmwareStatus}
                    softwareState={software}
                    onUpdateSoftware={openSoftwareUpdate}
                />

                <View style={styles.footer}>
                    <WWButton
                        mode="contained"
                        onPress={() => handleStartDeployment(cameraFirmwareFrom(firmwareStatus))}
                        loading={submitting}
                        disabled={aiProcessorFailed}
                        style={styles.deployButton}
                    >
                        <Text>Start Monitoring</Text>
                    </WWButton>
                </View>
            </View>

            <HelpDialog
                visible={helpVisible}
                title={helpTitle}
                content={helpContent}
                onDismiss={handleDismissHelp}
            />

            <FinishProgressDialog
                visible={isFinishing}
                progress={finishProgress}
                step={finishStep}
                logs={finishLogs}
                isComplete={isStartSuccess}
                onDismiss={handleFinishDismiss}
                loadingTitle="Starting Monitoring"
                successTitle="Monitoring Started"
                hideOkButton={true}
            />
        </WWScreenView>
    )
}

const styles = StyleSheet.create({
    screenView: {
        paddingTop: 0
    },
    formatSdCardButton: {
        borderColor: '#C62828',
        marginBottom: 8,
    },
    container: {
        flex: 1,
        gap: 16,
        // padding: 16 // Removed to avoid double padding with WWScreenView
    },
    footer: {
        marginTop: 24,
        marginBottom: 32
    },
    deployButton: {
        paddingVertical: 8
    },
    card: {
    },
    featureIconsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'center',
        gap: 16,
        marginTop: 4,
    },
    featureIcon: {
        alignItems: 'center',
        gap: 4,
    },
    featureLabel: {
        opacity: 0.7,
        textAlign: 'center',
    },
    modelOnPhone: {
        marginTop: 8,
        textAlign: 'center',
    },
    startRefusal: {
        marginTop: 8,
    },
    // Inside the Project panel, whose gap spaces it from the icons
    projectSelectContainer: {
        zIndex: 10,
    },
    errorContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 16
    },
    errorTitle: {
        marginBottom: 16
    },
    errorMessage: {
        marginBottom: 24,
        textAlign: 'center'
    },
    editButton: {
        marginTop: 12
    }
})
