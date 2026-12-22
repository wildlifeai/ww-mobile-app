import { configureDevice } from '../deploymentPipeline'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

describe('configureDevice flash brightness', () => {
    const run = async (flashMode: string) => {
        const startConfigure = jest.fn(async () => {})
        const addLog = jest.fn()
        await configureDevice(
            { id: 'AA:BB' } as any,
            startConfigure,
            {
                deploymentId: 'd', captureMethodId: 1, timelapseInterval: 300, recordGpsInImages: false,
                flash: { flash_mode: flashMode, flash_led: 'ir' }, flashBrightness: 75,
            },
            { addLog, setStep: jest.fn(), setProgress: jest.fn() },
            ['0'],
        )
        return { startConfigure, flashLog: addLog.mock.calls.map(call => call[0] as string).find(line => line.startsWith('Capture flash')) }
    }

    it('passes it through and names it in the deployment log', async () => {
        const { startConfigure, flashLog } = await run('always_on')
        expect(startConfigure).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ flashBrightness: 75 }), ['0'])
        expect(flashLog).toContain('brightness 75%')
    })

    it('does not name a brightness with the flash off', async () => {
        expect((await run('off')).flashLog).not.toContain('brightness')
    })
})
