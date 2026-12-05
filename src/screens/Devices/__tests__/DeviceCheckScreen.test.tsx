import { fireEvent, render, screen } from '@testing-library/react-native'

import { DeviceCheckScreen } from '../DeviceCheckScreen'
import { useDeviceCheck } from '../hooks/useDeviceCheck'
import { AI_NOT_ANSWERING_CHECK, CHECK_STEPS } from '../../../ble/workflows/deviceCheck'

let mockConnected = true

jest.mock('../hooks/useDeviceCheck', () => ({ useDeviceCheck: jest.fn() }))
jest.mock('@react-navigation/native', () => ({ useRoute: () => ({ params: { deviceId: 'dev-1' } }) }))
jest.mock('../../../redux', () => ({
    useAppSelector: (select: any) => select({ devices: { 'dev-1': { id: 'dev-1', name: 'WILD-RKDD', connected: mockConnected } } }),
}))
jest.mock('../../../theme', () => ({
    useExtendedTheme: () => ({ colors: { error: 'red', primary: 'green', onSurfaceVariant: 'grey', outline: 'grey', outlineVariant: 'grey', background: 'white' } }),
}))
jest.mock('../../../components/ui/WWBleDisconnectedBanner', () => ({ WWBleDisconnectedBanner: () => null }))
jest.mock('react-native-paper', () => {
    const React = require('react')
    const RN = require('react-native')
    return {
        Text: ({ children, testID }: any) => React.createElement(RN.Text, { testID }, children),
        Button: ({ children, onPress, disabled, testID }: any) =>
            React.createElement(RN.Pressable, { onPress, disabled, testID, accessibilityState: { disabled: !!disabled } }, React.createElement(RN.Text, null, children)),
        ActivityIndicator: () => null,
        ProgressBar: () => null,
        Icon: () => null,
        Card: Object.assign(({ children }: any) => children, { Content: ({ children }: any) => children }),
    }
})

/** The results of a check that stopped on "AI processor not responding" in its first step */
const stoppedOnAi = (over: Record<string, unknown> = {}) => {
    const steps = Object.fromEntries(CHECK_STEPS.map(({ id }, i) => [id, i === 0
        ? { status: 'fail', summary: AI_NOT_ANSWERING_CHECK }
        : { status: 'skipped', summary: 'Skipped.' }]))
    const value = {
        steps, running: false, finished: true, verdict: 'fail', instruction: null, question: null, answer: jest.fn(),
        notice: null, dismissNotice: jest.fn(), photos: {}, lens: null, reference: null, saveAsReference: jest.fn(),
        cameraStage: '', start: jest.fn(), stop: jest.fn(),
        offerRestart: true, restartCamera: jest.fn(), restarting: false, connect: jest.fn(), connecting: false,
        ...over,
    }
    ;(useDeviceCheck as jest.Mock).mockReturnValue(value)
    return value
}

beforeEach(() => { mockConnected = true })

describe('DeviceCheckScreen, Restart camera (#654)', () => {
    it('offers Restart camera beside the advice, and the button restarts the camera', async () => {
        const check = stoppedOnAi()
        await render(<DeviceCheckScreen />)

        expect(screen.getByText(AI_NOT_ANSWERING_CHECK)).toBeTruthy()
        expect(screen.getAllByText('Skipped.')).toHaveLength(CHECK_STEPS.length - 1)
        await fireEvent.press(screen.getByTestId('device-check-restart'))
        expect(check.restartCamera).toHaveBeenCalled()
    })

    it('asks for the middle button once disconnected, and Run again waits for Connect', async () => {
        mockConnected = false
        const check = stoppedOnAi({ offerRestart: false })
        await render(<DeviceCheckScreen />)

        expect(screen.queryByTestId('device-check-restart')).toBeNull()
        expect(screen.getByText("Press the camera's middle button, then tap Connect.")).toBeTruthy()
        await fireEvent.press(screen.getByTestId('device-check-connect'))
        expect(check.connect).toHaveBeenCalled()
        expect(screen.getByTestId('device-check-start')).toBeDisabled()
    })

    it('offers no restart after a check that did not stop on the AI processor', async () => {
        stoppedOnAi({ offerRestart: false })
        await render(<DeviceCheckScreen />)

        expect(screen.queryByTestId('device-check-restart')).toBeNull()
        expect(screen.queryByTestId('device-check-connect')).toBeNull()
        expect(screen.getByTestId('device-check-start')).toBeEnabled()
    })
})
