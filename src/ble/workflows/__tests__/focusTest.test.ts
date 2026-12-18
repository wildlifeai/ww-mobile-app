import AsyncStorage from '@react-native-async-storage/async-storage'

import { runFocusTest, colourCameraPlan, FocusTestDeps, FocusTestSession, FocusPhoto, NO_COLOUR_CAMERA } from '../focusTest'
import type { CommandContext } from '../../protocol/commandRegistry'
import { keepAwake } from '../../session/keepAwake'
import { FOCUS_POSITIONS } from '../../../utils/deviceCheck/lensSweep'

// An in-memory store, as the Device Check's test uses: keepAwake writes its
// owed restore to it.
jest.mock('@react-native-async-storage/async-storage', () => {
    const store = new Map<string, string>()
    return {
        __esModule: true,
        default: {
            setItem: async (key: string, value: string) => { store.set(key, value) },
            getItem: async (key: string) => store.get(key) ?? null,
            removeItem: async (key: string) => { store.delete(key) },
            clear: async () => { store.clear() },
        },
    }
})
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
// The download sends `AI txfile` through the session, so the fake camera
// records it in order, and reports the size the way the camera's
// `N bytes in FILE` reply does.
const mockSizes = new Map<string, number>()
jest.mock('../downloadPhoto', () => ({
    downloadPhoto: jest.fn(async (session: any, _deviceId: string, name: string) => {
        const { commandRegistry } = jest.requireActual('../../protocol/commandRegistry')
        await session.execute(() => commandRegistry.txfile(name))
        return { uri: `file:///cache/${name}`, bytes: mockSizes.get(name) ?? null }
    }),
}))

const DEVICE = 'AA:BB:CC:DD:EE:FF'

/**
 * A free lens on a subject sharp near code 464, about 1.7 m by the 309 research: a
 * made-up curve, falling to the same size well away from it. Written over codes
 * rather than a table, so a retune of `FOCUS_POSITIONS` keeps these tests.
 */
const SUBJECT_CODE = 464
const freeLens = (code: number) => Math.round(22000 + 32000 * Math.exp(-(((code - SUBJECT_CODE) / 48) ** 2)))
/** The code in the test's list nearest the subject's, which the verdict should name */
const SHARPEST = FOCUS_POSITIONS.reduce((a, b) => (Math.abs(b - SUBJECT_CODE) < Math.abs(a - SUBJECT_CODE) ? b : a))
const fileOf = (shot: number) => `F${String(shot).padStart(6, '0')}.JPG`

const LABEL = { RP3: 'RP3 (day/colour)', HM0360: 'HM0360 (night/IR)', none: '' } as const

interface FakeOptions {
    /** The image running at the start */
    start?: 'RP3' | 'HM0360'
    /** What the other slot holds; the colour image by default */
    other?: keyof typeof LABEL
    /** The running slot is not labelled, though its image is `start` */
    runningUnlabelled?: boolean
    /** Photo size at a lens position, on the colour camera */
    sizeAt?: (position: number) => number
    /** The lens driver's own failure, as the RP3 image says it */
    vcmFails?: string
    /** The transfer of this photo (1-based, warm-ups not counted) never arrives */
    transferFailsOn?: number
    /** The colour photo starts and never finishes */
    captureHangs?: boolean
    /** The switch back to the black & white image does not happen */
    switchBackFails?: boolean
}

/**
 * A WW500 that answers the commands the test sends, by name, with the values
 * the registry would parse out of its replies: the Device Check's fake, cut to
 * the commands this test sends.
 */
const fakeDevice = (opts: FakeOptions = {}) => {
    const ops = Array.from({ length: 37 }, () => '0')
    ops[8] = '1000'
    ops[10] = '1'
    ops[18] = '0'

    let running: 'RP3' | 'HM0360' = opts.start ?? 'RP3'
    const slots = { A: opts.start ?? 'RP3', B: opts.other ?? 'RP3' } as Record<'A' | 'B', keyof typeof LABEL>
    let lens = 0
    let next = 0
    let shots = 0
    let transfers = 0
    const sent: string[] = []
    const sizeAt = opts.sizeAt ?? freeLens

    const execute = jest.fn(async <T,>(ctor: () => CommandContext<T>): Promise<T> => {
        const cmd = ctor().build()
        sent.push(cmd)
        const reply = (value: unknown) => value as T
        const words = cmd.split(' ')

        if (cmd === 'AI slots') {
            const activeSlot = running === slots.A ? 0 : 1
            const label = opts.runningUnlabelled ? '' : LABEL[running]
            return reply({ activeSlot, running: label, slotA: activeSlot === 0 ? label : LABEL[slots.A], slotB: activeSlot === 1 ? label : LABEL[slots.B], autoSwitch: false })
        }
        if (cmd === 'AI getop -1') return reply(ops.slice())
        if (cmd === 'AI dpd') return reply(true)
        if (cmd.startsWith('AI setop ')) { ops[+words[2]] = words[3]; return reply(true) }
        if (cmd.startsWith('AI vcm ')) {
            if (running !== 'RP3') throw new Error('vcm failed: Unrecognised command')
            if (opts.vcmFails) throw new Error(`vcm failed: ${opts.vcmFails}`)
            lens = +words[2]
            return reply(lens)
        }
        if (cmd.startsWith('AI capture ')) {
            if (opts.captureHangs) throw new Error('TIMEOUT')
            const count = +words[2]
            let name = ''
            for (let i = 0; i < count; i++) {
                name = `F${String(next++).padStart(6, '0')}.JPG`
                mockSizes.set(name, running === 'RP3' ? sizeAt(lens) : 20000)
            }
            if (count === 1) shots++
            return reply(name)
        }
        if (cmd.startsWith('AI txfile ')) {
            if (++transfers === opts.transferFailsOn) throw new Error('Transfer stalled')
            return reply(true)
        }
        throw new Error(`fake device does not know "${cmd}"`)
    })

    const session: FocusTestSession = {
        execute: execute as FocusTestSession['execute'],
        getOps: jest.fn(async () => ops.slice()),
        waitForSleep: jest.fn(async (_ms?: number) => true),
    }
    const switchCamera = jest.fn(async (target: 'RP3' | 'HM0360') => {
        if (target === 'RP3' && !Object.values(slots).includes('RP3')) return false
        if (target !== 'RP3' && opts.switchBackFails) return false
        running = target
        return true
    })

    return { session, switchCamera, ops, sent, running: () => running, shots: () => shots }
}

const run = async (device: ReturnType<typeof fakeDevice>, overrides: Partial<FocusTestDeps> = {}) => {
    const shown: FocusPhoto[] = []
    const report = await runFocusTest({
        session: device.session,
        deviceId: DEVICE,
        switchCamera: device.switchCamera,
        instruct: jest.fn(),
        onPhoto: (photo) => shown.push(photo),
        cancelled: () => false,
        ...overrides,
    })
    return { report, shown }
}

/** The commands after the warm-ups: the sweep itself. */
const sweepOf = (sent: string[]) => sent.slice(sent.findIndex(c => c.startsWith('AI capture 3 ')) + 1)

describe('runFocusTest', () => {
    beforeEach(async () => {
        keepAwake.clear()
        await AsyncStorage.clear()
        mockSizes.clear()
    })

    it('takes a photo straight after each lens move, at every code, and transfers it', async () => {
        const device = fakeDevice()
        await run(device)

        // The first move goes before the warm-ups, which settle the exposure.
        const first = device.sent.indexOf(`AI vcm ${FOCUS_POSITIONS[0]}`)
        expect(device.sent[first + 1]).toBe('AI capture 3 500')
        // Then the sweep: each code, its photo, its transfer, nothing between, and nothing after.
        const expected = FOCUS_POSITIONS.flatMap((code, i) => [`AI vcm ${code}`, 'AI capture 1 500', `AI txfile ${fileOf(i + 3)}`])
        expect(sweepOf(device.sent)).toEqual([...expected, 'AI setop 8 1000'])
    })

    it('shows every photo under its position, and marks the sharpest when the lens moved', async () => {
        const device = fakeDevice()
        const { report, shown } = await run(device)

        expect(shown.map(p => p.position)).toEqual(FOCUS_POSITIONS)
        expect(report.photos).toEqual(shown)
        const at = FOCUS_POSITIONS.indexOf(SHARPEST)
        expect(shown[at]).toEqual({ position: SHARPEST, uri: `file:///cache/${fileOf(at + 3)}`, bytes: freeLens(SHARPEST) })
        expect(report.verdict).toMatchObject({ status: 'moved', sharpest: SHARPEST, message: `The lens moves. The sharpest photo is at ${SHARPEST}.` })
        expect(report.stopped).toBeNull()
        expect(report.notPutBack).toBeNull()
    })

    it('calls out a stuck lens: every photo is the same size', async () => {
        const device = fakeDevice({ sizeAt: () => 30000 })
        const { report, shown } = await run(device)

        expect(shown).toHaveLength(FOCUS_POSITIONS.length)
        expect(report.verdict?.status).toBe('stuck')
        expect(report.verdict?.message).toMatch(/^The lens did not move/)
        expect(report.verdict).not.toHaveProperty('sharpest')
    })

    it('sends the camera to sleep before the sweep on the colour image, so the 3 s timer applies at the next wake', async () => {
        const device = fakeDevice()
        await run(device)

        expect(device.switchCamera).not.toHaveBeenCalled()
        expect(device.session.waitForSleep).toHaveBeenCalledTimes(1)
        // `AI dpd` brings the sleep forward, after the writes it applies
        const dpd = device.sent.indexOf('AI dpd')
        expect(device.sent.indexOf('AI setop 8 3000')).toBeLessThan(dpd)
        expect(dpd).toBeLessThan(device.sent.indexOf(`AI vcm ${FOCUS_POSITIONS[0]}`))
        expect(device.ops[8]).toBe('1000')
        expect(keepAwake.holds(DEVICE)).toBe(false)
    })

    it('switches to the colour camera when the black & white one is running, and back at the end', async () => {
        const device = fakeDevice({ start: 'HM0360' })
        const { report } = await run(device)

        expect(report.verdict?.status).toBe('moved')
        expect(device.switchCamera.mock.calls).toEqual([['RP3'], ['HM0360']])
        expect(device.running()).toBe('HM0360')
        // The colour image refuses photos until its first sleep, so the test
        // sends it to that sleep before the first lens move (15 December 2026: 7 s waiting)
        const dpd = device.sent.indexOf('AI dpd')
        expect(dpd).toBeGreaterThan(-1)
        expect(dpd).toBeLessThan(device.sent.indexOf(`AI vcm ${FOCUS_POSITIONS[0]}`))
        expect(device.session.waitForSleep).toHaveBeenCalledTimes(1)
        // The hold is taken before the switch, so the colour image boots on it, and put back after.
        expect(device.sent.indexOf('AI setop 8 3000')).toBeGreaterThan(-1)
        expect(device.ops[8]).toBe('1000')
        expect(keepAwake.holds(DEVICE)).toBe(false)
    })

    it('says there is no colour camera on an HM0360-only unit, and writes nothing', async () => {
        const device = fakeDevice({ start: 'HM0360', other: 'HM0360' })
        const { report, shown } = await run(device)

        expect(report.stopped).toBe(NO_COLOUR_CAMERA)
        expect(report.verdict).toBeNull()
        expect(shown).toEqual([])
        expect(device.sent).toEqual(['AI slots'])
        expect(device.switchCamera).not.toHaveBeenCalled()
    })

    it('says no colour camera was found when the unlabelled other image does not start as one', async () => {
        const device = fakeDevice({ start: 'HM0360', other: 'none' })
        const { report } = await run(device)

        expect(report.stopped).toMatch(/^No colour camera found/)
        expect(device.sent.some(c => c.startsWith('AI vcm '))).toBe(false)
        expect(device.running()).toBe('HM0360')
        expect(device.ops[8]).toBe('1000')
    })

    it('stops before any photo when the running image, unlabelled, has no lens', async () => {
        const device = fakeDevice({ start: 'HM0360', runningUnlabelled: true })
        const { report } = await run(device)

        expect(report.stopped).toMatch(/cannot move the focus lens/)
        expect(device.switchCamera).not.toHaveBeenCalled()
        expect(device.sent.some(c => c.startsWith('AI capture '))).toBe(false)
        expect(device.ops[8]).toBe('1000')
    })

    it('names a lens driver that does not answer', async () => {
        const device = fakeDevice({ vcmFails: 'VCM write failed (-60)' })
        const { report } = await run(device)

        expect(report.stopped).toBe('The focus lens did not answer (VCM write failed (-60)). Its driver or cable may be faulty.')
    })

    it('puts the camera and op8 back after a stop, and sends nothing more to the lens', async () => {
        const device = fakeDevice({ start: 'HM0360' })
        let photos = 0
        const { report, shown } = await run(device, {
            onPhoto: () => { photos++ },
            cancelled: () => photos >= 3,
        })

        expect(shown).toEqual([])
        expect(report.stopped).toBe(`Stopped after 3 of ${FOCUS_POSITIONS.length} photos.`)
        expect(report.verdict).toBeNull()
        expect(device.shots()).toBe(3)
        // The first move before the warm-ups, then the first three codes only
        const moves = device.sent.filter(c => c.startsWith('AI vcm ')).map(c => +c.split(' ')[2])
        expect(moves).toEqual([FOCUS_POSITIONS[0], ...FOCUS_POSITIONS.slice(0, 3)])
        expect(device.switchCamera.mock.calls).toEqual([['RP3'], ['HM0360']])
        expect(device.ops[8]).toBe('1000')
        expect(keepAwake.holds(DEVICE)).toBe(false)
    })

    it('does not transfer a photo taken after the stop', async () => {
        const device = fakeDevice()
        // Stopped while the second photo was being taken
        const { report } = await run(device, { cancelled: () => device.shots() >= 2 })

        expect(report.stopped).toBe(`Stopped after 1 of ${FOCUS_POSITIONS.length} photos.`)
        expect(device.sent.filter(c => c.startsWith('AI txfile '))).toHaveLength(1)
    })

    it('puts the camera, op8, op10 and op18 back after a failure, and keeps the photos it had', async () => {
        const device = fakeDevice({ start: 'HM0360', transferFailsOn: 5 })
        // A stopped deployment turned the camera off, and a motion test left its no-files bit.
        device.ops[10] = '0'
        device.ops[18] = '8'
        const { report, shown } = await run(device)

        expect(report.stopped).toBe('Transfer stalled')
        expect(shown.map(p => p.position)).toEqual(FOCUS_POSITIONS.slice(0, 4))
        expect(device.sent).toEqual(expect.arrayContaining(['AI setop 10 1', 'AI setop 18 0']))
        expect(device.running()).toBe('HM0360')
        expect([device.ops[8], device.ops[10], device.ops[18]]).toEqual(['1000', '0', '8'])
        expect(keepAwake.holds(DEVICE)).toBe(false)
        expect(report.notPutBack).toBeNull()
    })

    it('says so when the photo never finishes', async () => {
        const device = fakeDevice({ captureHangs: true })
        const { report } = await run(device)

        expect(report.stopped).toBe('The camera started the photo but did not finish it.')
        expect(device.ops[8]).toBe('1000')
    })

    it('turns motion detection and time-lapse off before the sleep that starts the sweep, and back on after it (#684)', async () => {
        const device = fakeDevice()
        device.ops[7] = '900'
        device.ops[11] = '500'
        const { report } = await run(device)

        expect(report.verdict?.status).toBe('moved')
        // Off before op8's hold, so the sleep that applies the hold arms neither
        const off = Math.max(device.sent.indexOf('AI setop 7 0'), device.sent.indexOf('AI setop 11 0'))
        expect(device.sent.indexOf('AI setop 7 0')).toBeGreaterThan(-1)
        expect(off).toBeLessThan(device.sent.indexOf('AI setop 8 3000'))
        // Back after the last photo's transfer
        const lastTransfer = device.sent.map(c => c.startsWith('AI txfile ')).lastIndexOf(true)
        expect(device.sent.indexOf('AI setop 11 500')).toBeGreaterThan(lastTransfer)
        expect([device.ops[7], device.ops[11]]).toEqual(['900', '500'])
    })

    it('puts motion detection back after a failure too (#684)', async () => {
        const device = fakeDevice({ transferFailsOn: 2 })
        device.ops[11] = '500'
        const { report } = await run(device)

        expect(report.stopped).toBe('Transfer stalled')
        expect(device.sent).toContain('AI setop 11 0')
        expect(device.ops[11]).toBe('500')
    })

    it('says what it could not put back', async () => {
        const device = fakeDevice({ start: 'HM0360', transferFailsOn: 1, switchBackFails: true })
        const { report } = await run(device)

        expect(report.notPutBack).toBe('Could not put back the black & white camera.')
    })
})

describe('colourCameraPlan', () => {
    const slots = (running: string, slotA: string, slotB: string, activeSlot = 0) => ({ activeSlot, running, slotA, slotB })

    it('runs on the colour image, or on an unlabelled one, which the first lens move then tests', () => {
        expect(colourCameraPlan(slots(LABEL.RP3, LABEL.RP3, LABEL.HM0360))).toEqual({ action: 'run' })
        expect(colourCameraPlan(slots('', '', LABEL.HM0360))).toEqual({ action: 'run' })
    })

    it('switches from the black & white image to the other slot, labelled or not', () => {
        expect(colourCameraPlan(slots(LABEL.HM0360, LABEL.HM0360, LABEL.RP3))).toEqual({ action: 'switch', otherLabelled: true })
        expect(colourCameraPlan(slots(LABEL.HM0360, '', LABEL.HM0360, 1))).toEqual({ action: 'switch', otherLabelled: false })
    })

    it('stops when both slots hold the black & white image', () => {
        expect(colourCameraPlan(slots(LABEL.HM0360, LABEL.HM0360, LABEL.HM0360))).toEqual({ action: 'none' })
    })
})
