import { act, renderHook } from '@testing-library/react-native'

import { useCapturePreview } from '../useCapturePreview'
import { sleepState } from '../../ble/protocol/sleepState'
import { bleEventBus } from '../../ble/protocol/eventBus'
import { DeviceSignal } from '../../ble/protocol/deviceSignals'
import { changesNextWake } from '../../ble/protocol/runCommandPipeline'

jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../ble/protocol/connectionPriority', () => ({
    requestFastInterval: jest.fn(async () => {}),
    releaseFastInterval: jest.fn(),
}))
jest.mock('../../ble/session/keepAwake', () => ({ keepAwake: { holds: jest.fn(() => false) } }))

const mockSession = {
    getOps: jest.fn(),
    execute: jest.fn(),
    waitForSleep: jest.fn(async () => true),
}
jest.mock('../../ble/session/createBleSession', () => ({ createBleSession: () => mockSession }))

const DEVICE = { id: 'EA:0A', connected: true } as any

/** An op table as WILD-RKDD read it before Camera View on 15 December 2026, op8 set by the caller */
const opsWith = (op8: number) => {
    const ops = Array(37).fill('0')
    ops[8] = String(op8)
    ops[10] = '1'
    return ops
}

const signal = (s: string) =>
    bleEventBus.emitEvent({ type: 'DEVICE_SIGNAL', signal: s as any, deviceId: DEVICE.id, ts: Date.now() })

const capture = async () => {
    const { result } = await renderHook(() => useCapturePreview({ device: DEVICE, onError: jest.fn() }))
    await act(async () => { await result.current.startCapture() })
    return mockSession.execute.mock.calls.length
}

/**
 * Camera View took 14 s on the bench (15 December 2026): 4 s of it a wait for
 * sleep and a wake before the capture with nothing written, and 2.4 s a wait
 * for sleep between the capture and txfile on a camera already awake for 2 s
 * after each command. Each wait now runs only when it does something.
 */
describe('useCapturePreview waits', () => {
    beforeEach(() => {
        sleepState.clear()
        jest.clearAllMocks()
        mockSession.execute.mockImplementation(async () => 'B20C36B0.JPG')
    })

    it('captures in the same wake when nothing written is waiting for one', async () => {
        signal(DeviceSignal.SLEEP)
        signal(DeviceSignal.WAKE)
        mockSession.getOps.mockResolvedValue(opsWith(2000))
        await capture()
        expect(mockSession.waitForSleep).not.toHaveBeenCalled()
    })

    it('still waits before the capture when a write is owed a wake', async () => {
        signal(DeviceSignal.SLEEP)
        signal(DeviceSignal.WAKE)
        sleepState.noteWrite(DEVICE.id)
        mockSession.getOps.mockResolvedValue(opsWith(2000))
        await capture()
        expect(mockSession.waitForSleep).toHaveBeenCalled()
    })

    it('waits on a camera not yet seen to sleep and wake', async () => {
        mockSession.getOps.mockResolvedValue(opsWith(2000))
        await capture()
        expect(mockSession.waitForSleep).toHaveBeenCalledTimes(2)
    })

    it('still waits after the capture when the camera sleeps 1 s after it', async () => {
        signal(DeviceSignal.SLEEP)
        signal(DeviceSignal.WAKE)
        mockSession.getOps.mockResolvedValue(opsWith(1000))
        await capture()
        expect(mockSession.waitForSleep).toHaveBeenCalledTimes(1)
    })
})

describe('changesNextWake', () => {
    it.each(['AI setop 13 2', 'AI switchslot 1', 'AI loadmodel 7 1', 'AI erasemodel'])('counts %s as a write', (text) => {
        expect(changesNextWake(text)).toBe(true)
    })

    it.each(['AI getop -1', 'AI capture 1 500', 'AI txfile B20C36B0.JPG', 'AI setutc 2026-12-15T06:10:58Z', 'AI ver'])(
        'does not count %s', (text) => {
            expect(changesNextWake(text)).toBe(false)
        })
})
