import { useCallback, useEffect, useState } from 'react'

import { ExtendedPeripheral } from '../redux/slices/devicesSlice'
import { logWarn } from '../utils/logger'
import { useBle } from './useBle'

const RECONNECT_TIMEOUT_MS = 20000

/**
 * Reconnect in place after the link dropped (#571). The camera advertises
 * again only after its middle button, so the screen asks for that first
 * (`CameraDisconnectedBanner`). Nothing is written: the connection needs no
 * setup of its own here.
 */
export function useReconnectCamera(device: ExtendedPeripheral | undefined) {
    const { connectDevice } = useBle()
    const [isReconnecting, setIsReconnecting] = useState(false)
    const [reconnectFailed, setReconnectFailed] = useState(false)

    useEffect(() => {
        if (device?.connected) setReconnectFailed(false)
    }, [device?.connected])

    const handleReconnect = useCallback(async () => {
        if (!device || device.connected || isReconnecting) return
        setIsReconnecting(true)
        setReconnectFailed(false)
        try {
            const result = await connectDevice({ ...device, connected: false }, RECONNECT_TIMEOUT_MS)
            if (!result?.connected) setReconnectFailed(true)
        } catch (e) {
            logWarn('[BLE] Reconnect failed:', e)
            setReconnectFailed(true)
        } finally {
            setIsReconnecting(false)
        }
    }, [device, isReconnecting, connectDevice])

    return { isReconnecting, reconnectFailed, handleReconnect }
}
