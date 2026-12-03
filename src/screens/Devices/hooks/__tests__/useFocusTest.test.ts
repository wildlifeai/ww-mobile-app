import { act, renderHook } from '@testing-library/react-native'

import { useFocusTest } from '../useFocusTest'
import type { FocusTestDeps, FocusTestReport } from '../../../../ble/workflows/focusTest'

/**
 * The hook only carries the test's state; the sequence and the put-back are
 * `runFocusTest`'s, tested in `ble/workflows/__tests__/focusTest.test.ts`.
 * Here: Stop and leaving the screen reach the running test, as on the Device
 * Check, and the photos and the report reach the screen.
 */

let mockDeps: FocusTestDeps | null = null
let mockFinish: ((report: FocusTestReport) => void) | null = null

jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: () => ({}) }))
jest.mock('../../../../hooks/useCameraSwitch', () => ({ useCameraSwitch: () => ({ switchTo: jest.fn(async () => true) }) }))
jest.mock('../../../../ble/workflows/focusTest', () => ({
    runFocusTest: jest.fn((deps: FocusTestDeps) => new Promise<FocusTestReport>(resolve => {
        mockDeps = deps
        mockFinish = resolve
    })),
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const DEVICE = { id: 'AA:BB:CC:DD:EE:FF', name: 'WILD-TEST', connected: true } as any

const REPORT: FocusTestReport = {
    photos: [{ position: 256, uri: 'file:///cache/A.JPG', bytes: 30000 }],
    verdict: { status: 'moved', sharpest: 256, ratio: 1.5, message: 'The lens moves. The sharpest photo is at 256.' },
    stopped: null,
    notPutBack: null,
}

beforeEach(() => {
    mockDeps = null
    mockFinish = null
})

describe('useFocusTest', () => {
    it('shows each photo as it arrives, then the report', async () => {
        const { result } = await renderHook(() => useFocusTest({ device: DEVICE }))
        await act(async () => { result.current.start() })
        expect(result.current.running).toBe(true)

        await act(async () => {
            mockDeps!.instruct('Lens at 256: taking photo 1 of 10')
            mockDeps!.onPhoto(REPORT.photos[0])
        })
        expect(result.current.instruction).toBe('Lens at 256: taking photo 1 of 10')
        expect(result.current.photos).toEqual(REPORT.photos)

        await act(async () => { mockFinish!(REPORT) })
        expect(result.current.running).toBe(false)
        expect(result.current.report).toEqual(REPORT)
        expect(result.current.instruction).toBeNull()
    })

    it('Stop asks the running test to stop, which then puts the camera back', async () => {
        const { result } = await renderHook(() => useFocusTest({ device: DEVICE }))
        await act(async () => { result.current.start() })
        expect(mockDeps!.cancelled()).toBe(false)

        await act(async () => { result.current.stop() })
        expect(mockDeps!.cancelled()).toBe(true)
        expect(result.current.stopping).toBe(true)
        // Still running: the test ends on its own, once the camera is back.
        expect(result.current.running).toBe(true)

        await act(async () => { mockFinish!({ ...REPORT, verdict: null, stopped: 'Stopped after 1 of 10 photos.' }) })
        expect(result.current.running).toBe(false)
        expect(result.current.stopping).toBe(false)
        expect(result.current.report?.stopped).toBe('Stopped after 1 of 10 photos.')
    })

    it('leaving the screen stops the test before its next photo', async () => {
        const { result, unmount } = await renderHook(() => useFocusTest({ device: DEVICE }))
        await act(async () => { result.current.start() })

        await unmount()
        expect(mockDeps!.cancelled()).toBe(true)
        // What the test still reports on its way out goes nowhere.
        mockDeps!.instruct('Putting the camera back as it was')
        mockDeps!.onPhoto(REPORT.photos[0])
        mockFinish!(REPORT)
    })

    it('does not start without a connected device', async () => {
        const { result } = await renderHook(() => useFocusTest({ device: { ...DEVICE, connected: false } }))
        await act(async () => { await result.current.start() })
        expect(mockDeps).toBeNull()
        expect(result.current.running).toBe(false)
    })
})
