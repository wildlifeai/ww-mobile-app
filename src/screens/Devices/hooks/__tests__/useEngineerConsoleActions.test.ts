import { renderHook, act } from '@testing-library/react-native'
import { BackHandler } from 'react-native'

import { useEngineerConsoleActions } from '../useEngineerConsoleActions'
import { useBle } from '../../../../hooks/useBle'
import { CommandNames } from '../../../../ble/types'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { formatSdCard } from '../../../../ble/workflows/formatSdCard'

const mockSession = { execute: jest.fn() }
jest.mock('../../../../hooks/useBle')
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn(() => mockSession) }))
jest.mock('../../../../ble/workflows/formatSdCard', () => ({ formatSdCard: jest.fn() }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const device = { id: 'dev-1', name: 'WILD-TEST', connected: true } as any

const mount = async () => {
    const writeRaw = jest.fn(async () => {})
    ;(useBle as jest.Mock).mockReturnValue({ writeRaw, disconnectDevice: jest.fn(), connectDevice: jest.fn() })
    const dispatch = jest.fn()
    const { result } = await renderHook(() => useEngineerConsoleActions({
        device,
        consoleState: { inputText: '' },
        dispatch,
        navigation: { navigate: jest.fn() },
    }))
    return { result, writeRaw, dispatch }
}

// #300: a command that takes values is never sent without them.
describe('useEngineerConsoleActions.onRunHelpCommand', () => {
    beforeEach(() => jest.clearAllMocks())

    it('does not send setop without its index and value', async () => {
        const { result, writeRaw, dispatch } = await mount()

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.setop, ['11']) })

        expect(writeRaw).not.toHaveBeenCalled()
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
            type: 'APPEND_HISTORY',
            payload: expect.objectContaining({ type: 'error' }),
        }))
    })

    it('sends the values it was given', async () => {
        const { result, writeRaw } = await mount()

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.getop, ['17']) })
        await act(async () => { await result.current.onRunHelpCommand(CommandNames.setop, ['11', '1000']) })

        expect(writeRaw).toHaveBeenNthCalledWith(1, device, 'AI getop 17')
        expect(writeRaw).toHaveBeenNthCalledWith(2, device, 'AI setop 11 1000')
    })

    it('still sends a command that takes no values at once', async () => {
        const { result, writeRaw } = await mount()

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.getop_all) })

        expect(writeRaw).toHaveBeenCalledWith(device, 'AI getop -1')
    })

    it('takes one photo with one capture and nothing else', async () => {
        const { result, writeRaw } = await mount()

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.capture_one) })

        expect(writeRaw).toHaveBeenCalledTimes(1)
        expect(writeRaw).toHaveBeenCalledWith(device, 'AI capture 1 500')
    })
})

// The firmware formats only on a second `format` before the Himax sleeps, about
// a second after the first; two taps on Run could not land in that window. Run
// sends both through `formatSdCard`, the same as Start Monitoring's offer (#630),
// whose replay test (benchReplay/formatSdCard.test.ts) covers the camera's side.
describe('useEngineerConsoleActions format', () => {
    beforeEach(() => jest.clearAllMocks())

    it('formats through formatSdCard on a session for the device, not the raw line', async () => {
        const { result, writeRaw, dispatch } = await mount()
        ;(formatSdCard as jest.Mock).mockResolvedValueOnce(undefined)

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.format) })

        expect(createBleSession).toHaveBeenCalledWith(device)
        expect(formatSdCard).toHaveBeenCalledWith(mockSession)
        expect(writeRaw).not.toHaveBeenCalled()
        expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ type: 'error' }) }))
    })

    it('says so when the camera does not confirm the format', async () => {
        const { result, dispatch } = await mount()
        ;(formatSdCard as jest.Mock).mockRejectedValueOnce(new Error('format failed: the camera went to sleep without confirming the format'))

        await act(async () => { await result.current.onRunHelpCommand(CommandNames.format) })

        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
            type: 'APPEND_HISTORY',
            payload: expect.objectContaining({ type: 'error', content: expect.stringMatching(/not confirmed.*went to sleep/) }),
        }))
    })
})

// #562: a flow opened from the console sits above it with the console still
// mounted; the system back there goes back to the console, connected.
describe('useEngineerConsoleActions system back', () => {
    let onBack: (() => boolean | null | undefined) | undefined

    beforeEach(() => {
        jest.clearAllMocks()
        onBack = undefined
        jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((_event: string, handler: () => boolean) => {
            onBack = handler
            return { remove: jest.fn() }
        }) as any)
    })

    const mountWith = async (focused: boolean) => {
        const disconnectDevice = jest.fn(async () => {})
        ;(useBle as jest.Mock).mockReturnValue({ writeRaw: jest.fn(), disconnectDevice, connectDevice: jest.fn() })
        const navigation = { navigate: jest.fn(), isFocused: jest.fn(() => focused) }
        await renderHook(() => useEngineerConsoleActions({ device, consoleState: { inputText: '' }, dispatch: jest.fn(), navigation }))
        return { disconnectDevice, navigation }
    }

    it('leaves the back to the flow screen on top, and stays connected', async () => {
        const { disconnectDevice, navigation } = await mountWith(false)

        let handled: boolean | null | undefined
        await act(async () => { handled = onBack?.() })

        expect(handled).toBe(false)
        expect(disconnectDevice).not.toHaveBeenCalled()
        expect(navigation.navigate).not.toHaveBeenCalled()
    })

    it('still disconnects and goes home on the console itself', async () => {
        const { disconnectDevice, navigation } = await mountWith(true)

        let handled: boolean | null | undefined
        await act(async () => { handled = onBack?.() })

        expect(handled).toBe(true)
        expect(disconnectDevice).toHaveBeenCalledWith(device)
        expect(navigation.navigate).toHaveBeenCalledWith('Home', { initialTab: 'devices' })
    })
})
