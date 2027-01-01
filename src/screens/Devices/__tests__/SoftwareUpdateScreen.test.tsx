import { act, fireEvent, render, screen } from '@testing-library/react-native'

import {
    CHECK_NO_ANSWER, CHECK_SLOW, CHECK_STARTS_UPDATE, SOFTWARE_UP_TO_DATE, SoftwareUpdateScreen,
} from '../SoftwareUpdateScreen'

/** What Update software says while it reads the camera, and when it cannot */

const mockDevice = { current: { id: 'dev-1', name: 'WILD-AAAA', connected: true } }
jest.mock('@react-navigation/native', () => ({
    useRoute: () => ({ params: { deviceId: 'dev-1' } }),
    useNavigation: () => ({ goBack: jest.fn() }),
}))
jest.mock('../../../redux', () => ({
    useAppSelector: (select: any) => select({ devices: { 'dev-1': mockDevice.current } }),
}))
jest.mock('../../../theme', () => ({
    useExtendedTheme: () => ({ colors: { error: 'red', primary: 'green', onSurfaceVariant: '#ccc' }, spacing: 16 }),
}))
const mockConnect = jest.fn(async (..._args: any[]) => ({ connected: true }))
jest.mock('../../../hooks/useBle', () => ({ useBle: () => ({ connectDevice: mockConnect }) }))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const mockStart = jest.fn()
const mockCheckAgain = jest.fn()
const mockUpdate: { current: Record<string, unknown> } = { current: {} }
jest.mock('../hooks/useSoftwareUpdate', () => ({
    useSoftwareUpdate: () => ({
        check: 'read', plan: [], state: 'idle', progress: 0, target: 'himax', phase: 'idle', pairProgress: null,
        logs: [], transfer: null, errorMsg: null, batteryLevel: 80, isBatteryLow: false,
        start: mockStart, checkAgain: mockCheckAgain,
        ...mockUpdate.current,
    }),
}))

describe('SoftwareUpdateScreen', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockUpdate.current = {}
        mockDevice.current = { id: 'dev-1', name: 'WILD-AAAA', connected: true }
    })
    afterEach(() => { jest.useRealTimers() })

    it('says the update starts by itself, and after 10 s that it is still waiting', async () => {
        jest.useFakeTimers()
        mockUpdate.current = { check: 'checking' }
        await render(<SoftwareUpdateScreen />)
        expect(screen.getByText('Checking the camera…')).toBeTruthy()
        expect(screen.getByText(CHECK_STARTS_UPDATE)).toBeTruthy()
        expect(screen.queryByText(CHECK_SLOW)).toBeNull()

        await act(async () => { await jest.advanceTimersByTimeAsync(10000) })
        expect(screen.getByText(CHECK_SLOW)).toBeTruthy()
    })

    it('starts the update by itself once the camera is read', async () => {
        mockUpdate.current = { plan: ['ai'] }
        await render(<SoftwareUpdateScreen />)
        expect(mockStart).toHaveBeenCalledTimes(1)
    })

    it('offers Try again when the camera does not answer, and does not say up to date', async () => {
        mockUpdate.current = { check: 'no_answer' }
        await render(<SoftwareUpdateScreen />)
        expect(screen.getByText(CHECK_NO_ANSWER)).toBeTruthy()
        expect(screen.queryByText(SOFTWARE_UP_TO_DATE)).toBeNull()
        expect(mockStart).not.toHaveBeenCalled()

        await fireEvent.press(screen.getByText('Try again'))
        expect(mockCheckAgain).toHaveBeenCalledTimes(1)
    })

    it('offers Reconnect when the camera disconnected', async () => {
        mockDevice.current = { ...mockDevice.current, connected: false }
        mockUpdate.current = { check: 'disconnected' }
        await render(<SoftwareUpdateScreen />)
        expect(screen.queryByText('Checking the camera…')).toBeNull()
        expect(screen.getByText(/The check then starts again by itself/)).toBeTruthy()

        await fireEvent.press(screen.getByText('Reconnect'))
        expect(mockConnect).toHaveBeenCalledWith(expect.objectContaining({ id: 'dev-1', connected: false }), 20000)
    })
})
