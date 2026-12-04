import { render, screen, fireEvent } from '@testing-library/react-native'

import { LoRaWANAction } from '../LoRaWANAction'
import { createBleSession } from '../../../../ble/session/createBleSession'

jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const device = { id: 'dev-1', name: 'WILD-JEI5', connected: true } as any

/** A camera that records what it is sent and answers nothing. */
const silentCamera = () => {
    const sent: string[] = []
    const session = {
        execute: jest.fn(async (factory: any) => {
            sent.push(factory().build())
            throw new Error('TIMEOUT')
        }),
    }
    ;(createBleSession as jest.Mock).mockReturnValue(session)
    return sent
}

const openRow = async (deviceEui: string | null | undefined) => {
    await render(<LoRaWANAction device={device} deviceEui={deviceEui} onShowHelp={jest.fn()} />)
    await fireEvent.press(screen.getByLabelText('LoRaWAN Signal'))
}

/**
 * #619: on 3 Dec 2026 the LoRaWAN test's `join` left WILD-JEI5's BLE processor
 * deaf to every command until a power cycle. The camera had no DevEUI on its
 * record, so its messages could reach no project either. The row now sends
 * such a camera nothing and says why.
 */
describe('LoRaWANAction and the DevEUI on the camera\'s record (#619)', () => {
    beforeEach(() => jest.clearAllMocks())

    it('sends no ping and no join to a camera with no DevEUI, and says the test was skipped', async () => {
        for (const deviceEui of [undefined, null]) {
            const sent = silentCamera()
            await openRow(deviceEui)

            expect(sent).toEqual([])
            expect(screen.getAllByText('Not tested').length).toBeGreaterThan(0)
            expect(screen.getByText(
                'Test skipped: the camera has no DevEUI on its record, so it is not registered in Wildlife Watcher. Contact wildlife.ai.',
            )).toBeTruthy()
            await screen.unmount()
        }
    })

    it('tests a camera with a DevEUI as before, starting with a ping', async () => {
        const sent = silentCamera()
        await openRow('3B4AFAFEFFDA68D8')

        expect(sent).toEqual(['ping'])
        expect(screen.getAllByText('No answer').length).toBeGreaterThan(0)
    })
})
