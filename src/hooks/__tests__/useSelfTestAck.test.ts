import { act, renderHook } from '@testing-library/react-native'

import { useSelfTestAck } from '../useSelfTestAck'
import type { CommandContext } from '../../ble/protocol/commandRegistry'
import type { SelfTestAckSession } from '../../ble/workflows/selfTestAck'

jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * #589: the ack goes once per reading a screen has shown, not on every render,
 * reconnect or wake. The workflow and the registry are the real ones; only the
 * camera is fake.
 */

const sent: string[] = []
let ackReply = 'Error bits = 0x0000'

const makeSession = (): SelfTestAckSession => ({
    execute: (async <T,>(ctor: () => CommandContext<T>): Promise<T> => {
        const ctx = ctor()
        const cmd = ctx.build()
        sent.push(cmd)
        ctx.collect(cmd === 'ver' ? 'WW500-C02 V 00.30.64 08:41:00 Nov 29 2026' : ackReply)
        return ctx.parser()
    }) as SelfTestAckSession['execute'],
})

interface Props {
    session: SelfTestAckSession | null
    bits: number | null
    bleVersion?: string | null
}

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })

const mount = async (initial: Props) => {
    const hook = await renderHook((props: Props) => useSelfTestAck({ ...props, bleVersion: props.bleVersion ?? '00.30.64' }), {
        initialProps: initial,
    })
    await flush()
    return hook
}

beforeEach(() => {
    sent.length = 0
    ackReply = 'Error bits = 0x0000'
})

describe('useSelfTestAck', () => {
    it('acknowledges a shown reading with bit 12', async () => {
        await mount({ session: makeSession(), bits: 0x1000 })

        expect(sent).toEqual(['selftest ack 1000'])
    })

    it('does not send again on another render, a new session or a reconnect', async () => {
        const { rerender } = await mount({ session: makeSession(), bits: 0x1000 })

        await rerender({ session: makeSession(), bits: 0x1000 })
        await flush()
        await rerender({ session: null, bits: 0x1000 })
        await flush()
        await rerender({ session: makeSession(), bits: 0x1000 })
        await flush()

        expect(sent).toEqual(['selftest ack 1000'])
    })

    it('waits for a connection when the reading was shown without one', async () => {
        const { rerender } = await mount({ session: null, bits: 0x1000 })
        expect(sent).toEqual([])

        await rerender({ session: makeSession(), bits: 0x1000 })
        await flush()

        expect(sent).toEqual(['selftest ack 1000'])
    })

    it('acknowledges the next reading after the screen stopped showing one', async () => {
        const session = makeSession()
        const { rerender } = await mount({ session, bits: 0x1000 })

        await rerender({ session, bits: null })
        await flush()
        await rerender({ session, bits: 0x1000 })
        await flush()

        expect(sent).toEqual(['selftest ack 1000', 'selftest ack 1000'])
    })

    it('sends nothing for a reading without bit 12', async () => {
        await mount({ session: makeSession(), bits: 0x0800 })

        expect(sent).toEqual([])
    })

    it('sends nothing to BLE firmware 0.30.63', async () => {
        await mount({ session: makeSession(), bits: 0x1000, bleVersion: '00.30.63' })

        expect(sent).toEqual([])
    })

    it('does not ask again when the camera answers Unrecognised', async () => {
        ackReply = 'Unrecognised'
        const { rerender } = await mount({ session: makeSession(), bits: 0x1000 })

        await rerender({ session: makeSession(), bits: 0x1000 })
        await flush()

        expect(sent).toEqual(['selftest ack 1000'])
    })
})
