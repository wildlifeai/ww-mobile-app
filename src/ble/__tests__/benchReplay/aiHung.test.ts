import { createBleSession } from '../../session/createBleSession'
import { AI_NOT_ANSWERING_MSG, commandRegistry, isAiNotResponding } from '../../protocol/commandRegistry'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const errorOf = (outcome: Promise<unknown>) => outcome.then(() => null, (e: unknown) => e)

/**
 * #615: WILD-CAAE's AI processor hung on 1 December 2026. The BLE processor
 * said "AI processor not responding" 10 s after each AI command it passed on,
 * and the app waited out its own timeouts and sent the commands again until
 * the camera was unplugged. Now each AI command ends on the line: the burst
 * at once, since a capture is never sent again, and the op write on the
 * second, after it is sent once more on the first (#615).
 */
describe('A hung AI processor, replayed from the bench (#615)', () => {
    it('ends the burst on the line, and the op write on the second line after one resend', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'ai-hung-caae.txt'))
        const session = createBleSession(camera.peripheral)
        const ended: number[] = []

        const [burst, setop] = await camera.play(async () => {
            const startedAt = Date.now()
            const first = await errorOf(session.execute(() => commandRegistry.captureBurst(10, 500)))
            ended.push(Date.now() - startedAt)
            // Device Check's motion step clears its test bit on the way out
            const second = await errorOf(session.execute(() => commandRegistry.setop({ index: 18, value: 0 })))
            ended.push(Date.now() - startedAt)
            return [first, second]
        })

        expect(isAiNotResponding(burst)).toBe(true)
        expect(isAiNotResponding(setop)).toBe(true)
        expect((setop as Error).message).toBe(AI_NOT_ANSWERING_MSG)
        expect(ended[0] - camera.at('< AI processor not responding')).toBeLessThan(100)
        expect(camera.at('> AI setop 18 0', 2) - camera.at('< AI processor not responding', 2)).toBeLessThan(100)
        expect(ended[1] - camera.at('< AI processor not responding', 3)).toBeLessThan(100)
        expect(camera.timeline.filter(e => e.dir === '>').map(e => e.text))
            .toEqual(['AI capture 10 500', 'AI setop 18 0', 'AI setop 18 0'])
    })
})
