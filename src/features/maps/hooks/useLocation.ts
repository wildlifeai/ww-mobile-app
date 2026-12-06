/**
 * useLocation Hook
 *
 * Manages location permissions and current user location
 * Zero dependencies - foundational hook for maps feature
 */

import { useState, useEffect, useCallback, useRef } from "react"
import * as Location from "expo-location"
import {
	LocationPermissions,
	LocationPermissionStatus,
	UserLocation,
	LocationTrackingOptions,
} from "../types"
import { log, logError } from '../../../utils/logger'


interface UseLocationReturn {
	location: UserLocation | null
	permissions: LocationPermissions
	loading: boolean
	error: string | null
	requestPermissions: () => Promise<boolean>
	getCurrentLocation: () => Promise<void>
	startTracking: (options?: LocationTrackingOptions) => Promise<void>
	stopTracking: () => void
}

export const useLocation = (): UseLocationReturn => {
	const [location, setLocation] = useState<UserLocation | null>(null)
	const [permissions, setPermissions] = useState<LocationPermissions>({
		foreground: "undetermined",
		canAskAgain: true,
	})
	const [loading, setLoading] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const subscriptionRef = useRef<Location.LocationSubscription | null>(null)
	// The auto-fetch below runs once. Retrying on every failure asked for
	// Google's Location Accuracy again after each No, thanks (#660).
	const autoFetched = useRef(false)

	/**
	 * Check current permission status
	 */
	const checkPermissions = async () => {
		try {
			const foregroundStatus = await Location.getForegroundPermissionsAsync()

			setPermissions({
				foreground: mapPermissionStatus(foregroundStatus.status),
				canAskAgain: foregroundStatus.canAskAgain,
			})
		} catch (err) {
			logError("[useLocation] Error checking permissions:", err)
			setError("Failed to check location permissions")
		}
	}

	/**
	 * Get current location (one-time)
	 */
	const getCurrentLocation = useCallback(async () => {
		if (permissions.foreground !== "granted") {
			setError("Location permission not granted")
			return
		}

		try {
			setLoading(true)
			setError(null)

			// The map works with any fix, so it never asks the user to turn on
			// Google's Location Accuracy (#660)
			const position = await Location.getCurrentPositionAsync({
				accuracy: Location.Accuracy.High,
				mayShowUserSettingsDialog: false,
			})

			setLocation({
				latitude: position.coords.latitude,
				longitude: position.coords.longitude,
				altitude: position.coords.altitude,
				accuracy: position.coords.accuracy,
				heading: position.coords.heading,
				speed: position.coords.speed,
				timestamp: position.timestamp,
			})
		} catch (err) {
			logError("[useLocation] Error getting current location:", err)
			setError("Failed to get current location")
		} finally {
			setLoading(false)
		}
	}, [permissions.foreground])

	/**
	 * Request location permissions
	 */
	const requestPermissions = useCallback(async (): Promise<boolean> => {
		try {
			setLoading(true)
			setError(null)

			const { status, canAskAgain } =
				await Location.requestForegroundPermissionsAsync()

			const permissionStatus = mapPermissionStatus(status)

			setPermissions({
				foreground: permissionStatus,
				canAskAgain,
			})

			if (permissionStatus === "granted") {
				// Automatically get current location on permission grant
				await getCurrentLocation()
				return true
			} else if (permissionStatus === "denied" && !canAskAgain) {
				setError(
					"Location permission denied. Please enable in device settings.",
				)
			} else {
				setError("Location permission not granted")
			}

			return false
		} catch (err) {
			logError("[useLocation] Error requesting permissions:", err)
			setError("Failed to request location permissions")
			return false
		} finally {
			setLoading(false)
		}
	}, [getCurrentLocation])

	/**
	 * Check current permission status on mount
	 */
	useEffect(() => {
		const initializeLocation = async () => {
			await checkPermissions()
		}

		initializeLocation()

		// Cleanup subscription on unmount
		return () => {
			if (subscriptionRef.current) {
				subscriptionRef.current.remove()
				subscriptionRef.current = null
			}
		}
	}, [])

	/**
	 * Auto-fetch location when permission becomes granted
	 */
	useEffect(() => {
		if (permissions.foreground === "granted" && !location && !loading && !autoFetched.current) {
			autoFetched.current = true
			log("[useLocation] Permission granted, auto-fetching location...")
			getCurrentLocation()
		}
	}, [permissions.foreground, location, loading, getCurrentLocation])

	/**
	 * Start continuous location tracking
	 */
	const startTracking = useCallback(
		async (options?: LocationTrackingOptions) => {
			if (permissions.foreground !== "granted") {
				setError("Location permission not granted")
				return
			}

			// Stop existing subscription if any
			if (subscriptionRef.current) {
				subscriptionRef.current.remove()
				subscriptionRef.current = null
			}

			try {
				setLoading(true)
				setError(null)

				const accuracy = mapAccuracy(options?.accuracy || "balanced")

				const newSubscription = await Location.watchPositionAsync(
					{
						accuracy,
						timeInterval: options?.timeInterval || 5000,
						distanceInterval: options?.distanceInterval || 10,
						mayShowUserSettingsDialog: false,
					},
					(position) => {
						setLocation({
							latitude: position.coords.latitude,
							longitude: position.coords.longitude,
							altitude: position.coords.altitude,
							accuracy: position.coords.accuracy,
							heading: position.coords.heading,
							speed: position.coords.speed,
							timestamp: position.timestamp,
						})
					},
				)

				subscriptionRef.current = newSubscription
			} catch (err) {
				logError("[useLocation] Error starting location tracking:", err)
				setError("Failed to start location tracking")
			} finally {
				setLoading(false)
			}
		},
		[permissions.foreground],
	)

	/**
	 * Stop location tracking
	 */
	const stopTracking = useCallback(() => {
		if (subscriptionRef.current) {
			subscriptionRef.current.remove()
			subscriptionRef.current = null
		}
	}, [])

	return {
		location,
		permissions,
		loading,
		error,
		requestPermissions,
		getCurrentLocation,
		startTracking,
		stopTracking,
	}
}

/**
 * Helper: Map Expo permission status to our enum
 */
const mapPermissionStatus = (
	status: Location.PermissionStatus,
): LocationPermissionStatus => {
	switch (status) {
		case Location.PermissionStatus.GRANTED:
			return "granted"
		case Location.PermissionStatus.DENIED:
			return "denied"
		default:
			return "undetermined"
	}
}

/**
 * Helper: Map accuracy option to Expo accuracy constant
 */
const mapAccuracy = (
	accuracy: LocationTrackingOptions["accuracy"],
): Location.Accuracy => {
	switch (accuracy) {
		case "low":
			return Location.Accuracy.Low
		case "balanced":
			return Location.Accuracy.Balanced
		case "high":
			return Location.Accuracy.High
		case "highest":
			return Location.Accuracy.Highest
		default:
			return Location.Accuracy.Balanced
	}
}
