import { useCallback, useState } from 'react'
import { Alert } from 'react-native'
import { BleSession } from '../../../ble/session/createBleSession'
import { formatAndCheckSdCard } from '../../../ble/workflows/formatSdCard'
import { logError } from '../../../utils/logger'

/**
 * Start Monitoring's "Format SD card", offered when the camera cannot read its
 * card (#630). Asks first, since a format erases every photo on the card, then
 * formats and says whether the camera reads the card now. `onReadable` gets
 * the final self-test of the camera's next wake.
 */
export const useSdCardFormat = (
    session: BleSession | null,
    deviceId: string | undefined,
    onReadable: (bits: number) => void,
) => {
    const [isFormatting, setIsFormatting] = useState(false)

    const format = useCallback(async () => {
        if (!session || !deviceId) return
        setIsFormatting(true)
        try {
            const outcome = await formatAndCheckSdCard(session, deviceId)
            if (outcome.kind === 'readable') {
                onReadable(outcome.bits)
                Alert.alert('SD card formatted', 'The camera can read the card now.')
            } else if (outcome.kind === 'unreadable') {
                Alert.alert('SD card still unreadable', 'The card was formatted, but the camera still cannot read it. The card may be faulty: replace it.')
            } else {
                Alert.alert('SD card not formatted', 'The camera did not finish the format. Try again, and if it fails again, replace the card.')
            }
        } catch (error) {
            logError('[FormatSdCard] Lost the camera during the format:', error)
            Alert.alert('SD card not checked', 'The connection to the camera dropped. Reconnect to check the card.')
        } finally {
            setIsFormatting(false)
        }
    }, [session, deviceId, onReadable])

    const offerFormat = useCallback(() => {
        Alert.alert('Format SD card?', 'This erases every photo on the card.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Format', style: 'destructive', onPress: () => { format() } },
        ])
    }, [format])

    return { isFormatting, offerFormat }
}
