import { measureLight, reportsLightLevel } from '../deploymentPipeline'
import { bleEventBus } from '../../protocol/eventBus'

jest.mock('../../../utils/logger', () => ({
    log: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
}))

/**
 * `AI light` is two-phase: the command replies `Checking light level...` as an
 * acknowledgement and the reading arrives afterwards as telemetry. A blocking
 * variant deadlocked over BLE, so the firmware will not be given one, which
 * makes this wait the only way the deployment can read the light without taking
 * a photograph.
 *
 * These tests pin the three things that matter: the reading comes from the
 * telemetry rather than the reply, the listener is subscribed before the send,
 * and firmware without the command fails fast instead of sitting out 15 s.
 */
describe('measureLight', () => {
    const DEVICE = 'AA:BB:CC:DD:EE:FF'

    const emitRegisterBlock = (deviceId: string = DEVICE) => {
        const lines = [
            'HM0360 AE regs:',
            '  Integration time = 91 lines',
            '  Analog gain = 0',
            '  Digital gain = 64',
            '  AE Mean = 81',
            '  AEConverged?: Y',
        ]
        lines.forEach(line => bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId }))
    }

    afterEach(() => {
        bleEventBus.removeAllListeners('textLine')
    })

    it('resolves from the telemetry, not from the command reply', async () => {
        // The acknowledgement never resolves. Only the register block does.
        const session = { execute: jest.fn(() => new Promise(() => {})) }

        const pending = measureLight(session as any, DEVICE)
        await Promise.resolve()
        emitRegisterBlock()

        await expect(pending).resolves.toBe('ok')
    })

    it('subscribes before sending, so a block that arrives instantly is not missed', async () => {
        // A device that answers within the same tick as the send.
        const session = {
            execute: jest.fn(async () => {
                emitRegisterBlock()
                return true
            }),
        }

        await expect(measureLight(session as any, DEVICE)).resolves.toBe('ok')
    })

    /**
     * The caller distinguishes this from 'ok' to decide whether the deployment log
     * may call op25 a measurement. A version that treated anything other than
     * 'failed' as a reading would label a timed-out check "Light check", which is
     * the stale-value-as-measurement bug the light step was rewritten to stop.
     */
    it('reports timeout when the command is acknowledged but no reading follows', async () => {
        jest.useFakeTimers()
        try {
            const session = { execute: jest.fn(async () => true) }   // acked, then silence
            const pending = measureLight(session as any, DEVICE)
            await Promise.resolve()
            await Promise.resolve()
            jest.advanceTimersByTime(15_000)
            await expect(pending).resolves.toBe('timeout')
        } finally {
            jest.useRealTimers()
        }
    })

    it('reports unsupported when the firmware does not know the command', async () => {
        const session = { execute: jest.fn(async () => { throw new Error('Unrecognised command') }) }

        // No block is ever emitted; this must not wait out the 15 s ceiling.
        await expect(measureLight(session as any, DEVICE)).resolves.toBe('unsupported')
    })

    it('ignores a block from a different device', async () => {
        const session = { execute: jest.fn(() => new Promise(() => {})) }

        const pending = measureLight(session as any, DEVICE)
        await Promise.resolve()
        emitRegisterBlock('11:22:33:44:55:66')

        const settled = await Promise.race([pending, Promise.resolve('still waiting')])
        expect(settled).toBe('still waiting')
    })

    it('leaves no listener on the shared bus once it has settled', async () => {
        const session = { execute: jest.fn(async () => { throw new Error('Unrecognised command') }) }

        await measureLight(session as any, DEVICE)

        expect(bleEventBus.listenerCount('textLine')).toBe(0)
    })
})

/**
 * `AI loadmodel` and `AI erasemodel` switch the RP3 off until the AI processor
 * next sleeps (Seeed issue 231). Start Monitoring kept it awake from the load to
 * the light check, which failed with `No frame` on WILD-SIFK, WILD-CAAE and
 * WILD-C2LD on 7 December 2026 (#686). After a model change the check sends the
 * camera to sleep and waits for its `Sleep`, so `AI light` wakes it fresh.
 */
describe('measureLight after a model change', () => {
    const DEVICE = 'AA:BB:CC:DD:EE:FF'

    const emitRegisterBlock = () => {
        [
            'HM0360 AE regs:',
            '  Integration time = 91 lines',
            '  Analog gain = 0',
            '  Digital gain = 64',
            '  AE Mean = 81',
            '  AEConverged?: Y',
        ].forEach(line =>
            bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId: DEVICE }))
    }

    /** A session that records each line and the sleep wait in order, and answers `AI light` with a reading. */
    const recordingSession = (slept = true) => {
        const events: string[] = []
        return {
            events,
            execute: jest.fn(async (build: any) => {
                const line: string = build().build()
                events.push(line)
                if (line === 'AI light') emitRegisterBlock()
                return true
            }),
            waitForSleep: jest.fn(async () => {
                events.push('waitForSleep')
                return slept
            }),
        }
    }

    afterEach(() => {
        bleEventBus.removeAllListeners('textLine')
    })

    it('sends the camera to sleep and waits for the Sleep before the light check', async () => {
        const session = recordingSession()

        await expect(measureLight(session as any, DEVICE, { afterModelChange: true })).resolves.toBe('ok')

        expect(session.events).toEqual(['AI dpd', 'waitForSleep', 'AI light'])
    })

    it('sends no `AI dpd` when the model did not change', async () => {
        const session = recordingSession()

        await expect(measureLight(session as any, DEVICE)).resolves.toBe('ok')

        expect(session.events).toEqual(['AI light'])
        expect(session.waitForSleep).not.toHaveBeenCalled()
    })

    it('still checks the light when `AI dpd` is refused or no Sleep comes', async () => {
        const session = recordingSession(false)
        session.execute.mockImplementationOnce(async () => {
            session.events.push('AI dpd')
            throw new Error('Unrecognised command')
        })

        await expect(measureLight(session as any, DEVICE, { afterModelChange: true })).resolves.toBe('ok')

        expect(session.events).toEqual(['AI dpd', 'waitForSleep', 'AI light'])
    })
})

/** The decision line comes before the register block, and only guarded firmware puts a level in it */
describe('reportsLightLevel', () => {
    const DEVICE = 'AA:BB:CC:DD:EE:FF'
    const LEVEL_LINE = 'AE light check: AGain = 2, conv=Y, level = 1504 -> BRIGHT'
    const REGISTERS = ['HM0360 AE regs:', '  Analog gain = 2', '  AE Mean = 81', '  AEConverged?: Y']

    const answering = (lines: string[], deviceId = DEVICE) => ({
        execute: jest.fn(async () => {
            lines.forEach(line => bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId }))
            REGISTERS.forEach(line => bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId: DEVICE }))
            return true
        }),
    })

    it('is true when the light check sends a level', async () => {
        await expect(reportsLightLevel(answering([LEVEL_LINE]) as any, DEVICE)).resolves.toBe(true)
        expect(bleEventBus.listenerCount('textLine')).toBe(0)
    })

    it('is false without a level, without a decision line, or for another camera', async () => {
        await expect(reportsLightLevel(answering(['AE light check: AGain = 2, conv=Y -> BRIGHT']) as any, DEVICE)).resolves.toBe(false)
        await expect(reportsLightLevel(answering([]) as any, DEVICE)).resolves.toBe(false)
        await expect(reportsLightLevel(answering([LEVEL_LINE], '11:22:33:44:55:66') as any, DEVICE)).resolves.toBe(false)
    })

    it('is false, and leaves no listener, on firmware without `AI light`', async () => {
        const session = { execute: jest.fn(async () => { throw new Error('Unrecognised command') }) }
        await expect(reportsLightLevel(session as any, DEVICE)).resolves.toBe(false)
        expect(bleEventBus.listenerCount('textLine')).toBe(0)
    })
})
