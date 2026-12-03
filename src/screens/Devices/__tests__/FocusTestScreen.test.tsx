import { fireEvent, render, screen } from '@testing-library/react-native'

import { FocusTestScreen } from '../FocusTestScreen'
import { useFocusTest } from '../hooks/useFocusTest'
import type { FocusPhoto, FocusTestReport } from '../../../ble/workflows/focusTest'
import { FOCUS_POSITIONS } from '../../../utils/deviceCheck/lensSweep'

jest.mock('../hooks/useFocusTest', () => ({ useFocusTest: jest.fn() }))
jest.mock('@react-navigation/native', () => ({ useRoute: () => ({ params: { deviceId: 'dev-1' } }) }))
jest.mock('../../../redux', () => ({
    useAppSelector: (select: any) => select({ devices: { 'dev-1': { id: 'dev-1', name: 'WILD-DJZQ', connected: true } } }),
}))
jest.mock('../../../theme', () => ({
    useExtendedTheme: () => ({ colors: { error: 'red', primary: 'green', onSurfaceVariant: 'grey', background: 'white' }, spacing: 16 }),
}))
jest.mock('../../../components/ui/WWBleDisconnectedBanner', () => ({ WWBleDisconnectedBanner: () => null }))
// The preview draws what it is given while it is open
jest.mock('../../../components/ImagePreviewModal', () => {
    const React = require('react')
    const { View } = require('react-native')
    return {
        ImagePreviewModal: ({ visible, children }: any) => (visible ? React.createElement(View, { testID: 'preview' }, children) : null),
    }
})
jest.mock('react-native-paper', () => {
    const React = require('react')
    const RN = require('react-native')
    return {
        Text: ({ children, testID }: any) => React.createElement(RN.Text, { testID }, children),
        Button: ({ children, onPress, disabled, testID }: any) =>
            React.createElement(RN.Pressable, { onPress, disabled, testID }, React.createElement(RN.Text, null, children)),
        ActivityIndicator: () => null,
        ProgressBar: () => null,
    }
})

const photo = (position: number): FocusPhoto => ({ position, uri: `file:///cache/${position}.JPG`, bytes: 30000 + position })

const state = (over: Partial<ReturnType<typeof useFocusTest>> = {}) => {
    const value = {
        running: false, stopping: false, instruction: null, cameraStage: '', photos: [] as FocusPhoto[],
        report: null as FocusTestReport | null, start: jest.fn(), stop: jest.fn(), ...over,
    }
    ;(useFocusTest as jest.Mock).mockReturnValue(value)
    return value
}

describe('FocusTestScreen', () => {
    it('opens on a start button', async () => {
        const test = state()
        await render(<FocusTestScreen />)

        await fireEvent.press(screen.getByTestId('focus-test-start'))
        expect(test.start).toHaveBeenCalled()
    })

    it('shows the progress and the photos so far while it runs, with Stop', async () => {
        const test = state({ running: true, instruction: 'Lens at 464: transferring photo 4 of 10', photos: FOCUS_POSITIONS.slice(0, 3).map(photo) })
        await render(<FocusTestScreen />)

        expect(screen.getByTestId('focus-test-progress')).toHaveTextContent(`3 of ${FOCUS_POSITIONS.length} photos`)
        expect(screen.getByTestId('focus-test-current')).toHaveTextContent('Lens at 464: transferring photo 4 of 10')
        expect(screen.getByTestId(`focus-test-photo-${FOCUS_POSITIONS[2]}`)).toBeTruthy()
        await fireEvent.press(screen.getByTestId('focus-test-stop'))
        expect(test.stop).toHaveBeenCalled()
    })

    it('labels every photo with its lens code only, marks the sharpest and opens it full size', async () => {
        const photos = FOCUS_POSITIONS.map(photo)
        state({
            photos,
            report: { photos, verdict: { status: 'moved', sharpest: 464, ratio: 1.8, message: 'The lens moves. The sharpest photo is at 464.' }, stopped: null, notPutBack: null },
        })
        await render(<FocusTestScreen />)

        expect(screen.getByTestId('focus-test-verdict')).toHaveTextContent('The lens moves. The sharpest photo is at 464.')
        expect(screen.getByText('464, sharpest')).toBeTruthy()
        expect(screen.getByText('1023')).toBeTruthy()
        expect(screen.queryByText(/infinity/i)).toBeNull()
        expect(screen.queryByTestId('preview')).toBeNull()

        await fireEvent.press(screen.getByTestId('focus-test-photo-464'))
        expect(screen.getByTestId('focus-test-preview')).toHaveTextContent('Lens at 464, sharpest')
    })

    it('marks no photo when the lens is stuck', async () => {
        const photos = FOCUS_POSITIONS.map(photo)
        state({ photos, report: { photos, verdict: { status: 'stuck', ratio: 1.01, message: 'The lens did not move.' }, stopped: null, notPutBack: null } })
        await render(<FocusTestScreen />)

        expect(screen.getByTestId('focus-test-verdict')).toHaveTextContent('The lens did not move.')
        expect(screen.queryByText(/sharpest/)).toBeNull()
    })

    it('says why it stopped, and what it could not put back', async () => {
        state({ report: { photos: [], verdict: null, stopped: 'This unit has no colour camera.', notPutBack: 'Could not put back op10.' } })
        await render(<FocusTestScreen />)

        expect(screen.getByTestId('focus-test-verdict')).toHaveTextContent('This unit has no colour camera.')
        expect(screen.getByTestId('focus-test-not-put-back')).toHaveTextContent('Could not put back op10.')
        expect(screen.getByText('Run again')).toBeTruthy()
    })
})
