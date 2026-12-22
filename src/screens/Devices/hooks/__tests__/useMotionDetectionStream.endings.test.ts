import { act, renderHook } from '@testing-library/react-native'

import { useMotionDetectionStream } from '../useMotionDetectionStream'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { keepAwake } from '../../../../ble/session/keepAwake'
import { flashHold } from '../../../../ble/session/flashHold'
import { bleEventBus } from '../../../../ble/protocol/eventBus'
import { OP_PARAMETER } from '../../../../hooks/useDeviceSettings'

jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../ble/session/keepAwake', () => ({ keepAwake: { acquire: jest.fn(), release: jest.fn() } }))
jest.mock('../../../../ble/session/flashHold', () => ({ flashHold: { acquire: jest.fn(), release: jest.fn(), restorePending: jest.fn() } }))
jest.mock('../../../../ble/protocol/bleTransportController', () => ({ bleTransport: { clearAll: jest.fn() } }))

/**
 * How a motion test ends, from the 18 December 2026 bench (#704, #706): only
 * its own "Captured N" ends it, a new test waits for the last one's clean-up,
 * and the answer shows from the first frame that would wake the camera.
 */
describe('useMotionDetectionStream endings', () => {
    const device = { id: 'CC:DD', connected: true } as any
    let lines: string[]
    let holdCleanUp: Promise<void> | null

    const emit = (line: string) =>
        bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId: device.id })

    const settle = async () => {
        for (let i = 0; i < 100; i++) await Promise.resolve()
    }

    /** One frame: the count line, then its 32 grid bytes */
    const frame = (blocks: number) => {
        emit(`HM0360 motion in ${blocks} blocks:`)
        emit(Array.from({ length: 32 }, (_, i) => (i === 0 && blocks > 0 ? '01' : '00')).join(' '))
    }

    beforeEach(() => {
        lines = []
        holdCleanUp = null
        ;(keepAwake.acquire as jest.Mock).mockResolvedValue(true)
        ;(keepAwake.release as jest.Mock).mockImplementation(() => holdCleanUp ?? Promise.resolve())
        ;(flashHold.release as jest.Mock).mockResolvedValue(undefined)
        ;(flashHold.restorePending as jest.Mock).mockResolvedValue(undefined)
        ;(createBleSession as jest.Mock).mockImplementation(() => ({
            execute: jest.fn(async (build: any) => {
                const line: string = build().build()
                lines.push(line)
                if (/getop -1/.test(line)) return Array.from({ length: 37 }, () => '0')
                return true
            }),
        }))
    })

    afterEach(() => {
        bleEventBus.removeAllListeners('textLine')
    })

    const start = async (result: any, count = 3) => {
        await act(async () => {
            const started = result.current.startTest(undefined, 1000, count)
            await settle()
            emit(`About to capture ${count} images`)
            await started
        })
    }

    it("ignores a motion wake's shorter capture and sends the test's capture again", async () => {
        const { result } = await renderHook(() => useMotionDetectionStream({ device }))
        await start(result, 20)
        const capturesBefore = lines.filter(l => /^AI capture /.test(l)).length

        await act(async () => {
            frame(40)
            emit('Captured 3 images. Last is  (File write 0ms avg.)')
            await settle()
        })

        expect(result.current.isTesting).toBe(true)
        expect(result.current.testFinished).toBe(false)
        expect(result.current.frameCount).toBe(0)
        expect(lines.filter(l => /^AI capture /.test(l)).length).toBe(capturesBefore + 1)
    })

    it('ends with a message when the camera runs its own capture twice', async () => {
        const { result } = await renderHook(() => useMotionDetectionStream({ device }))
        await start(result, 20)

        await act(async () => {
            emit('Captured 3 images')
            await settle()
            emit('About to capture 20 images')
            emit('Captured 3 images')
            await settle()
        })

        expect(result.current.isTesting).toBe(false)
        expect(result.current.errorMessage).toMatch(/its own capture/)
        expect(lines).toContain(`AI setop ${OP_PARAMETER.TEST_MODE_BITS} 0`)
    })

    it('says motion was seen from the first frame that shows it, before the end', async () => {
        const { result } = await renderHook(() => useMotionDetectionStream({ device }))
        await start(result, 20)

        await act(async () => {
            frame(0)
            frame(0)
            await settle()
        })
        expect(result.current.motionSeen).toBe(false)

        await act(async () => {
            frame(12)
            await settle()
        })
        expect(result.current.motionSeen).toBe(true)
        expect(result.current.isTesting).toBe(true)
    })

    it('records when a finished test ran', async () => {
        const { result } = await renderHook(() => useMotionDetectionStream({ device }))
        await start(result)

        await act(async () => {
            emit('Captured 3 images')
            await settle()
        })

        expect(result.current.finishedAt).toBeInstanceOf(Date)
    })

    it('Run Again waits for the last clean-up before it writes anything', async () => {
        let finishCleanUp!: () => void
        holdCleanUp = new Promise<void>(resolve => { finishCleanUp = resolve })
        const { result } = await renderHook(() => useMotionDetectionStream({ device }))
        await start(result)

        await act(async () => {
            emit('Captured 3 images')
            await settle()
        })
        const before = lines.length

        await act(async () => {
            result.current.startTest(undefined, 1000, 3)
            await settle()
        })
        expect(lines.slice(before)).toEqual([])
        expect(result.current.statusMessage).toBe('Finishing the last test…')

        await act(async () => {
            finishCleanUp()
            await settle()
        })
        expect(lines.slice(before)).toContain('AI getop -1')
    })
})
