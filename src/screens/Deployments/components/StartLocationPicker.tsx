import { useEffect, useState } from 'react'
import { Modal, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { SafeAreaView } from 'react-native-safe-area-context'

import { PinMap, pinMapSpan } from '../../../features/maps/components/PinMap'
import { WWButton } from '../../../components/ui/WWButton'
import { MapPoint, pinMessage, pinnedLocation, StartLocation } from '../../../utils/startLocation'

/** One open question to the operator: where the camera is (#601) */
export interface StartLocationPrompt {
    /** The phone's fix, or null when it has none */
    fix: StartLocation | null
    /** Where the pin starts: the fix, or the last known position */
    start: MapPoint
    /** The placed point, or null for Start without location */
    resolve: (location: StartLocation | null) => void
}

/**
 * Start Monitoring's map when the phone's fix is not good enough to place the
 * deployment: drag the pin to the camera, then Use this location. With no fix
 * at all, Start without location stays as on "No location".
 */
export const StartLocationPicker = ({ prompt }: { prompt: StartLocationPrompt | null }) => {
    const { colors } = useTheme()
    const [pin, setPin] = useState<MapPoint | null>(prompt?.start ?? null)
    const [moved, setMoved] = useState(false)

    useEffect(() => {
        setPin(prompt?.start ?? null)
        setMoved(false)
    }, [prompt])

    if (!prompt || !pin) return null

    return (
        // The start waits on this answer, so Back does not close it
        <Modal visible animationType="slide" onRequestClose={() => {}}>
            <SafeAreaView style={[styles.container, { backgroundColor: colors.background }]}>
                <Text variant="titleMedium" style={styles.title}>Where is the camera?</Text>
                <Text variant="bodyMedium" style={styles.message}>{pinMessage(prompt.fix)}</Text>
                <View style={styles.map}>
                    {/* The last known position, with no fix, opens further out */}
                    <PinMap
                        center={prompt.start}
                        span={pinMapSpan(prompt.fix?.accuracy)}
                        pin={pin}
                        pinTestID="start-location-pin"
                        onPinMoved={(point) => {
                            setPin(point)
                            setMoved(true)
                        }}
                    />
                </View>
                <View style={styles.actions}>
                    <WWButton mode="contained" onPress={() => prompt.resolve(pinnedLocation(prompt.fix, pin, moved))}>
                        Use this location
                    </WWButton>
                    {!prompt.fix && (
                        <WWButton mode="outlined" onPress={() => prompt.resolve(null)}>
                            Start without location
                        </WWButton>
                    )}
                </View>
            </SafeAreaView>
        </Modal>
    )
}

const styles = StyleSheet.create({
    container: { flex: 1, padding: 16, gap: 12 },
    title: { textAlign: 'center' },
    message: { textAlign: 'center' },
    map: { flex: 1, borderRadius: 12, overflow: 'hidden' },
    actions: { gap: 8 },
})
