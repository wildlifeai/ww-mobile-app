import { act, renderHook } from '@testing-library/react-native'

import { useDeviceCheck } from '../useDeviceCheck'

/**
 * #654: when the check stops on "AI processor not responding", Restart camera
 * does what the advice says. The BLE processor's `reset`, answered "Device
 * will reset after disconnecting.", then the disconnect it waits for. Connect
 * is the Engineer Console's own, once the operator has pressed the middle
 * button.
 */

/** Commands and BLE actions in the order they happened */
const mockTimeline: string[] = []
let mockAiNotAnswering = true

const mockSession = {
    execute: jest.fn(async (ctor: () => any) => {
        const ctx = ctor()
        mockTimeline.push(ctx.build())
        ctx.collect('Device will reset after disconnecting.')
        return ctx.getResult()
    }),
}
const mockDisconnect = jest.fn(async () => { mockTimeline.push('(disconnect)') })
const mockConnect = jest.fn(async (device: any) => {
    mockTimeline.push('(connect)')
    return { ...device, connected: true }
})

jest.mock('../../../../providers/BleEngineProvider', () => ({
    useBleActions: () => ({ connectDevice: mockConnect, disconnectDevice: mockDisconnect }),
}))
jest.mock('../../../../hooks/useBleSession', () => ({ useBleSession: () => null }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: () => mockSession }))
jest.mock('../../../../hooks/useCameraSwitch', () => ({ useCameraSwitch: () => ({ switchTo: jest.fn() }) }))
jest.mock('../../../../utils/deviceCheck/reference', () => ({
    loadReference: jest.fn(async () => null),
    saveReference: jest.fn(async () => undefined),
}))
jest.mock('../../../../ble/workflows/deviceCheck', () => {
    const actual = jest.requireActual('../../../../ble/workflows/deviceCheck')
    return {
        ...actual,
        runDeviceCheck: jest.fn(async () => ({ selfTestBits: null, bleVersion: null, aiNotAnswering: mockAiNotAnswering })),
    }
})
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const CONNECTED = { id: 'AA:BB:CC:DD:EE:FF', name: 'WILD-TEST', connected: true } as any

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

beforeEach(() => {
    mockTimeline.length = 0
    mockAiNotAnswering = true
    jest.clearAllMocks()
})

describe('Device Check offers Restart camera when the AI processor is not answering (#654)', () => {
    it('sends reset, then disconnects, and offers it no more', async () => {
        const { result } = await renderHook(() => useDeviceCheck({ device: CONNECTED }))
        await act(async () => { await result.current.start() })
        await flush()
        expect(result.current.offerRestart).toBe(true)

        await act(async () => { await result.current.restartCamera() })

        expect(mockTimeline).toEqual(['reset', '(disconnect)'])
        expect(mockDisconnect).toHaveBeenCalledWith(CONNECTED)
        expect(result.current.offerRestart).toBe(false)
    })

    it('is not offered after a check that did not stop on it', async () => {
        mockAiNotAnswering = false
        const { result } = await renderHook(() => useDeviceCheck({ device: CONNECTED }))
        await act(async () => { await result.current.start() })
        await flush()

        expect(result.current.offerRestart).toBe(false)
        expect(mockTimeline).toEqual([])
    })

    it("connects with the console's connectDevice once the camera is disconnected", async () => {
        const disconnected = { ...CONNECTED, connected: false }
        const { result } = await renderHook(() => useDeviceCheck({ device: disconnected }))

        await act(async () => { await result.current.connect() })

        expect(mockConnect).toHaveBeenCalledWith(disconnected)
        expect(mockTimeline).toEqual(['(connect)'])
        expect(result.current.connecting).toBe(false)
    })
})
