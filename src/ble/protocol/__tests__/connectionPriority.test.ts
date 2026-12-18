const mockPlatform = { OS: 'android' }
jest.mock('react-native', () => ({ get Platform() { return mockPlatform } }))
jest.mock('react-native-ble-manager', () => ({
    __esModule: true,
    default: { requestConnectionPriority: jest.fn() },
}))
jest.mock('../../../utils/logger', () => ({ log: jest.fn() }))

import BleManager from 'react-native-ble-manager'
import { requestFastInterval, releaseFastInterval, holdFastInterval, refreshFastInterval, fastIntervalHeld, clearFastIntervalHolds } from '../connectionPriority'

const request = BleManager.requestConnectionPriority as jest.Mock

beforeEach(() => {
    request.mockReset()
    request.mockResolvedValue(true)
    mockPlatform.OS = 'android'
    clearFastIntervalHolds()
})

describe('connectionPriority', () => {
    it('asks Android for high priority, then gives it back as balanced', async () => {
        await requestFastInterval('dev_a')
        releaseFastInterval('dev_a')
        expect(request.mock.calls).toEqual([['dev_a', 1], ['dev_a', 0]])
    })

    it('carries on when Android refuses the request', async () => {
        request.mockRejectedValueOnce(new Error('not connected'))
        await expect(requestFastInterval('dev_a')).resolves.toBeUndefined()
    })

    it('swallows a release after the device has gone', async () => {
        request.mockRejectedValueOnce(new Error('not connected'))
        expect(() => releaseFastInterval('dev_a')).not.toThrow()
        await Promise.resolve()
    })

    it('does nothing on iOS, where the camera sets the interval', async () => {
        mockPlatform.OS = 'ios'
        await requestFastInterval('dev_a')
        releaseFastInterval('dev_a')
        expect(request).not.toHaveBeenCalled()
    })

    describe('a hold for a whole flow', () => {
        it('asks for the fast link, keeps it through a download ending, and gives it back once', () => {
            const end = holdFastInterval('dev_a')
            releaseFastInterval('dev_a')
            expect(request.mock.calls).toEqual([['dev_a', 1]])
            end()
            end()
            expect(request.mock.calls).toEqual([['dev_a', 1], ['dev_a', 0]])
            expect(fastIntervalHeld('dev_a')).toBe(false)
        })

        it('asks again on each command while held, and not otherwise', () => {
            refreshFastInterval('dev_a')
            expect(request).not.toHaveBeenCalled()
            const end = holdFastInterval('dev_a')
            refreshFastInterval('dev_a')
            refreshFastInterval('dev_b')
            end()
            refreshFastInterval('dev_a')
            expect(request.mock.calls).toEqual([['dev_a', 1], ['dev_a', 1], ['dev_a', 0]])
        })

        it('stays fast until the last of two overlapping holds ends', () => {
            const first = holdFastInterval('dev_a')
            const second = holdFastInterval('dev_a')
            first()
            expect(fastIntervalHeld('dev_a')).toBe(true)
            second()
            expect(fastIntervalHeld('dev_a')).toBe(false)
            expect(request.mock.calls.at(-1)).toEqual(['dev_a', 0])
        })
    })
})
