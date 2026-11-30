import type { CommandContext } from '../../protocol/commandRegistry'
import { acknowledgeSelfTest, MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK, needsSelfTestAck, SelfTestAckSession } from '../selfTestAck'
import { log } from '../../../utils/logger'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * #589: from BLE 0.30.64 the BLE processor keeps self-test bit 12 until it has
 * been reported, and `selftest ack <bits>` tells it the app has shown it. The
 * fake camera answers each command with the line the firmware sends, and the
 * real registry reads it, so the matching is the one the app runs.
 */

/** A camera that answers `ver` with `version` and `selftest ack` with `ackReply` (null: no answer). */
const fakeCamera = ({ version = 'WW500-C02 V 00.30.64 08:41:00 Nov 29 2026', ackReply = 'Error bits = 0x0000' as string | null } = {}) => {
    const sent: string[] = []
    const execute = jest.fn(async <T,>(ctor: () => CommandContext<T>): Promise<T> => {
        const ctx = ctor()
        const cmd = ctx.build()
        sent.push(cmd)
        const line = cmd === 'ver' ? version : cmd.startsWith('selftest ack ') ? ackReply : null
        if (line === null) throw new Error('TIMEOUT')
        ctx.collect(line)
        if (!ctx.isComplete()) throw new Error('TIMEOUT')
        return ctx.parser()
    })
    const session: SelfTestAckSession = { execute: execute as SelfTestAckSession['execute'] }
    return { session, sent }
}

describe('needsSelfTestAck', () => {
    it('is true for a reading with bit 12, alone or with others', () => {
        expect(needsSelfTestAck(0x1000)).toBe(true)
        expect(needsSelfTestAck(0x1800)).toBe(true)
        // A provisional reading still carries the latched bit
        expect(needsSelfTestAck(0x9000)).toBe(true)
    })

    it('is false without bit 12, with no reading, or for the boot preset', () => {
        expect(needsSelfTestAck(0x0000)).toBe(false)
        expect(needsSelfTestAck(0x0800)).toBe(false)
        expect(needsSelfTestAck(null)).toBe(false)
        expect(needsSelfTestAck(undefined)).toBe(false)
        expect(needsSelfTestAck(0xff00)).toBe(false)
    })
})

describe('acknowledgeSelfTest', () => {
    it('sends the reading it was shown, as 4 hex digits, and logs the reply', async () => {
        const camera = fakeCamera()

        const result = await acknowledgeSelfTest(camera.session, 0x1000, '00.30.64')

        expect(camera.sent).toEqual(['selftest ack 1000'])
        expect(result).toEqual({ outcome: 'acknowledged', bits: 0x0000 })
        expect(log).toHaveBeenCalledWith('[SelfTestAck] 0x1000 shown and acknowledged, the camera now reports 0x0000')
    })

    it('sends back other bits as it received them, and reads the reply as the bits after the clear', async () => {
        const camera = fakeCamera({ ackReply: 'Error bits = 0x0a00' })

        const result = await acknowledgeSelfTest(camera.session, 0x1a00, '00.30.64')

        expect(camera.sent).toEqual(['selftest ack 1A00'])
        expect(result).toEqual({ outcome: 'acknowledged', bits: 0x0a00 })
    })

    it.each([
        ['00.30.64'],
        ['0.30.64'],
        ['WW500-C02 V 00.30.65 09:00:00 Dec 01 2026'],
        ['00.31.00'],
        ['01.00.00'],
    ])('sends to BLE firmware %s', async (version) => {
        const camera = fakeCamera()

        await acknowledgeSelfTest(camera.session, 0x1000, version)

        expect(camera.sent).toEqual(['selftest ack 1000'])
    })

    it.each([['00.30.63'], ['0.30.50'], ['00.29.99']])('sends nothing to BLE firmware %s', async (version) => {
        const camera = fakeCamera()

        const result = await acknowledgeSelfTest(camera.session, 0x1000, version)

        expect(camera.sent).toEqual([])
        expect(result.outcome).toBe('firmware_too_old')
    })

    it('gates on 0.30.64, the first BLE firmware with the latch (ww-hardware #92)', () => {
        expect(MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK).toBe('0.30.64')
    })

    it('asks for the version once when it was not given, and gates on the answer', async () => {
        const newer = fakeCamera()
        await acknowledgeSelfTest(newer.session, 0x1000, null)
        expect(newer.sent).toEqual(['ver', 'selftest ack 1000'])

        const older = fakeCamera({ version: 'WW500-C02 V 00.30.63 08:16:11 Nov 21 2026' })
        const result = await acknowledgeSelfTest(older.session, 0x1000, 'Unknown')
        expect(older.sent).toEqual(['ver'])
        expect(result.outcome).toBe('firmware_too_old')
    })

    it('sends nothing when the version cannot be read at all', async () => {
        const camera = fakeCamera({ version: 'garbage' })

        const result = await acknowledgeSelfTest(camera.session, 0x1000, undefined)

        expect(camera.sent).toEqual(['ver'])
        expect(result).toEqual({ outcome: 'firmware_unknown' })
    })

    it('counts Unrecognised as done, with no fresh reading', async () => {
        const camera = fakeCamera({ ackReply: 'Unrecognised' })

        const result = await acknowledgeSelfTest(camera.session, 0x1000, '00.30.64')

        expect(result).toEqual({ outcome: 'unrecognised' })
        expect(camera.sent).toEqual(['selftest ack 1000'])
    })

    it('sends nothing for a reading without bit 12', async () => {
        const camera = fakeCamera()

        const result = await acknowledgeSelfTest(camera.session, 0x0800, '00.30.64')

        expect(result).toEqual({ outcome: 'not_needed' })
        expect(camera.sent).toEqual([])
    })

    it('reports a camera that did not answer, without throwing or sending again', async () => {
        const camera = fakeCamera({ ackReply: null })

        const result = await acknowledgeSelfTest(camera.session, 0x1000, '00.30.64')

        expect(result).toEqual({ outcome: 'no_answer', error: 'TIMEOUT' })
        expect(camera.sent).toEqual(['selftest ack 1000'])
    })
})
