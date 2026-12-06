import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'
import * as Location from 'expo-location'

import { useGPSLocation } from '../useGPSLocation'

/**
 * getLocation's own alerts can be left to the caller. Start Monitoring's "No
 * location" asks for none on Try again, and silences a request already on the
 * way while it is open, so two alerts never stack. Everyone else gets the
 * alerts as before.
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
const requestPermission = Location.requestForegroundPermissionsAsync as jest.Mock
const lastKnown = Location.getLastKnownPositionAsync as jest.Mock
const position = Location.getCurrentPositionAsync as jest.Mock

beforeEach(() => {
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	permission.mockResolvedValue({ status: 'granted' })
	lastKnown.mockResolvedValue(null)
	// No fix at high accuracy, nor at balanced
	position.mockRejectedValue(new Error('no fix'))
})

const ask = async (options?: Parameters<ReturnType<typeof useGPSLocation>['getLocation']>[0]) => {
	const { result } = await renderHook(() => useGPSLocation())
	let fix: unknown
	await act(async () => { fix = await result.current.getLocation(options) })
	return fix
}

describe('getLocation and its own alerts', () => {
	it('says "Location Error" when the phone finds no location, as before', async () => {
		expect(await ask()).toBeNull()

		expect(Alert.alert).toHaveBeenCalledWith('Location Error', expect.any(String))
	})

	it('says nothing when asked not to', async () => {
		expect(await ask({ showAlert: false })).toBeNull()

		expect(Alert.alert).not.toHaveBeenCalled()
	})

	it('says nothing about a refused permission when asked not to', async () => {
		permission.mockResolvedValue({ status: 'denied' })
		requestPermission.mockResolvedValue({ status: 'denied' })

		expect(await ask({ showAlert: false })).toBeNull()

		expect(Alert.alert).not.toHaveBeenCalled()
	})

	it('asks a function when the request fails, so a caller can silence one on the way', async () => {
		let fail!: (error: Error) => void
		position.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
		let quiet = false
		const { result } = await renderHook(() => useGPSLocation())

		let request!: Promise<unknown>
		await act(async () => { request = result.current.getLocation({ showAlert: () => !quiet }) })
		quiet = true
		await act(async () => {
			fail(new Error('no fix'))
			await request
		})

		expect(Alert.alert).not.toHaveBeenCalled()
	})
})
