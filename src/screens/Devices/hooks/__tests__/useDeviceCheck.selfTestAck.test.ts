import { act, renderHook } from '@testing-library/react-native'

import { useDeviceCheck } from '../useDeviceCheck'

/**
 * #589: the Device Check shows its results only once the check is over, so
 * that is when a bit 12 in the first step's self-test is acknowledged, in the
 * background. The step and the verdict stay as shown (Victor, 30 November 2026).
 */

const mockSent: string[] = []
let mockAckReply = 'Error bits = 0x0000'
let mockBleVersion = '00.30.64'
let mockSelfTestBits = 0x1000
/** How many acks had gone when the check finished */
let mockAcksDuringRun = -1
/** When set, the check runs until the test releases it */
let mockHold = false
let mockRelease: (() => void) | null = null

const mockSession = {
    execute: jest.fn(async (ctor: () => any) => {
        const ctx = ctor()
        mockSent.push(ctx.build())
        ctx.collect(mockAckReply)
        return ctx.parser()
    }),
}

jest.mock('../../../../hooks/useBleSession', () => ({
    useBleSession: (device?: { connected?: boolean }) => (device?.connected ? mockSession : null),
}))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: () => ({}) }))
jest.mock('../../../../hooks/useCameraSwitch', () => ({ useCameraSwitch: () => ({ switchTo: jest.fn() }) }))
jest.mock('../../../../utils/deviceCheck/reference', () => ({
    loadReference: jest.fn(async () => null),
    saveReference: jest.fn(async () => undefined),
}))
jest.mock('../../../../ble/workflows/deviceCheck', () => {
    const actual = jest.requireActual('../../../../ble/workflows/deviceCheck')
    return {
        ...actual,
        // The first step as the real check reports it, and nothing else
        runDeviceCheck: jest.fn(async (deps: any) => {
            deps.onStep('cameras', actual.describeSelfTest(mockSelfTestBits, 'RP3'))
            if (mockHold) await new Promise<void>(resolve => { mockRelease = resolve })
            mockAcksDuringRun = mockSent.length
            return { selfTestBits: mockSelfTestBits, bleVersion: mockBleVersion }
        }),
    }
})
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const DEVICE = { id: 'AA:BB:CC:DD:EE:FF', name: 'WILD-TEST', connected: true } as any

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

const runCheck = async (result: { current: ReturnType<typeof useDeviceCheck> }) => {
    await act(async () => { await result.current.start() })
    await flush()
}

beforeEach(() => {
    mockSent.length = 0
    mockAckReply = 'Error bits = 0x0000'
    mockBleVersion = '00.30.64'
    mockSelfTestBits = 0x1000
    mockAcksDuringRun = -1
    mockHold = false
    mockRelease = null
})

describe('Device Check acknowledges self-test bit 12 once the results show it (#589)', () => {
    it('sends nothing while the check runs, then once, and the warning stays in the results', async () => {
        const { result, rerender } = await renderHook(() => useDeviceCheck({ device: DEVICE }))
        await flush()
        expect(mockSent).toEqual([])

        await runCheck(result)
        await rerender({})
        await flush()

        expect(mockAcksDuringRun).toBe(0)
        expect(mockSent).toEqual(['selftest ack 1000'])
        // The verdict follows the steps, so it stays as shown too
        expect(result.current.steps.cameras).toEqual({ status: 'warn', summary: '0x1000: 📄 Settings file damaged.' })
    })

    it('acknowledges the reading of each run, and sends nothing while the second one runs', async () => {
        const { result } = await renderHook(() => useDeviceCheck({ device: DEVICE }))
        await runCheck(result)

        mockHold = true
        let second: Promise<void> = Promise.resolve()
        await act(async () => { second = result.current.start() })
        await flush()
        expect(result.current.running).toBe(true)
        expect(mockSent).toEqual(['selftest ack 1000'])

        mockRelease?.()
        await act(async () => { await second })
        await flush()
        expect(mockSent).toEqual(['selftest ack 1000', 'selftest ack 1000'])
    })

    it('counts Unrecognised as done, and the step stays as shown', async () => {
        mockAckReply = 'Unrecognised'
        const { result, rerender } = await renderHook(() => useDeviceCheck({ device: DEVICE }))
        await runCheck(result)
        await rerender({})
        await flush()

        expect(mockSent).toEqual(['selftest ack 1000'])
        expect(result.current.steps.cameras.status).toBe('warn')
    })

    it('sends nothing to BLE firmware 0.30.63', async () => {
        mockBleVersion = '00.30.63'
        const { result } = await renderHook(() => useDeviceCheck({ device: DEVICE }))
        await runCheck(result)

        expect(mockSent).toEqual([])
        expect(result.current.steps.cameras.status).toBe('warn')
    })

    it('sends nothing for a first step without bit 12', async () => {
        mockSelfTestBits = 0x0000
        const { result } = await renderHook(() => useDeviceCheck({ device: DEVICE }))
        await runCheck(result)

        expect(mockSent).toEqual([])
    })
})
