import { Alert } from 'react-native'
import { act, renderHook } from '@testing-library/react-native'

import { useDeviceSettings } from '../useDeviceSettings'
import { createBleSession } from '../../ble/session/createBleSession'
import { executeResetToDefaults } from '../../ble/workflows/resetToDefaults'

jest.mock('../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../ble/workflows/resetToDefaults', () => ({ executeResetToDefaults: jest.fn() }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/** An op table of 39 values (op0 to op38), each '0' unless given */
const opTable = (values: Record<number, string> = {}): string[] =>
    Array.from({ length: 39 }, (_, index) => values[index] ?? '0')

/**
 * One BLE session to a camera holding `ops`, or failing to read them. Every
 * write is kept in `sent` as the line the camera receives; a line in `refuse`
 * fails with that error, once.
 */
const camera = (ops: string[] | Error, refuse: Record<string, Error> = {}) => {
    const sent: string[] = []
    const execute = jest.fn(async (build: () => any) => {
        const line: string = build().build()
        if (line === 'AI getop -1') {
            if (ops instanceof Error) throw ops
            return [...ops]
        }
        sent.push(line)
        const error = refuse[line]
        if (error) {
            delete refuse[line]
            throw error
        }
        return true
    })
    const session = { execute }
    ;(createBleSession as jest.Mock).mockReturnValue(session)
    return { sent, session }
}

const connected = () => ({ id: 'AA:BB', name: 'WILD-CAAE', connected: true }) as any

const mount = (options?: Parameters<typeof useDeviceSettings>[0]) => renderHook(() => useDeviceSettings(options))

describe('useDeviceSettings.updateSettings', () => {
    it('writes each setting to its op, and never op10, which the firmware keeps at 1', async () => {
        const { sent } = camera(opTable())
        const onSettingsUpdated = jest.fn()
        const { result } = await mount({ onSettingsUpdated })

        await act(() => result.current.updateSettings(connected(), {
            numPictures: 3,
            pictureInterval: 1500,
            timelapseInterval: 60,
            intervalBeforeDpd: 2000,
            ledBrightness: 40,
            motionDetectInterval: 1000,
            flashDuration: 150,
            flashLed: 2,
            mdFlashLed: 1,
            mdFlashBrightness: 50,
            aeDarkThreshold: 70,
            aeCheckInterval: 15,
            wbRedGain: 300,
            wbBlueGain: 330,
        }))

        expect(sent).toEqual([
            'AI setop 5 3',
            'AI setop 6 1500',
            'AI setop 7 60',
            'AI setop 8 2000',
            'AI setop 9 40',
            'AI setop 11 1000',
            'AI setop 12 150',
            'AI setop 13 2',
            'AI setop 21 1',
            'AI setop 22 50',
            'AI setop 23 70',
            'AI setop 24 15',
            'AI setop 27 300',
            'AI setop 28 330',
        ])
        expect(onSettingsUpdated).toHaveBeenCalledTimes(1)
        expect(result.current.isUpdating).toBe(false)
    })

    it('skips a setting the camera already holds', async () => {
        const { sent } = camera(opTable({ 5: '3', 13: '2' }))
        const { result } = await mount()

        await act(() => result.current.updateSettings(connected(), { numPictures: 3, pictureInterval: 1500, flashLed: 2 }))

        expect(sent).toEqual(['AI setop 6 1500'])
    })

    it('writes every setting when the op table cannot be read first', async () => {
        const { sent } = camera(new Error('TIMEOUT'))
        const { result } = await mount()

        await act(() => result.current.updateSettings(connected(), { numPictures: 1, flashLed: 0 }))

        expect(sent).toEqual(['AI setop 5 1', 'AI setop 13 0'])
    })

    it('writes nothing to a camera that is not connected, and says so', async () => {
        camera(opTable())
        const onError = jest.fn()
        const { result } = await mount({ onError })

        await act(() => result.current.updateSettings({ ...connected(), connected: false }, { numPictures: 3 }))

        expect(onError).toHaveBeenCalledWith(new Error('No device connected'))
        expect(createBleSession).not.toHaveBeenCalled()
    })

    it('stops at the first refused write and reports it, not success', async () => {
        const refusal = new Error('Error: 99999 is not a valid value for op 6.')
        const { sent } = camera(opTable(), { 'AI setop 6 99999': refusal })
        const onError = jest.fn()
        const onSettingsUpdated = jest.fn()
        const { result } = await mount({ onError, onSettingsUpdated })

        await act(() => result.current.updateSettings(connected(), { numPictures: 3, pictureInterval: 99999, timelapseInterval: 60 }))

        expect(sent).toEqual(['AI setop 5 3', 'AI setop 6 99999'])
        expect(onError).toHaveBeenCalledWith(refusal)
        expect(onSettingsUpdated).not.toHaveBeenCalled()
        expect(result.current.isUpdating).toBe(false)
    })

    it('shows an alert for a failed write when the screen handles no errors itself', async () => {
        camera(opTable(), { 'AI setop 5 3': new Error('TIMEOUT') })
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
        const { result } = await mount()

        await act(() => result.current.updateSettings(connected(), { numPictures: 3 }))

        expect(alert).toHaveBeenCalledWith('Error', 'Failed to update device settings')
    })

    it('stops writing when the camera disconnects part way', async () => {
        const device = connected()
        const { sent, session } = camera(opTable())
        const execute = session.execute.getMockImplementation()!
        session.execute.mockImplementation(async (build: () => any) => {
            const reply = await execute(build)
            if (build().build().startsWith('AI setop')) device.connected = false
            return reply
        })
        const onError = jest.fn()
        const { result } = await mount({ onError })

        await act(() => result.current.updateSettings(device, { numPictures: 3, pictureInterval: 1500 }))

        expect(sent).toEqual(['AI setop 5 3'])
        expect(onError).toHaveBeenCalledWith(new Error('Update cancelled: Device disconnected or component unmounted'))
    })

    it('writes nothing once the screen has gone', async () => {
        const { sent } = camera(opTable())
        const onError = jest.fn()
        const { result, unmount } = await mount({ onError })
        const { updateSettings } = result.current
        await unmount()

        await act(() => updateSettings(connected(), { numPictures: 3 }))

        expect(sent).toEqual([])
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Update cancelled') }))
    })
})

describe('useDeviceSettings.quiesceDevice', () => {
    it('stops motion and timelapse captures, then makes sure the camera is on', async () => {
        const { sent } = camera(opTable({ 7: '60', 10: '0', 11: '1000' }))
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected()))

        expect(sent).toEqual(['AI setop 11 0', 'AI setop 7 0', 'AI setop 10 1'])
    })

    it('writes nothing the camera already holds', async () => {
        const { sent } = camera(opTable({ 10: '1' }))
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected()))

        expect(sent).toEqual([])
    })

    it('writes all three when the op table cannot be read', async () => {
        const { sent } = camera(new Error('TIMEOUT'))
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected()))

        expect(sent).toEqual(['AI setop 11 0', 'AI setop 7 0', 'AI setop 10 1'])
    })

    it('leaves the camera enable alone when ending a deployment', async () => {
        const { sent } = camera(opTable({ 10: '0', 11: '500' }))
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected(), { isEndDeployment: true }))

        expect(sent).toEqual(['AI setop 11 0'])
    })

    // The end of a deployment hands in its own capped session and the op
    // table it has read, so the quiesce neither opens a second session nor
    // reads the table again (#293)
    it("uses the caller's session and op table and reads nothing itself", async () => {
        const { sent, session } = camera(opTable())
        ;(createBleSession as jest.Mock).mockClear()
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected(), {
            isEndDeployment: true,
            sessionScope: session,
            cachedOps: opTable({ 7: '900' }),
        }))

        expect(createBleSession).not.toHaveBeenCalled()
        expect(session.execute.mock.calls.map(([build]) => build().build())).toEqual(['AI setop 7 0'])
        expect(sent).toEqual(['AI setop 7 0'])
    })

    it('goes on to the camera enable after a failed write that is not a lost link, then rejects', async () => {
        const { sent } = camera(opTable({ 7: '60', 10: '0' }), { 'AI setop 7 0': new Error('TIMEOUT') })
        const { result } = await mount()

        let thrown: unknown
        await act(async () => {
            await result.current.quiesceDevice(connected()).catch((e) => { thrown = e })
        })

        expect(sent).toEqual(['AI setop 7 0', 'AI setop 10 1'])
        expect(thrown).toEqual(new Error('Quiesce incomplete: could not clear op 7'))
    })

    // #607: a camera with either interval still set goes on taking pictures,
    // so one timing out must not skip the other, nor end in success
    it.each([
        ['op 11', ['AI setop 11 0']],
        ['op 7', ['AI setop 7 0']],
        ['op 11 and op 7', ['AI setop 11 0', 'AI setop 7 0']],
    ])('sends both interval writes when %s times out, then rejects naming it', async (ops, lines) => {
        const timeouts = Object.fromEntries(lines.map((line) => [line, new Error('TIMEOUT')]))
        const { sent } = camera(opTable({ 7: '60', 11: '1000' }), timeouts)
        const { result } = await mount()

        let thrown: unknown
        await act(async () => {
            await result.current.quiesceDevice(connected(), { isEndDeployment: true }).catch((e) => { thrown = e })
        })

        expect(sent).toEqual(['AI setop 11 0', 'AI setop 7 0'])
        expect(thrown).toEqual(new Error(`Quiesce incomplete: could not clear ${ops}`))
    })

    it('sends the camera enable once more when the first one fails', async () => {
        const { sent } = camera(opTable({ 10: '0' }), { 'AI setop 10 1': new Error('TIMEOUT') })
        const { result } = await mount()

        await act(() => result.current.quiesceDevice(connected()))

        expect(sent).toEqual(['AI setop 10 1', 'AI setop 10 1'])
    })

    it.each([
        ['clearing the intervals', opTable({ 11: '1000' }), 'AI setop 11 0', 'Device disconnected'],
        ['enabling the camera', opTable({ 10: '0' }), 'AI setop 10 1', 'Peripheral not found'],
        ['enabling the camera', opTable({ 10: '0' }), 'AI setop 10 1', 'Session Reset: queue cleared'],
    ])('throws a lost link while %s to the caller and writes nothing after it', async (_step, ops, line, message) => {
        const { sent } = camera(ops, { [line]: new Error(message) })
        const { result } = await mount()

        let thrown: unknown
        await act(async () => {
            await result.current.quiesceDevice(connected()).catch((e) => { thrown = e })
        })

        expect(thrown).toEqual(new Error(message))
        expect(sent).toEqual([line])
    })

    it('does nothing for a camera that is not connected', async () => {
        camera(opTable())
        const { result } = await mount()

        await act(() => result.current.quiesceDevice({ ...connected(), connected: false }))

        expect(createBleSession).not.toHaveBeenCalled()
    })
})

describe('useDeviceSettings.resetToDefaults', () => {
    it('runs the factory reset on a session for the camera and stops it if the camera goes', async () => {
        const device = connected()
        const { session } = camera(opTable())
        let options: any
        let finish: () => void = () => {}
        ;(executeResetToDefaults as jest.Mock).mockImplementation((_session, given) => {
            options = given
            return new Promise<void>((resolve) => { finish = resolve })
        })
        const onProgress = jest.fn()
        const { result } = await mount()

        let reset: Promise<void> = Promise.resolve()
        await act(async () => { reset = result.current.resetToDefaults(device, onProgress) })

        expect(executeResetToDefaults).toHaveBeenCalledWith(session, expect.objectContaining({ onProgress }))
        expect(result.current.isUpdating).toBe(true)
        expect(options.isCancelled()).toBe(false)
        device.connected = false
        expect(options.isCancelled()).toBe(true)

        await act(async () => {
            finish()
            await reset
        })
        expect(result.current.isUpdating).toBe(false)
    })

    it('throws a failed reset to the screen', async () => {
        camera(opTable())
        ;(executeResetToDefaults as jest.Mock).mockRejectedValue(new Error('Reset cancelled'))
        const { result } = await mount()

        let thrown: unknown
        await act(async () => {
            await result.current.resetToDefaults(connected()).catch((e) => { thrown = e })
        })

        expect(thrown).toEqual(new Error('Reset cancelled'))
        expect(result.current.isUpdating).toBe(false)
    })

    it('refuses a camera that is not connected', async () => {
        const { result } = await mount()

        await expect(result.current.resetToDefaults({ ...connected(), connected: false })).rejects.toThrow('Device not connected')
        expect(executeResetToDefaults).not.toHaveBeenCalled()
    })
})
