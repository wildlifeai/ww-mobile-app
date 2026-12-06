import { renderHook, act } from '@testing-library/react-native'
import * as Location from 'expo-location'

import { useLocation } from '../useLocation'

/**
 * The Map tab never asks for Google's Location Accuracy, and does not retry a
 * failed first fix on its own. Before #660 a No, thanks failed the request,
 * the auto-fetch ran again, and the dialog came straight back.
 */

jest.mock('expo-location', () => ({
	Accuracy: { Lowest: 1, Low: 2, Balanced: 3, High: 4, Highest: 5, BestForNavigation: 6 },
	PermissionStatus: { GRANTED: 'granted', DENIED: 'denied', UNDETERMINED: 'undetermined' },
	getForegroundPermissionsAsync: jest.fn(),
	requestForegroundPermissionsAsync: jest.fn(),
	getCurrentPositionAsync: jest.fn(),
	watchPositionAsync: jest.fn(),
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logError: jest.fn() }))

const permission = Location.getForegroundPermissionsAsync as jest.Mock
const position = Location.getCurrentPositionAsync as jest.Mock
const watch = Location.watchPositionAsync as jest.Mock

beforeEach(() => {
	jest.clearAllMocks()
	permission.mockResolvedValue({ status: 'granted', canAskAgain: true })
	position.mockRejectedValue(new Error('Location settings unsatisfied'))
	watch.mockResolvedValue({ remove: jest.fn() })
})

describe('Map tab location requests', () => {
	it('asks once for a first fix without the dialog, and does not retry when it fails', async () => {
		await renderHook(() => useLocation())
		// Let the permission check, the auto-fetch and its failure settle
		for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })

		expect(position).toHaveBeenCalledTimes(1)
		expect(position).toHaveBeenCalledWith(expect.objectContaining({ mayShowUserSettingsDialog: false }))
	})

	it('tracks without the dialog', async () => {
		const { result } = await renderHook(() => useLocation())
		await act(async () => { await Promise.resolve() })

		await act(async () => { await result.current.startTracking({ accuracy: 'high' }) })

		expect(watch).toHaveBeenCalledWith(
			expect.objectContaining({ mayShowUserSettingsDialog: false }),
			expect.any(Function),
		)
	})
})
