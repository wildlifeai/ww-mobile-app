import { createBleSession } from '../../session/createBleSession'
import { AI_NOT_ANSWERING_MSG, commandRegistry, isAiNotResponding } from '../../protocol/commandRegistry'
import { formatAndCheckSdCard, formatSdCard } from '../../workflows/formatSdCard'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * #630: a camera whose card it cannot mount reports self-test bit 11, and a
 * format may be all the card needs. `AI format` twice in one wake; the reply
 * comes 12.5 s after the second, behind the BLE processor's "AI processor not
 * responding" at 10 s, and the camera mounts the new filesystem at its next
 * wake. WILD-JEI5, 4 December 2026.
 */
describe('Formatting the SD card, replayed from the bench (#630)', () => {
    const writes = (camera: ReturnType<typeof replayCamera>) =>
        camera.timeline.filter(e => e.dir === '>').map(e => e.text)

    it('formats a card left with no filesystem, waits past "AI processor not responding", and finds it readable on the next wake', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'format-unformatted-card-jei5.txt'))
        const session = createBleSession(camera.peripheral)

        const outcome = await camera.play(() => formatAndCheckSdCard(session, camera.peripheral.id))

        expect(outcome).toEqual({ kind: 'readable', bits: 0x0000 })
        expect(writes(camera)).toEqual(['AI format', 'AI format', 'AI sdused'])
        // The second format straight after the camera asked for it, inside the wake
        expect(camera.at('> AI format', 2) - camera.at("< Run 'format' again*")).toBeLessThan(100)
        // The check wakes the camera only once the format's wake is over: on its Sleep, not on a timer
        expect(camera.at('> AI sdused')).toBeGreaterThanOrEqual(camera.at('< Sleep'))
        expect(camera.at('> AI sdused') - camera.at('< Sleep')).toBeLessThan(100)
    })

    it('says the card is still unreadable when the next wake reports bit 11 and sdused 255', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'format-card-still-unreadable-jei5.txt'))
        const session = createBleSession(camera.peripheral)

        const outcome = await camera.play(() => formatAndCheckSdCard(session, camera.peripheral.id))

        expect(outcome).toEqual({ kind: 'unreadable' })
        expect(writes(camera)).toEqual(['AI format', 'AI format', 'AI sdused'])
    })

    it('ends on the Sleep of a format the AI watchdog cut short, sends nothing again and checks nothing', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'format-cut-short-jei5.txt'))
        const session = createBleSession(camera.peripheral)

        let endedAt = 0
        const outcome = await camera.play(async () => {
            const startedAt = Date.now()
            const result = await formatAndCheckSdCard(session, camera.peripheral.id)
            endedAt = Date.now() - startedAt
            return result
        })

        expect(outcome.kind).toBe('not_formatted')
        expect(outcome.kind === 'not_formatted' && (outcome.error as Error).message)
            .toBe('format failed: the camera went to sleep without confirming the format')
        expect(writes(camera)).toEqual(['AI format', 'AI format'])
        // On the Sleep, not on the 60 s safety net
        expect(endedAt - camera.at('< Sleep')).toBeLessThan(100)
    })

    it('is the Engineer Console\'s format too: it rejects when the camera does not confirm', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'format-cut-short-jei5.txt'))
        const session = createBleSession(camera.peripheral)

        await expect(camera.play(() => formatSdCard(session))).rejects.toThrow(/went to sleep without confirming/)
    })
})

describe('the confirming format and "AI processor not responding" (#630, #615)', () => {
    it('is not ended by the line', () => {
        const command = commandRegistry.format()

        command.collect('AI processor not responding')
        expect(command.isComplete()).toBe(false)

        command.collect('Formatted OK. Reboot to remount.')
        expect(command.isComplete()).toBe(true)
        expect(command.getResult()).toBe(true)
    })

    it('still ends the arm on the line, which answers at once on a working camera', () => {
        const command = commandRegistry.formatArm()

        command.collect('AI processor not responding')
        expect(command.isComplete()).toBe(true)
        let error: unknown
        try { command.getResult() } catch (e) { error = e }
        expect((error as Error).message).toBe(AI_NOT_ANSWERING_MSG)
        expect(isAiNotResponding(error)).toBe(true)
    })

    it('reads sdused 255, no card or no mount, as no number', () => {
        const read = (line: string) => {
            const command = commandRegistry.sdused()
            command.collect(line)
            return command.getResult()
        }
        expect(read('sdused 1')).toBe(1)
        expect(read('sdused 100')).toBe(100)
        expect(read('sdused 255')).toBeNull()
    })
})
