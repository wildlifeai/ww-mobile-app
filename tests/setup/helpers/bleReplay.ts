/**
 * A WW500 played back from a bench log, at the app's Bluetooth boundary: what
 * the app writes (`writeToDevice` in src/ble/transport.ts) and what it receives
 * (the camera's lines, fed to `rxRouter` as the notification listener feeds
 * them). Everything above that boundary is the app's own code: the transport
 * queue, the command registry's matchers, timeouts and retries, the Sleep and
 * Wake signals, the self-test cache. So a bug in the order of the app's and the
 * camera's messages, the kind the bench keeps finding, shows up in Jest.
 *
 * A fixture is the bench's exchange, one step a line, with the time it
 * happened. `scripts/bench-log-to-replay.js` writes one from a log excerpt:
 *
 *        0.000 > ping
 *        0.000 < LoRaWAN is off. Use 'AI setop 32 <minutes>' or 'join'
 *        0.123 > join
 *        6.808 < Failed to join.
 *
 * `>` is the write the app must make next, and `*` in it stands for any text,
 * for arguments that differ on every run (`> setutc *`). `<` is a line the
 * camera sends, asked for or not: a reply, `Sleep`, `Wake`, the self-test after
 * a wake. A camera line goes out as long after the step before it as it did on
 * the bench, so the app's own timeouts and waits run as they did there. The
 * time is optional; without one a line follows the step before it at once.
 * `#` starts a comment.
 *
 * The replay fails the test, naming the fixture line, when the app
 * - writes anything but the fixture's next write, or writes after its last;
 * - writes while a camera line listed before that write is still more than
 *   CROSSING_MS away: it did not wait for what it waited for on the bench;
 * - ends, or stops waiting on nothing, without making a write the fixture has.
 *
 *     const camera = replayCamera(benchFixture(__dirname, 'stop-monitoring-w3cl.txt'))
 *     const session = createBleSession(camera.peripheral)
 *     const result = await camera.play(() => someFlow(session))
 *     expect(camera.at('> AI setdid *', 2) - camera.at('< Sleep')).toBeLessThan(1000)
 *
 * Every test runs on fake timers (tests/setup/sanitySetup.ts) and `play`
 * advances them. One camera per test: `play` resets the transport when it ends.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as transport from '../../../src/ble/transport'
import { rxRouter } from '../../../src/ble/protocol/rxRouter'
import { bleTransport } from '../../../src/ble/protocol/bleTransportController'
import type { ExtendedPeripheral } from '../../../src/redux/slices/devicesSlice'

type Direction = '>' | '<'

interface Step {
    dir: Direction
    text: string
    /** Seconds, as the fixture gives them, or null */
    time: number | null
    /** The fixture line, for failure messages */
    line: number
}

/** One write or camera line as it happened in the replay, in ms from the start of `play`. */
export interface ReplayEvent {
    at: number
    dir: Direction
    text: string
}

/**
 * A camera line due this soon after an app write crossed it on the air, and is
 * sent straight after it. The bench's clocks and the phone's JavaScript thread
 * put tens of ms between messages that a fixture lists in either order.
 */
const CROSSING_MS = 100

/** Camera time a flow may take before `play` gives up on it. */
const DEFAULT_BUDGET_MS = 10 * 60_000

const STEP_LINE = /^\s*(?:(\d+(?:\.\d+)?)\s+)?([<>])(?:\s+(.*))?$/

function parseFixture(fixture: string): Step[] {
    const steps: Step[] = []
    fixture.split(/\r?\n/).forEach((raw, index) => {
        const content = raw.trim()
        if (!content || content.startsWith('#')) return
        const match = STEP_LINE.exec(raw)
        if (!match) throw new Error(`Bench replay fixture line ${index + 1}: expected "[seconds] > text" or "[seconds] < text", got "${raw}"`)
        steps.push({
            dir: match[2] as Direction,
            text: (match[3] ?? '').trim(),
            time: match[1] === undefined ? null : parseFloat(match[1]),
            line: index + 1,
        })
    })
    return steps
}

/** A fixture's write, or a step named in `at`, as a pattern: `*` is any text, the rest literal. */
const stepPattern = (text: string) =>
    new RegExp(`^${text.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)

/** The fixture `name` from the `fixtures` folder beside a test: `benchFixture(__dirname, 'x.txt')`. */
export const benchFixture = (testDir: string, name: string): string =>
    fs.readFileSync(path.join(testDir, 'fixtures', name), 'utf8')

let cameras = 0

/** A camera that plays `fixture` back. Call it inside the test: it takes over `writeToDevice` for that test. */
export function replayCamera(fixture: string) {
    const steps = parseFixture(fixture)
    // A fresh id per camera, so nothing a module keeps per device carries over between tests
    const id = `bench-replay-${++cameras}`
    const peripheral = {
        id, name: 'Bench replay', connected: true, rssi: -60, advertising: {}, device: {}, loading: false, intervals: {},
    } as unknown as ExtendedPeripheral

    const timeline: ReplayEvent[] = []
    const happenedAt: Array<number | undefined> = []
    /** Camera lines that crossed an app write: sent at this time, whatever their gap */
    const crossedAt: Array<number | undefined> = []
    let startedAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | null = null
    let failure: string | null = null

    const now = () => Date.now()

    const gapBefore = (i: number): number => {
        const before = steps[i - 1]?.time
        const time = steps[i].time
        return before == null || time == null ? 0 : Math.max(0, Math.round((time - before) * 1000))
    }

    /** When camera line `i` goes out: after the step before it, by the gap the bench had. */
    const dueAt = (i: number): number => {
        const crossed = crossedAt[i]
        if (crossed !== undefined) return crossed
        if (i === 0) return startedAt
        return (happenedAt[i - 1] ?? dueAt(i - 1)) + gapBefore(i)
    }

    const nextWrite = () => {
        const index = steps.findIndex((step, i) => step.dir === '>' && happenedAt[i] === undefined)
        return index < 0 ? steps.length : index
    }

    /** Camera lines not yet sent from before step `end`, in order. */
    const unsentBefore = (end: number) =>
        steps.flatMap((step, i) => (i < end && step.dir === '<' && happenedAt[i] === undefined ? [i] : []))

    const wakeIn = (ms: number) => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(pump, Math.max(0, ms))
    }

    const send = (i: number) => {
        happenedAt[i] = now()
        timeline.push({ at: now() - startedAt, dir: '<', text: steps[i].text })
        // The nRF ends each message with a NUL, and the router splits on it
        rxRouter.handleIncomingBytes(id, [...Buffer.from(`${steps[i].text}\0`, 'utf8')])
    }

    /**
     * Send every camera line now due, in order, then wait for the next. Only a
     * timer runs this, never a write: a line sent from inside a write would
     * reach the router while it is still handing out the line before.
     */
    function pump() {
        timer = null
        for (;;) {
            if (failure) return
            const [i] = unsentBefore(nextWrite())
            if (i === undefined) return
            const due = dueAt(i)
            if (due > now()) return wakeIn(due - now())
            send(i)
        }
    }

    const onWrite = async (target: ExtendedPeripheral, data: string | undefined): Promise<void> => {
        const text = (data ?? '').trim()
        timeline.push({ at: now() - startedAt, dir: '>', text })
        const refuse = (why: string): never => {
            failure ??= why
            // "unexpected" is one of the words runCommandPipeline never retries on
            throw new Error(`Bench replay: unexpected write "${text}"`)
        }
        if (failure) refuse(failure)
        if (target.id !== id) refuse(`the app wrote "${text}" to another device, ${target.id}`)
        const k = nextWrite()
        if (k >= steps.length) refuse(`the app wrote "${text}" after the fixture's last write`)
        if (!stepPattern(steps[k].text).test(text)) {
            refuse(`the app wrote "${text}", but the fixture's next write is "> ${steps[k].text}" (line ${steps[k].line})`)
        }
        const unsent = unsentBefore(k)
        const early = unsent.find(i => dueAt(i) > now() + CROSSING_MS)
        if (early !== undefined) {
            refuse(`the app wrote "${text}" (line ${steps[k].line}) before the camera's "< ${steps[early].text}" `
                + `(line ${steps[early].line}), which came first on the bench`)
        }
        unsent.forEach(i => { crossedAt[i] = now() })
        happenedAt[k] = now()
        wakeIn(0)
    }

    const report = (message: string): Error => {
        const k = nextWrite()
        const next = k >= steps.length ? ['The fixture has no write left.']
            : message.includes(`(line ${steps[k].line})`) ? []
            : [`The fixture's next write: "> ${steps[k].text}" (line ${steps[k].line}).`]
        const last = timeline.slice(-8).map(e => `  ${(e.at / 1000).toFixed(3).padStart(8)} ${e.dir} ${e.text}`)
        return new Error([`Bench replay: ${message}.`, ...next, 'Last steps played:', ...last].join('\n'))
    }

    jest.spyOn(transport, 'writeToDevice').mockImplementation(onWrite)

    /**
     * Run `flow` against the camera, advancing the fake clock until it ends,
     * and resolve what it resolved. Rejects with the replay's own failure first,
     * then with any write of the fixture the flow never made, then with the
     * flow's own error. Camera lines after the flow ended are not sent.
     */
    async function play<T>(flow: () => Promise<T>, { budgetMs = DEFAULT_BUDGET_MS } = {}): Promise<T> {
        startedAt = now()
        wakeIn(0)
        const outcome: { done: boolean; value?: T; error?: unknown; threw: boolean } = { done: false, threw: false }
        flow().then(
            value => { outcome.value = value; outcome.done = true },
            error => { outcome.error = error; outcome.threw = true; outcome.done = true },
        )
        try {
            while (!outcome.done && !failure) {
                if (now() - startedAt > budgetMs) throw report(`the flow was still running after ${budgetMs / 1000} s of camera time`)
                if (jest.getTimerCount() === 0) {
                    await jest.advanceTimersByTimeAsync(0)
                    if (!outcome.done && !failure) throw report('the flow is waiting, and no camera line or timer is due to wake it')
                    break
                }
                await jest.advanceTimersToNextTimerAsync()
            }
            if (failure) throw report(failure)
            const k = nextWrite()
            if (k < steps.length) throw report(`the flow ended without writing "${steps[k].text}" (line ${steps[k].line})`)
            if (outcome.threw) throw outcome.error
            return outcome.value as T
        } finally {
            if (timer) clearTimeout(timer)
            timer = null
            bleTransport.clearAll()
            rxRouter.clearBuffer(id)
        }
    }

    /** When the `nth` step like `step` ("> AI setdid *", "< Sleep") happened, in ms from the start of `play`. */
    const at = (step: string, nth = 1): number => {
        const dir = step.trim()[0]
        const pattern = stepPattern(step.trim().slice(1).trim())
        const found = timeline.filter(e => e.dir === dir && pattern.test(e.text))[nth - 1]
        if (!found) throw new Error(`Bench replay: "${step}" happened fewer than ${nth} time(s)`)
        return found.at
    }

    return { peripheral, play, timeline, at }
}
