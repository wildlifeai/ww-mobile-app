import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'
import * as Location from 'expo-location'

import { useGPSLocation } from '../useGPSLocation'

/**
 * With Google's Location Accuracy off, expo-location shows Google's "turn on
 * Location Accuracy" dialog for every request that does not pass
 * mayShowUserSettingsDialog: false. The device screen may show it once, on its
 * first high-accuracy request, and never again on that screen (#660).
 */

jest.mock('expo-location', () => ({
	Accuracy: { High: 4, Balanced: 3 },
	getForegroundPermissionsAsync: jest.fn(),
	requestForegroundPermissionsAsync: jest.fn(),
	getLastKnownPositionAsync: jest.fn(),
	getCurrentPositionAsync: jest.fn(),
	watchPositionAsync: jest.fn(),
}))
jest.mock('../../redux', () => ({ useAppDispatch: () => jest.fn() }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logError: jest.fn() }))

const permission = Location.getForegroundPermissionsAsync as jest.Mock
const lastKnown = Location.getLastKnownPositionAsync as jest.Mock
const position = Location.getCurrentPositionAsync as jest.Mock
const watch = Location.watchPositionAsync as jest.Mock

const options = (mock: jest.Mock) => mock.mock.calls.map(([o]) => o)

beforeEach(() => {
	jest.clearAllMocks()
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	permission.mockResolvedValue({ status: 'granted' })
	lastKnown.mockResolvedValue(null)
	// The user said No, thanks: high accuracy and balanced both fail
	position.mockRejectedValue(new Error('Location settings unsatisfied'))
	watch.mockResolvedValue({ remove: jest.fn() })
})

describe('Google Location Accuracy dialog on the device screen', () => {
	it('may show on the first high-accuracy request, never on the balanced fallback', async () => {
		const { result } = await renderHook(() => useGPSLocation())

		await act(async () => { await result.current.getLocation({ showAlert: false }) })

		expect(options(position)).toEqual([
			expect.objectContaining({ accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: true }),
			expect.objectContaining({ accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: false }),
		])
	})

	it('does not show again on a later request from the same screen', async () => {
		const { result } = await renderHook(() => useGPSLocation())

		await act(async () => { await result.current.getLocation({ showAlert: false }) })
		await act(async () => { await result.current.getLocation({ showAlert: false }) })

		const high = options(position).filter(o => o.accuracy === Location.Accuracy.High)
		expect(high.map(o => o.mayShowUserSettingsDialog)).toEqual([true, false])
	})

	it('never shows for tracking', async () => {
		const { result } = await renderHook(() => useGPSLocation())

		await act(async () => { await result.current.startGeolocation() })

		expect(options(watch)).toEqual([expect.objectContaining({ mayShowUserSettingsDialog: false })])
	})
})
