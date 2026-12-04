import { createEndDeploymentSession, CAMERA_NOT_ANSWERING, END_DEPLOYMENT_BUDGET_MS } from '../endDeploymentSession'
import { AI_NOT_ANSWERING_MSG, commandRegistry } from '../../protocol/commandRegistry'
import { bleTransport } from '../../protocol/bleTransportController'
import { bleEventBus } from '../../protocol/eventBus'
import { rxRouter } from '../../protocol/rxRouter'
import * as transport from '../../transport'

jest.mock('../../transport', () => ({ writeToDevice: jest.fn() }))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const DEVICE_ID = 'end_dev'
const peripheral = { id: DEVICE_ID, name: 'WILD-TEST', connected: true } as any
const mockWrite = transport.writeToDevice as jest.Mock

const reply = (line: string) => rxRouter.handleIncomingBytes(DEVICE_ID, Buffer.from(`${line}\n`))
const writes = (payload: string) => mockWrite.mock.calls.filter((c: any[]) => c[1] === payload).length

/**
 * The device as the tests want it: the nRF always answers `dis`; the Himax
 * answers whatever `himax` returns a line for, and stays silent otherwise.
 */
const device = (himax: (payload: string, attempt: number) => string | null) => {
    mockWrite.mockImplementation(async (_p: unknown, payload: string) => {
        if (payload === 'dis') {
            reply('Disconnecting')
        } else {
            const line = himax(payload, writes(payload))
            if (line) reply(line)
        }
        return true
    })
}

/** Settle a command that runs on fake timers, and let its caller see the result. */
const settle = async <T>(p: Promise<T>, ms = 0) => {
    const result = p.then(v => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }))
    await jest.advanceTimersByTimeAsync(ms)
    return result
}

/**
 * #293. Ending a deployment against a camera asleep in its motion loop waited
 * out every step's timeout and retries in turn, about 40 s under a
 * "Disconnecting" spinner.
 */
describe('createEndDeploymentSession', () => {
    beforeEach(() => {
        jest.useFakeTimers()
        mockWrite.mockReset()
        bleTransport.clearAll()
        rxRouter.clearBuffer(DEVICE_ID)
    })

    afterEach(() => {
        bleTransport.clearAll()
        rxRouter.clearBuffer(DEVICE_ID)
        jest.useRealTimers()
    })

    it('probes once, then skips the camera and still sends dis', async () => {
        device(() => null)
        const onGiveUp = jest.fn()
        const session = createEndDeploymentSession(peripheral, { onGiveUp })

        // Silent, with not even the BLE processor's "AI processor not
        // responding": an AI command waits for that past its old 8 s (#615),
        // so the budget is what ends the probe
        const probe = await settle(session.execute(commandRegistry.getops), END_DEPLOYMENT_BUDGET_MS)
        expect(probe).toMatchObject({ ok: false, e: expect.objectContaining({ message: 'Command cancelled' }) })
        expect(writes('AI getop -1')).toBe(1)   // no retry
        expect(onGiveUp).toHaveBeenCalledTimes(1)
        expect(session.cameraNotAnswering()).toBe(true)

        const setdid = await settle(session.execute(() => commandRegistry.setdid(null)))
        expect(setdid).toMatchObject({ ok: false, e: expect.objectContaining({ message: CAMERA_NOT_ANSWERING }) })
        expect(mockWrite.mock.calls.some((c: any[]) => String(c[1]).startsWith('AI setdid'))).toBe(false)

        const dis = await settle(session.execute(commandRegistry.disconnect), 20)
        expect(dis).toEqual({ ok: true, v: true })
        expect(onGiveUp).toHaveBeenCalledTimes(1)
    })

    it('gives up on the camera when the BLE processor says the AI processor is not responding (#615)', async () => {
        device(payload => (payload === 'AI getop -1' ? 'AI processor not responding' : null))
        const onGiveUp = jest.fn()
        const session = createEndDeploymentSession(peripheral, { onGiveUp })

        const probe = await settle(session.execute(commandRegistry.getops), 20)
        expect(probe).toMatchObject({ ok: false, e: expect.objectContaining({ message: AI_NOT_ANSWERING_MSG }) })
        expect(onGiveUp).toHaveBeenCalledTimes(1)
        expect(session.cameraNotAnswering()).toBe(true)
    })

    it('a camera that answers is not cut short, even past the old 8 s', async () => {
        // setdid answers 9 s on, which the old 8 s timer would have resent
        device((payload) => {
            if (payload === 'AI getop -1') return 'OpParams 1 2 3'
            if (payload.startsWith('AI setdid')) setTimeout(() => reply('Deployment ID set to 00000000'), 9_000)
            return null
        })
        const onGiveUp = jest.fn()
        const session = createEndDeploymentSession(peripheral, { onGiveUp })

        expect(await settle(session.execute(commandRegistry.getops), 20)).toEqual({ ok: true, v: ['1', '2', '3'] })
        expect(await settle(session.execute(() => commandRegistry.setdid(null)), 9_020)).toEqual({ ok: true, v: true })
        expect(writes('AI setdid 00000000-0000-0000-0000-000000000000')).toBe(1)
        expect(onGiveUp).not.toHaveBeenCalled()
        expect(session.cameraNotAnswering()).toBe(false)
    })

    it('the budget cancels a step still waiting when it runs out, with nothing left behind', async () => {
        device(payload => (payload === 'AI getop -1' ? 'OpParams 1 2 3' : null))
        const onGiveUp = jest.fn()
        const session = createEndDeploymentSession(peripheral, { budgetMs: 5_000, onGiveUp })

        await settle(session.execute(commandRegistry.getops), 20)
        const setop = await settle(session.execute(() => commandRegistry.setop({ index: 11, value: '0' })), 5_000)
        expect(setop).toMatchObject({ ok: false, e: expect.objectContaining({ message: 'Command cancelled' }) })
        expect(onGiveUp).toHaveBeenCalledTimes(1)

        // The cancelled setop took its listeners and timeout with it (#257): no
        // retry lands on the device afterwards.
        expect(bleEventBus.listenerCount('textLine')).toBe(0)
        await jest.advanceTimersByTimeAsync(30_000)
        expect(writes('AI setop 11 0')).toBe(1)
    })
})
