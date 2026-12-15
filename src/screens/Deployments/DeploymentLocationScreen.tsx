/**
 * DeploymentLocationScreen: correct where a deployment is, on a map (#601).
 *
 * Opened from the deployment on the Device Summary, open or ended, by any
 * member of the project; a viewer is told why not. The pin starts on the
 * phone's fix; Save keeps the fix as it is, or the dragged point without
 * altitude or accuracy. The correction is written to the phone at once and
 * synced later, and, when the deployment is open, its camera connected and
 * the project records GPS, sent to the camera with `AI setgps`. A camera not
 * connected gets it at its next connection (ble/workflows/cameraGps.ts).
 */

import { useEffect, useState } from 'react'
import { Alert, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useNavigation, useRoute } from '@react-navigation/native'
import type { RouteProp } from '@react-navigation/native'

import type { Model } from '@nozbe/watermelondb'

import database from '../../database'
import Deployment from '../../database/models/Deployment'
import Device from '../../database/models/Device'
import Project from '../../database/models/Project'
import { WWButton } from '../../components/ui/WWButton'
import { WWScreenView } from '../../components/ui/WWScreenView'
import { PinMap, pinMapSpan } from '../../features/maps/components/PinMap'
import { useAppSelector } from '../../redux'
import { selectCurrentUser } from '../../redux/slices/authSlice'
import { createBleSession } from '../../ble/session/createBleSession'
import { sendCorrectedGps } from '../../ble/workflows/cameraGps'
import { DeploymentService } from '../../services/DeploymentService'
import { locationRefusal, personName } from '../../services/deploymentAccess'
import { changedByText, currentFix, fixMessage, isFarFromStored, MOVED_CAMERA_METRES } from '../../utils/deploymentLocation'
import { lastKnownPosition, MapPoint, pinnedLocation, StartLocation } from '../../utils/startLocation'
import { logError } from '../../utils/logger'
import { connectedPeripheralFor } from '../../services/cameraPeripheralMap'
import type { RootStackParamList } from '../../navigation/types'

interface Loaded {
    deployment: Deployment
    recordGpsInImages: boolean
    bluetoothId: string | null
    /** Why this account may not correct it, or null when it may */
    refusal: string | null
    changedBy: string | null
}

const findOrNull = async <T extends Model>(table: string, id: string | null | undefined): Promise<T | null> => {
    if (!id) return null
    try {
        return await database.get<T>(table).find(id)
    } catch {
        return null
    }
}

const storedPoint = (deployment: Deployment): MapPoint | null =>
    typeof deployment.latitude === 'number' && typeof deployment.longitude === 'number'
        ? { latitude: deployment.latitude, longitude: deployment.longitude }
        : null

export const DeploymentLocationScreen = () => {
    const { deploymentId } = useRoute<RouteProp<RootStackParamList, 'DeploymentLocation'>>().params
    const navigation = useNavigation()
    const { colors } = useTheme()
    const user = useAppSelector(selectCurrentUser)
    const devices = useAppSelector(state => state.devices)

    const [loaded, setLoaded] = useState<Loaded | null>(null)
    const [missing, setMissing] = useState(false)
    // undefined while the phone looks for its fix
    const [fix, setFix] = useState<StartLocation | null | undefined>(undefined)
    const [start, setStart] = useState<MapPoint | null>(null)
    const [pin, setPin] = useState<MapPoint | null>(null)
    const [moved, setMoved] = useState(false)
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        let mounted = true
        const load = async () => {
            const deployment = await findOrNull<Deployment>('deployments', deploymentId)
            if (!deployment) {
                if (mounted) setMissing(true)
                return
            }
            const [project, device, refusal] = await Promise.all([
                findOrNull<Project>('projects', deployment.projectId),
                findOrNull<Device>('devices', deployment.deviceId),
                locationRefusal(user?.id, deployment.projectId),
            ])
            const by = deployment.locationChangedBy
            const changedBy = !by ? null : by === user?.id ? 'you' : await personName(by)
            if (!mounted) return
            setLoaded({
                deployment,
                recordGpsInImages: !!project?.recordGpsInImages,
                bluetoothId: device?.bluetoothId ?? null,
                refusal,
                changedBy,
            })
            // A viewer is not asked for the phone's location
            if (refusal) return

            const found = await currentFix()
            const from = found ?? storedPoint(deployment) ?? await lastKnownPosition()
            if (!mounted) return
            setFix(found)
            setStart(from)
            setPin(from)
        }
        load().catch((error) => {
            logError('[DeploymentLocation] Failed to load:', error)
            if (mounted) setMissing(true)
        })
        return () => { mounted = false }
    }, [deploymentId, user?.id])

    const save = async () => {
        if (!loaded || !pin || !user?.id) return
        setSaving(true)
        try {
            const point = pinnedLocation(fix ?? null, pin, moved)
            const corrected = await DeploymentService.correctLocation(loaded.deployment.id, user.id, point)
            // On an iPhone the peripheral id is its own, not the row's
            // address, so the connected camera is found through its map (#685)
            const peripheral = await connectedPeripheralFor(devices, loaded.deployment.deviceId, loaded.bluetoothId)
            const session = peripheral?.connected ? createBleSession(peripheral) : null
            const sent = await sendCorrectedGps(session, corrected, loaded.recordGpsInImages)
            if (sent.outcome === 'failed') {
                Alert.alert(
                    'Location saved',
                    `The camera did not take the new location: ${sent.reason}. It gets it at its next connection.`,
                    [{ text: 'OK', onPress: () => navigation.goBack() }],
                )
                return
            }
            navigation.goBack()
        } catch (error) {
            logError('[DeploymentLocation] Save failed:', error)
            Alert.alert('Location not saved', error instanceof Error ? error.message : String(error))
            setSaving(false)
        }
    }

    const say = (message: string) => (
        <WWScreenView>
            <Text variant="bodyMedium" style={styles.centred}>{message}</Text>
        </WWScreenView>
    )

    if (missing) return say('This deployment is not on the phone.')
    if (!loaded) return say('Loading…')

    if (loaded.refusal) return say(loaded.refusal)
    if (fix === undefined) return say('Finding your location…')
    if (!start || !pin) return say('The phone has not found its location, and this deployment has none to start the map from. Try again outdoors.')

    const changed = changedByText(loaded.changedBy, loaded.deployment.locationChangedAt)
    const far = isFarFromStored(pin, storedPoint(loaded.deployment))
    return (
        // Not WWScreenView: its scroll view would take the map's gestures
        <SafeAreaView edges={['bottom', 'left', 'right']} style={[styles.screen, { backgroundColor: colors.background }]}>
            <Text variant="bodyMedium" style={styles.centred}>{fixMessage(fix)}</Text>
            {changed && <Text variant="bodySmall" style={[styles.centred, { color: colors.onSurfaceVariant }]}>{changed}</Text>}
            <View style={styles.map}>
                <PinMap
                    center={start}
                    span={pinMapSpan(fix?.accuracy)}
                    pin={pin}
                    pinTestID="deployment-location-pin"
                    onPinMoved={(point) => {
                        setPin(point)
                        setMoved(true)
                    }}
                />
            </View>
            {far && (
                <Text variant="bodyMedium" style={[styles.centred, { color: colors.error }]}>
                    {`The pin is more than ${MOVED_CAMERA_METRES} m from this deployment's location. If the camera was moved, end this deployment and start a new one.`}
                </Text>
            )}
            <WWButton mode="contained" onPress={save} loading={saving} disabled={saving || (!fix && !moved)}>
                Save
            </WWButton>
        </SafeAreaView>
    )
}

const styles = StyleSheet.create({
    screen: { flex: 1, padding: 16, gap: 12 },
    centred: { textAlign: 'center' },
    map: { flex: 1, borderRadius: 12, overflow: 'hidden' },
})
