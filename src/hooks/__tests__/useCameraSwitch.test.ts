import { act, renderHook } from '@testing-library/react-native'

import { useCameraSwitch } from '../useCameraSwitch'
import { createBleSession } from '../../ble/session/createBleSession'

jest.mock('../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const RP3 = 'RP3 (day/colour)'
const HM0360 = 'HM0360 (night/IR)'
const SLOT_FAILED = 'Slot switch failed'

/**
 * A WW500's two firmware slots as `AI slots` and `AI switchslot` see them.
 * `images` is what each slot really holds, `labels` what it reports (a slot
 * labels itself at its image's first cold boot). `AI switchslot` moves the
 * selector, and the camera boots the selected slot at its next Sleep; with
 * `sleeps` false no Sleep is seen and it boots after `bootAfterPolls` queries
 * instead. Every command and wait is kept in `events`, in order.
 */
const fakeCamera = (start: {
    images?: [string, string]
    labels?: [string, string]
    running?: 0 | 1
    sleeps?: boolean
    wakes?: boolean
    bootAfterPolls?: number
    boots?: boolean
    refuse?: Record<string, Error>
    /** This `AI slots` query, counting from 1, times out */
    failQuery?: number
    op26?: string | null
} = {}) => {
    const cam = {
        images: [...(start.images ?? [RP3, HM0360])],
        labels: [...(start.labels ?? start.images ?? [RP3, HM0360])],
        running: start.running ?? 0,
        selector: start.running ?? 0,
        resetPending: false,
        pollsLeft: start.bootAfterPolls ?? Infinity,
    }
    const events: string[] = []
    const refuse = { ...start.refuse }
    let queries = 0
    const boot = () => {
        if (start.boots === false) return
        cam.running = cam.selector
        cam.labels[cam.selector] = cam.images[cam.selector]
        cam.resetPending = false
    }
    const execute = jest.fn(async (build: () => any) => {
        const line: string = build().build()
        events.push(line)
        if (refuse[line]) {
            const error = refuse[line]
            delete refuse[line]
            throw error
        }
        if (line === 'AI slots') {
            if (++queries === start.failQuery) throw new Error('TIMEOUT')
            if (cam.resetPending && --cam.pollsLeft <= 0) boot()
            return {
                activeSlot: cam.selector,
                running: cam.images[cam.running],
                slotA: cam.labels[0],
                slotB: cam.labels[1],
                autoSwitch: false,
            }
        }
        if (line === 'AI switchslot') {
            cam.selector = cam.selector === 0 ? 1 : 0
            cam.resetPending = true
            return { newSlot: cam.selector, variant: cam.labels[cam.selector] }
        }
        throw new Error(`unexpected ${line}`)
    })
    const waitForSleep = jest.fn(async (ms: number) => {
        events.push(`Sleep (${ms} ms)`)
        if (start.sleeps === false) return false
        if (cam.resetPending) boot()
        return true
    })
    const waitForWake = jest.fn(async (ms: number) => {
        events.push(`Wake (${ms} ms)`)
        return start.wakes !== false
    })
    const getOps = jest.fn(async () => {
        if (start.op26 === null) throw new Error('TIMEOUT')
        return Array.from({ length: 39 }, (_, index) => (index === 26 ? start.op26 ?? '0' : '0'))
    })
    ;(createBleSession as jest.Mock).mockReturnValue({ execute, waitForSleep, waitForWake, getOps })
    return { cam, events, getOps }
}

const device = { id: 'AA:BB', name: 'WILD-SIFK', connected: true } as any

const mount = (options: Partial<Parameters<typeof useCameraSwitch>[0]> = {}) =>
    renderHook(() => useCameraSwitch({ device, ...options }))

describe('useCameraSwitch.refresh', () => {
    it('reads the running camera, the camera in the other slot, and whether the light switches it', async () => {
        fakeCamera({ running: 1, op26: '1' })
        const { result } = await mount()

        await act(() => result.current.refresh())

        expect(result.current.activeCamera).toBe('HM0360')
        expect(result.current.otherSlotCamera).toBe('RP3')
        expect(result.current.autoSwitchOn).toBe(true)
        expect(result.current.isBusy).toBe(false)
        expect(result.current.stage).toBe('')
    })

    it('leaves the cameras unknown when the slots cannot be read, and still reads op26', async () => {
        const { getOps } = fakeCamera({ refuse: { 'AI slots': new Error('Unrecognised') } })
        const { result } = await mount()

        await act(() => result.current.refresh())

        expect(result.current.activeCamera).toBe('unknown')
        expect(result.current.otherSlotCamera).toBe('unknown')
        expect(getOps).toHaveBeenCalled()
        expect(result.current.autoSwitchOn).toBe(false)
        expect(result.current.isBusy).toBe(false)
    })

    it('leaves automatic switching unknown when op26 cannot be read', async () => {
        fakeCamera({ op26: null })
        const { result } = await mount()

        await act(() => result.current.refresh())

        expect(result.current.activeCamera).toBe('RP3')
        expect(result.current.autoSwitchOn).toBeNull()
    })
})

describe('useCameraSwitch.switchTo', () => {
    // Nothing may go between `switchslot` and the Sleep: every command restarts
    // the inactivity timer, and polling held the reset off on 3 September 2026
    it('sends switchslot, waits for the Sleep and the Wake sending nothing, then checks once', async () => {
        const { events } = fakeCamera()
        const stages: string[] = []
        const { result } = await mount({ onStage: (stage) => stages.push(stage) })

        let switched: boolean | undefined
        await act(async () => { switched = await result.current.switchTo('HM0360') })

        expect(switched).toBe(true)
        expect(events).toEqual(['AI slots', 'AI switchslot', 'Sleep (30000 ms)', 'Wake (15000 ms)', 'AI slots'])
        expect(result.current.activeCamera).toBe('HM0360')
        expect(result.current.otherSlotCamera).toBe('RP3')
        expect(stages).toEqual([
            'Checking cameras…',
            'Switching to HM0360…',
            'Waiting for the camera to sleep, then restart (up to 30 s)…',
            'Camera restarting…',
            'Checking the camera (1/4)…',
        ])
        expect(result.current.isBusy).toBe(false)
        expect(result.current.stage).toBe('')
    })

    it('does nothing more when the camera already runs the one asked for', async () => {
        const { events } = fakeCamera({ running: 1 })
        const { result } = await mount()

        let switched: boolean | undefined
        await act(async () => { switched = await result.current.switchTo('HM0360') })

        expect(switched).toBe(true)
        expect(events).toEqual(['AI slots'])
    })

    it('refuses when the other slot holds the same camera, and says to update the firmware', async () => {
        const { events } = fakeCamera({ images: [RP3, RP3] })
        const onError = jest.fn()
        const { result } = await mount({ onError })

        let switched: boolean | undefined
        await act(async () => { switched = await result.current.switchTo('HM0360') })

        expect(switched).toBe(false)
        expect(events).toEqual(['AI slots'])
        expect(onError).toHaveBeenCalledWith(new Error(
            'The other firmware slot holds RP3, not HM0360. Load the HM0360 image via a firmware update first.'
        ))
    })

    // A slot labels itself only when its image first boots, and that can be
    // missed; the firmware refuses a slot without a valid image itself
    it('switches to an unlabelled slot and confirms the camera that boots', async () => {
        const { events } = fakeCamera({ labels: [RP3, 'unknown'] })
        const { result } = await mount()

        let switched: boolean | undefined
        await act(async () => { switched = await result.current.switchTo('HM0360') })

        expect(switched).toBe(true)
        expect(events).toContain('AI switchslot')
        expect(result.current.activeCamera).toBe('HM0360')
    })

    it('reports the firmware refusing the switch, and waits for nothing', async () => {
        const { events } = fakeCamera({ refuse: { 'AI switchslot': new Error(SLOT_FAILED) } })
        const onError = jest.fn()
        const { result } = await mount({ onError })

        let switched: boolean | undefined
        await act(async () => { switched = await result.current.switchTo('HM0360') })

        expect(switched).toBe(false)
        expect(events).toEqual(['AI slots', 'AI switchslot'])
        expect(onError).toHaveBeenCalledWith(new Error(SLOT_FAILED))
        expect(result.current.isBusy).toBe(false)
    })

    it('polls every 5 s when no Sleep is seen, and stops at the first poll that shows the new camera', async () => {
        const { events } = fakeCamera({ sleeps: false, bootAfterPolls: 2 })
        const { result } = await mount()

        let outcome: Promise<boolean> = Promise.resolve(false)
        await act(async () => { outcome = result.current.switchTo('HM0360') })
        expect(events).toEqual(['AI slots', 'AI switchslot', 'Sleep (30000 ms)'])

        await act(() => jest.advanceTimersByTimeAsync(4999))
        expect(events).toHaveLength(3)

        await act(() => jest.advanceTimersByTimeAsync(1))
        await act(() => jest.advanceTimersByTimeAsync(5000))

        await expect(outcome).resolves.toBe(true)
        expect(events).toEqual(['AI slots', 'AI switchslot', 'Sleep (30000 ms)', 'AI slots', 'AI slots'])
    })

    it('keeps polling through a query that fails while the camera restarts', async () => {
        // No Wake seen, and the first query after the switch finds the camera mid-reset
        const { events } = fakeCamera({ wakes: false, failQuery: 2 })
        const { result } = await mount()

        let outcome: Promise<boolean> = Promise.resolve(false)
        await act(async () => { outcome = result.current.switchTo('HM0360') })
        await act(() => jest.advanceTimersByTimeAsync(10000))

        await expect(outcome).resolves.toBe(true)
        expect(events).toEqual(['AI slots', 'AI switchslot', 'Sleep (30000 ms)', 'Wake (15000 ms)', 'AI slots', 'AI slots'])
    })

    it('fails after four checks when the camera does not come back on the one asked for', async () => {
        const { events } = fakeCamera({ boots: false })
        const onError = jest.fn()
        const { result } = await mount({ onError })

        let outcome: Promise<boolean> = Promise.resolve(true)
        await act(async () => { outcome = result.current.switchTo('HM0360') })
        await act(() => jest.advanceTimersByTimeAsync(15000))

        await expect(outcome).resolves.toBe(false)
        expect(events.slice(4)).toEqual(['AI slots', 'AI slots', 'AI slots', 'AI slots'])
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('Device did not come back running HM0360.'),
        }))
        expect(result.current.isBusy).toBe(false)
    })

    it('stops polling once the screen has gone', async () => {
        const { events } = fakeCamera({ sleeps: false })
        const { result, unmount } = await mount()

        let outcome: Promise<boolean> = Promise.resolve(true)
        await act(async () => { outcome = result.current.switchTo('HM0360') })
        await unmount()
        await jest.advanceTimersByTimeAsync(20000)

        await expect(outcome).resolves.toBe(false)
        // The poll already waiting runs, and no other
        expect(events.slice(3)).toEqual(['AI slots'])
    })

    it('does nothing without a camera, or for an unknown one', async () => {
        const { events } = fakeCamera()
        const onError = jest.fn()
        const { result } = await mount({ onError })
        const { result: noDevice } = await renderHook(() => useCameraSwitch({ device: undefined, onError }))

        let unknown: boolean | undefined
        let missing: boolean | undefined
        await act(async () => {
            unknown = await result.current.switchTo('unknown')
            missing = await noDevice.current.switchTo('RP3')
        })

        expect(unknown).toBe(false)
        expect(missing).toBe(false)
        expect(onError).toHaveBeenCalledWith(new Error('No device connected'))
        expect(events).toEqual([])
    })
})
