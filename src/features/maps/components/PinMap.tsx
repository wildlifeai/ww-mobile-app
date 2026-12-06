import { useMemo } from 'react'
import { Marker } from 'react-native-maps'

import { BasicMapView } from './BasicMapView'
import type { MapPoint } from '../../../utils/startLocation'

const METRES_PER_DEGREE = 111_000

/** About four times the fix's accuracy across, so the pin can reach the camera; with no accuracy, further out */
export const pinMapSpan = (accuracy: number | null | undefined): number =>
    accuracy ? Math.max(0.002, (4 * accuracy) / METRES_PER_DEGREE) : 0.01

interface PinMapProps {
    /** Where the map opens; it does not follow the pin */
    center: MapPoint
    /** Degrees across, from pinMapSpan */
    span: number
    pin: MapPoint
    onPinMoved: (point: MapPoint) => void
    pinTestID: string
}

/**
 * A satellite map with one pin to drag onto the camera: Start Monitoring's
 * "Where is the camera?" and the deployment's location correction (#601).
 */
export const PinMap = ({ center, span, pin, onPinMoved, pinTestID }: PinMapProps) => {
    const region = useMemo(
        () => ({ latitude: center.latitude, longitude: center.longitude, latitudeDelta: span, longitudeDelta: span }),
        [center.latitude, center.longitude, span],
    )
    return (
        <BasicMapView region={region} mapType="hybrid">
            <Marker
                testID={pinTestID}
                draggable
                coordinate={pin}
                onDragEnd={(e: { nativeEvent: { coordinate: MapPoint } }) => onPinMoved(e.nativeEvent.coordinate)}
            />
        </BasicMapView>
    )
}
