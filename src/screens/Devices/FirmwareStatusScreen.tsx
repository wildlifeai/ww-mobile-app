import { useEffect } from 'react'
import { View, StyleSheet, ScrollView, RefreshControl } from 'react-native'
import { Button, ActivityIndicator } from 'react-native-paper'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useRoute, useNavigation, useIsFocused } from '@react-navigation/native'

import { useExtendedTheme } from '../../theme'
import { useAppSelector } from '../../redux'
import { WWText } from '../../components/ui/WWText'
import { useFirmwareStatus, FirmwareComponentStatus } from './hooks/useFirmwareStatus'
import { bleUpdateWaits } from '../../utils/firmwareOrder'
import { BLE_WAITS_FOR_AI, friendlyVersion, missingFirmware, unfinishedLine } from '../../utils/firmwareWords'

interface FirmwareComponentCardProps {
    title: string
    status: FirmwareComponentStatus
    colors: any
    spacing: number
    isChecking: boolean
    isConnected: boolean
    /**
     * Bluetooth only: the AI processor has an update waiting, not yet half
     * done, so this card offers no update until it has run (#527)
     */
    waitsForAi?: boolean
    onUpdate: () => void
}

/** A known build, nothing newer and nothing unfinished: statusLine's "Up to date" */
const isUpToDate = (status: FirmwareComponentStatus): boolean =>
    !!status.currentVersion && status.currentVersion !== 'Unknown'
    && !status.unfinished && !status.isOutdated && !status.missingVariant

/**
 * "Up to date: 30 Sep build", or "23 Sep build, update available" (#344), or,
 * with one camera's build in the catalogue, "23 Sep build. The colour camera's
 * new firmware is not available yet" rather than either (#437), or "Update not
 * finished: 1 of 2 images installed" for an AI update that stopped part way (#374)
 */
const statusLine = (status: FirmwareComponentStatus): string => {
    const current = status.currentVersion && status.currentVersion !== 'Unknown'
        ? friendlyVersion(status.currentVersion)
        : null
    if (!status.currentVersion) return 'Checking…'
    if (status.unfinished) return unfinishedLine(status.unfinished.done, status.unfinished.total)
    if (status.isOutdated) return current ? `${current}, update available` : 'Update available'
    if (status.missingVariant) {
        return current ? `${current}. ${missingFirmware(status.missingVariant)}` : missingFirmware(status.missingVariant)
    }
    return current ? `Up to date: ${current}` : 'Version unknown'
}

/**
 * Up to date, the button is a quiet Reinstall rather than a green Update: the
 * update screen still flashes a build by hand, the same one or a chosen one (#575)
 */
const updateLabel = (status: FirmwareComponentStatus): string =>
    status.unfinished ? 'Finish update' : isUpToDate(status) ? 'Reinstall' : 'Update'

const FirmwareComponentCard = ({ title, status, colors, spacing, isChecking, isConnected, waitsForAi, onUpdate }: FirmwareComponentCardProps) => (
    <View style={[styles.card, { backgroundColor: colors.surfaceVariant, marginBottom: spacing }]}>
        <WWText variant="titleMedium" style={{ color: colors.onSurfaceVariant }}>
            {title}
        </WWText>
        <WWText variant="bodyMedium" style={{ color: status.isOutdated ? colors.error : colors.onSurfaceVariant }}>
            {statusLine(status)}
        </WWText>
        {waitsForAi && (
            <WWText variant="bodyMedium" style={{ color: colors.onSurfaceVariant }}>
                {BLE_WAITS_FOR_AI}
            </WWText>
        )}
        {!waitsForAi && (
            <Button
                mode={isUpToDate(status) ? 'outlined' : 'contained'}
                style={styles.marginTop12}
                onPress={onUpdate}
                disabled={!isConnected || isChecking}
            >
                <WWText>{updateLabel(status)}</WWText>
            </Button>
        )}
    </View>
)

export const FirmwareStatusScreen = () => {
    const route = useRoute<any>()
    const navigation = useNavigation<any>()
    const { colors, spacing } = useExtendedTheme()

    const deviceId = route.params?.deviceId
    const device = useAppSelector(state => state.devices[deviceId || ''])
    const isFocused = useIsFocused()

    const {
        isChecking,
        lastChecked,
        statuses,
        checkStatus,
        errorMsg,
    } = useFirmwareStatus({ device })

    // Automatically check firmware status when this screen is focused and device is connected
    useEffect(() => {
        if (isFocused && device?.connected) {
            checkStatus()
        }
    }, [isFocused, device?.connected, checkStatus])

    return (
        <SafeAreaView style={styles.container} edges={['left', 'right', 'bottom']}>
            <ScrollView 
                contentContainerStyle={[styles.content, { padding: spacing }]}
                refreshControl={
                    <RefreshControl refreshing={isChecking} onRefresh={checkStatus} tintColor={colors.primary} />
                }
            >
                {errorMsg && (
                    <View style={[styles.errorBanner, { marginBottom: spacing }]}>
                        <WWText style={styles.errorText}>⚠️ {errorMsg}</WWText>
                    </View>
                )}

                {/* The cards as soon as `ver` answers, the AI line "Checking…" until its own answer (#613) */}
                {!lastChecked && isChecking && !statuses.ble.currentVersion ? (
                    <ActivityIndicator animating size="large" color={colors.primary} style={styles.loadingSpinner} />
                ) : (
                    <>
                        <FirmwareComponentCard
                            title="Bluetooth"
                            status={statuses.ble}
                            colors={colors}
                            spacing={spacing}
                            isChecking={isChecking}
                            isConnected={!!device?.connected}
                            waitsForAi={bleUpdateWaits(statuses)}
                            onUpdate={() => navigation.navigate('FirmwareUpdateScreen', { deviceId, target: 'ble' }, { pop: true })}
                        />
                        
                        <FirmwareComponentCard
                            title="AI processor"
                            status={statuses.himax}
                            colors={colors}
                            spacing={spacing}
                            isChecking={isChecking}
                            isConnected={!!device?.connected}
                            onUpdate={() => navigation.navigate('FirmwareUpdateScreen', { deviceId, target: 'himax' }, { pop: true })}
                        />

                    </>
                )}

            </ScrollView>
        </SafeAreaView>
    )
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
    },
    content: {
        flexGrow: 1,
    },
    card: {
        padding: 16,
        borderRadius: 8,
    },
    errorBanner: {
        backgroundColor: '#BF360C',
        padding: 12,
        borderRadius: 8,
    },
    marginTop12: {
        marginTop: 12,
    },
    errorText: {
        color: '#FFF3E0',
    },
    loadingSpinner: {
        marginTop: 40,
    },
})
