import { createBleSession } from '../../session/createBleSession'
import { commandRegistry } from '../../protocol/commandRegistry'
import { replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const VER = 'WW500-C02 V 00.30.64 08:21:46 Nov 29 2026'

/** The replay's own failures, which must name the step and the fixture line. */
describe('bench replay harness', () => {
    it('fails a write the fixture does not have next', async () => {
        const camera = replayCamera(`> ver\n< ${VER}`)
        const session = createBleSession(camera.peripheral)

        await expect(camera.play(() => session.execute(commandRegistry.battery)))
            .rejects.toThrow('the app wrote "battery", but the fixture\'s next write is "> ver" (line 1)')
    })

    it('fails a write that comes before a camera line listed ahead of it', async () => {
        const camera = replayCamera([
            '0.000 > ver',
            `0.050 < ${VER}`,
            '2.000 < Sleep',
            '2.100 > battery',
            '2.200 < Battery = 3080mV 2%',
        ].join('\n'))
        const session = createBleSession(camera.peripheral)

        await expect(camera.play(async () => {
            await session.execute(commandRegistry.version)
            return session.execute(commandRegistry.battery)
        })).rejects.toThrow('the app wrote "battery" (line 4) before the camera\'s "< Sleep" (line 3)')
    })

    it('fails a flow that ends without a write the fixture has', async () => {
        const camera = replayCamera(`> ver\n< ${VER}\n> battery\n< Battery = 3080mV 2%`)
        const session = createBleSession(camera.peripheral)

        await expect(camera.play(() => session.execute(commandRegistry.version)))
            .rejects.toThrow('the flow ended without writing "battery" (line 3)')
    })

    it('fails the retry of a command the camera never answered, with the steps played', async () => {
        const camera = replayCamera('> battery')
        const session = createBleSession(camera.peripheral)

        await expect(camera.play(() => session.execute(commandRegistry.battery)))
            .rejects.toThrow(/the app wrote "battery" after the fixture's last write[\s\S]*0\.000 > battery\n\s+6\.000 > battery/)
    })

    it('fails a flow left waiting on nothing', async () => {
        const camera = replayCamera(`> ver\n< ${VER}`)

        await expect(camera.play(() => new Promise(() => {})))
            .rejects.toThrow('the flow is waiting, and no camera line or timer is due to wake it')
    })
})
