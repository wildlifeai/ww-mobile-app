import { render, screen, fireEvent } from '@testing-library/react-native'

import { StartLocationPicker, StartLocationPrompt } from '../StartLocationPicker'
import { StartLocation } from '../../../../utils/startLocation'

jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/** Start Monitoring's map, when the phone's fix cannot place the camera (#601) */

// Sinbad Gully, Fiordland
const POOR: StartLocation = { latitude: -44.639, longitude: 167.917, altitude: 410, accuracy: 120, timestamp: 1 }
const CAMERA = { latitude: -44.6401, longitude: 167.9183 }

const prompt = (fix: StartLocation | null): StartLocationPrompt => ({ fix, start: fix ?? CAMERA, resolve: jest.fn() })

describe('StartLocationPicker', () => {
    it('shows nothing with no question open', async () => {
        await render(<StartLocationPicker prompt={null} />)
        expect(screen.queryByText('Where is the camera?')).toBeNull()
    })

    it('says how close the fix is, puts the pin on it, and has no way to start without a location', async () => {
        await render(<StartLocationPicker prompt={prompt(POOR)} />)

        expect(screen.getByText('Where is the camera?')).toBeTruthy()
        expect(screen.getByText('Your location is only within 120 m. Drag the pin to the camera.')).toBeTruthy()
        expect(screen.getByTestId('start-location-pin').props.coordinate).toEqual(POOR)
        expect(screen.queryByText('Start without location')).toBeNull()
    })

    it('Use this location with the pin left in place keeps the fix as it is', async () => {
        const open = prompt(POOR)
        await render(<StartLocationPicker prompt={open} />)

        await fireEvent.press(screen.getByText('Use this location'))

        expect(open.resolve).toHaveBeenCalledWith(POOR)
    })

    it('Use this location after a drag gives the pin, with no altitude or accuracy', async () => {
        const open = prompt(POOR)
        await render(<StartLocationPicker prompt={open} />)

        await fireEvent(screen.getByTestId('start-location-pin'), 'dragEnd', { nativeEvent: { coordinate: CAMERA } })
        await fireEvent.press(screen.getByText('Use this location'))

        expect(open.resolve).toHaveBeenCalledWith({ ...CAMERA, altitude: null, accuracy: null, timestamp: expect.any(Number) })
    })

    it('with no fix, starts at the last known position and keeps Start without location', async () => {
        const open = prompt(null)
        await render(<StartLocationPicker prompt={open} />)

        expect(screen.getByText('The phone has not found its location. Drag the pin to the camera.')).toBeTruthy()
        expect(screen.getByTestId('start-location-pin').props.coordinate).toEqual(CAMERA)

        await fireEvent.press(screen.getByText('Start without location'))

        expect(open.resolve).toHaveBeenCalledWith(null)
    })
})
