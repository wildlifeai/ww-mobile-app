import { useState } from 'react'
import { View, StyleSheet, Image, Pressable, ScrollView } from 'react-native'
import { ActivityIndicator, Button, ProgressBar, Text } from 'react-native-paper'
import { useRoute } from '@react-navigation/native'
import { SafeAreaView } from 'react-native-safe-area-context'

import { useAppSelector } from '../../redux'
import { useExtendedTheme } from '../../theme'
import { WWBleDisconnectedBanner } from '../../components/ui/WWBleDisconnectedBanner'
import { ImagePreviewModal } from '../../components/ImagePreviewModal'
import { FocusPhoto, FocusTestReport } from '../../ble/workflows/focusTest'
import { FOCUS_POSITIONS } from '../../utils/deviceCheck/lensSweep'
import { useFocusTest } from './hooks/useFocusTest'

/** Readable on both themes; the theme has no warning colour of its own. */
const WARN_COLOUR = '#B26A00'

const label = (photo: FocusPhoto, sharpest: number | null) =>
    photo.position === sharpest ? `${photo.position}, sharpest` : String(photo.position)

/** The photos three to a row, each under its lens code; tap one to see it full size. */
const PhotoGrid = ({ photos, sharpest, onOpen }: { photos: FocusPhoto[]; sharpest: number | null; onOpen: (photo: FocusPhoto) => void }) => {
    const { colors } = useExtendedTheme()
    if (photos.length === 0) return null
    return (
        <View style={styles.grid}>
            {photos.map(photo => (
                <Pressable key={photo.position} style={styles.cell} onPress={() => onOpen(photo)} testID={`focus-test-photo-${photo.position}`}>
                    <Image
                        source={{ uri: photo.uri }}
                        style={[styles.image, photo.position === sharpest && [styles.sharpest, { borderColor: colors.primary }]]}
                        resizeMode="cover"
                    />
                    <Text variant="bodySmall" style={photo.position === sharpest ? { color: colors.primary } : undefined}>
                        {label(photo, sharpest)}
                    </Text>
                </Pressable>
            ))}
        </View>
    )
}

/** The verdict in one line, or why the test ended early. */
const Outcome = ({ report }: { report: FocusTestReport }) => {
    const { colors } = useExtendedTheme()
    const verdict = report.verdict
    const text = verdict?.message ?? report.stopped ?? ''
    const colour = verdict?.status === 'moved' ? colors.primary : verdict?.status === 'stuck' ? colors.error : WARN_COLOUR
    return (
        <View style={styles.gap}>
            <Text variant="titleMedium" style={{ color: colour }} testID="focus-test-verdict">{text}</Text>
            {report.notPutBack ? (
                <Text variant="bodyMedium" style={{ color: colors.error }} testID="focus-test-not-put-back">{report.notPutBack}</Text>
            ) : null}
        </View>
    )
}

/**
 * Focus Test: a photo from the colour camera at each focus lens position,
 * from the Engineer Console. A start button, then the photos as they arrive,
 * then whether the lens moved and which photo is sharpest. The sequence is in
 * `ble/workflows/focusTest.ts`; what it is for and how to read it is in
 * documentation/onboarding/04-ENGINEER-CONSOLE.md.
 */
export const FocusTestScreen = () => {
    const route = useRoute<any>()
    const deviceId: string | undefined = route.params?.deviceId
    const device = useAppSelector(state => state.devices[deviceId || ''])
    const connected = !!device?.connected
    const { colors } = useExtendedTheme()
    const test = useFocusTest({ device })
    const [preview, setPreview] = useState<FocusPhoto | null>(null)

    const total = FOCUS_POSITIONS.length
    const sharpest = test.report?.verdict?.status === 'moved' ? test.report.verdict.sharpest : null

    let body = (
        <View style={styles.centre}>
            <Button mode="contained" onPress={test.start} disabled={!connected} contentStyle={styles.tall} testID="focus-test-start">
                Start focus test
            </Button>
        </View>
    )
    if (test.running) {
        body = (
            <View style={styles.fill}>
                <ScrollView contentContainerStyle={styles.content}>
                    <View style={styles.gap}>
                        <Text variant="labelLarge" testID="focus-test-progress">{`${test.photos.length} of ${total} photos`}</Text>
                        <ProgressBar progress={test.photos.length / total} />
                    </View>
                    <View style={styles.working}>
                        <ActivityIndicator />
                        <View style={styles.workingText}>
                            <Text variant="bodyLarge" testID="focus-test-current">{test.instruction ?? ''}</Text>
                            {test.cameraStage ? (
                                <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }}>{test.cameraStage}</Text>
                            ) : null}
                        </View>
                    </View>
                    <PhotoGrid photos={test.photos} sharpest={null} onOpen={setPreview} />
                </ScrollView>
                <Button mode="outlined" onPress={test.stop} disabled={test.stopping} testID="focus-test-stop">
                    {test.stopping ? 'Stopping' : 'Stop'}
                </Button>
            </View>
        )
    } else if (test.report) {
        body = (
            <ScrollView contentContainerStyle={styles.content}>
                <Outcome report={test.report} />
                <Button mode="contained" onPress={test.start} disabled={!connected} testID="focus-test-start">
                    Run again
                </Button>
                <PhotoGrid photos={test.photos} sharpest={sharpest} onOpen={setPreview} />
            </ScrollView>
        )
    }

    return (
        <SafeAreaView style={[styles.container, { backgroundColor: colors.background }]} edges={['left', 'right', 'bottom']}>
            <WWBleDisconnectedBanner connected={connected} dfuInProgress={!!device?.dfuInProgress} />
            {body}
            <ImagePreviewModal visible={preview !== null} imageUri={preview?.uri ?? null} onDismiss={() => setPreview(null)}>
                {preview ? <Text variant="bodyMedium" testID="focus-test-preview">{`Lens at ${label(preview, sharpest)}`}</Text> : null}
            </ImagePreviewModal>
        </SafeAreaView>
    )
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
    },
    fill: {
        flex: 1,
        padding: 16,
    },
    centre: {
        flex: 1,
        justifyContent: 'center',
        padding: 16,
    },
    content: {
        padding: 16,
        gap: 16,
    },
    gap: {
        gap: 8,
    },
    working: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
    },
    workingText: {
        flex: 1,
    },
    tall: {
        paddingVertical: 8,
    },
    grid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        rowGap: 12,
        marginHorizontal: -4,
    },
    // Three to a row, small enough to see them all at once; a tap opens one full size.
    cell: {
        width: '33.33%',
        paddingHorizontal: 4,
        alignItems: 'center',
        gap: 4,
    },
    image: {
        width: '100%',
        aspectRatio: 4 / 3,
        borderRadius: 4,
    },
    sharpest: {
        borderWidth: 3,
    },
})
