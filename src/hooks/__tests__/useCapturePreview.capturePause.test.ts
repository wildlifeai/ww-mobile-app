import { act, renderHook } from '@testing-library/react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'

import { useCapturePreview } from '../useCapturePreview'

// An in-memory store, as the hold tests use: the pause writes what it owes there.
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
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../ble/protocol/connectionPriority', () => ({ requestFastInterval: jest.fn(async () => {}), releaseFastInterval: jest.fn() }))

/** The camera: op11 at a motion rate, and every command in the order it went. */
const mockOps: string[] = []
const mockSent: string[] = []
const mockCapture: { fails: Error | null } = { fails: null }
jest.mock('../../ble/session/createBleSession', () => ({
    createBleSession: () => ({
        getOps: jest.fn(async () => mockOps.slice()),
        waitForSleep: jest.fn(async () => true),
        execute: jest.fn(async (ctor: () => { build: () => string }) => {
            const command = ctor().build()
            mockSent.push(command)
            const setop = /^AI setop (\d+) (\d+)$/.exec(command)
            if (setop) mockOps[+setop[1]] = setop[2]
            if (command.startsWith('AI capture ')) {
                if (mockCapture.fails) throw mockCapture.fails
                return 'IMAGE001.JPG'
            }
            return true
        }),
    }),
}))

/**
 * #684: Camera View, Capture Picture and the Light Sensor screen take their
 * photo through this hook, so it runs with motion detection and time-lapse
 * off, and puts both back once txfile has been answered, or the photo failed.
 */
describe('useCapturePreview with motion detection on', () => {
    const device = { id: 'dev-1', name: 'WILD-DKOB', connected: true } as any

    beforeEach(async () => {
        await AsyncStorage.clear()
        mockOps.splice(0, mockOps.length, ...Array.from({ length: 37 }, () => '0'))
        mockOps[10] = '1'
        mockOps[11] = '500'
        mockSent.length = 0
        mockCapture.fails = null
    })

    it('turns it off before the capture and back on after the transfer is asked for', async () => {
        const { result, unmount } = await renderHook(() => useCapturePreview({ device }))
        await act(async () => { await result.current.startCapture() })

        expect(mockSent).toEqual(['AI setop 11 0', 'AI capture 1 500', 'AI txfile IMAGE001.JPG', 'AI setop 11 500'])
        expect(mockOps[11]).toBe('500')
        await unmount()
    })

    it('turns it back on when the photo fails', async () => {
        mockCapture.fails = new Error('Capture failed after 0 of 1 images: No frame')
        const onError = jest.fn()
        const { result, unmount } = await renderHook(() => useCapturePreview({ device, onError }))
        await act(async () => { await result.current.startCapture() })

        expect(mockSent).toEqual(['AI setop 11 0', 'AI capture 1 500', 'AI setop 11 500'])
        expect(onError).toHaveBeenCalledWith(mockCapture.fails)
        expect(mockOps[11]).toBe('500')
        await unmount()
    })
})
