import { Alert } from 'react-native'
import { fireEvent, render, screen } from '@testing-library/react-native'

import { DeploymentLocationScreen } from '../DeploymentLocationScreen'
import { DeploymentService } from '../../../services/DeploymentService'
import { createBleSession } from '../../../ble/session/createBleSession'
import { currentFix } from '../../../utils/deploymentLocation'
import { formatGPSString } from '../../../utils/gpsUtils'
import { resetFakeDatabase, seedRows } from '../../../../tests/setup/helpers/fakeDatabase'

/**
 * Correcting a deployment's location (#601): members only, the pin on the
 * phone's fix, Save keeps the fix or the dragged point, and a connected camera
 * of an open deployment in a project recording GPS gets the new point.
 */

const ME = 'user-me'
const mockState: any = {}
const mockNavigation = { goBack: jest.fn(), navigate: jest.fn() }
const mockSent: string[] = []

jest.mock('@react-navigation/native', () => ({
    useNavigation: () => mockNavigation,
    useRoute: () => ({ params: { deploymentId: 'dep-1' } }),
}))
jest.mock('../../../redux', () => ({ useAppSelector: (select: (state: any) => any) => select(mockState) }))
jest.mock('../../../redux/slices/authSlice', () => ({ selectCurrentUser: (state: any) => state.authentication.user }))
jest.mock('../../../database', () => ({
    __esModule: true,
    default: require('../../../../tests/setup/helpers/fakeDatabase').fakeDatabase,
}))
jest.mock('../../../services/DeploymentService', () => ({
    DEPLOYMENT_STATUS: { STARTED: 2, ENDED: 3 },
    DeploymentService: { correctLocation: jest.fn() },
}))
jest.mock('../../../ble/session/createBleSession', () => ({
    createBleSession: jest.fn(() => ({
        execute: jest.fn(async (command: () => { build: () => string }) => {
            mockSent.push(command().build())
            return true
        }),
    })),
}))
jest.mock('../../../utils/deploymentLocation', () => ({
    ...jest.requireActual('../../../utils/deploymentLocation'),
    currentFix: jest.fn(),
}))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

// Sinbad Gully, Fiordland
const STORED = { latitude: -44.639, longitude: 167.917 }
const FIX = { latitude: -44.6392, longitude: 167.9172, altitude: 410, accuracy: 8, timestamp: 1 }
const CAMERA = { latitude: -44.6401, longitude: 167.9183 }

const seed = ({ role = 'project_member', status = 2, gps = true, deployment = {} as Record<string, any> } = {}) => {
    seedRows('projects', [{ id: 'p-1', name: 'Sinbad Gully', recordGpsInImages: gps }])
    seedRows('devices', [{ id: 'device-1', bluetoothId: 'ble-1', name: 'WILD-TEST' }])
    seedRows('users', [{ id: 'user-tui', firstname: 'Tui', surname: 'Smith' }])
    seedRows('user_roles', [{ id: 'r-1', userId: ME, role, scopeType: 'project', scopeId: 'p-1', isActive: true }])
    seedRows('deployments', [{
        id: 'dep-1', projectId: 'p-1', deviceId: 'device-1', deploymentStatusId: status, ...STORED, altitude: 400, ...deployment,
    }])
}

beforeEach(() => {
    resetFakeDatabase()
    mockSent.length = 0
    mockState.authentication = { user: { id: ME } }
    mockState.devices = {}
    jest.mocked(currentFix).mockResolvedValue(FIX)
    jest.mocked(DeploymentService.correctLocation).mockImplementation(async (_id, _user, location) => ({
        deploymentStatusId: (await require('../../../database').default.get('deployments').find('dep-1')).deploymentStatusId,
        ...location,
    }) as any)
})

describe('DeploymentLocationScreen', () => {
    it('tells a viewer why not, with no map, no Save and no location asked of the phone', async () => {
        seed({ role: 'project_viewer' })
        await render(<DeploymentLocationScreen />)

        expect(await screen.findByText('You are a viewer in "Sinbad Gully", and viewers cannot change a deployment\'s location.')).toBeTruthy()
        expect(screen.queryByText('Save')).toBeNull()
        expect(screen.queryByTestId('deployment-location-pin')).toBeNull()
        expect(currentFix).not.toHaveBeenCalled()
    })

    it('puts the pin on the phone\'s fix and says how close it is', async () => {
        seed()
        await render(<DeploymentLocationScreen />)

        expect(await screen.findByText('Your location is within 8 m. Drag the pin to the camera if it is not on it.')).toBeTruthy()
        expect(screen.getByTestId('deployment-location-pin').props.coordinate).toEqual(FIX)
    })

    it('Save with the pin left on the fix keeps its altitude and accuracy', async () => {
        seed()
        await render(<DeploymentLocationScreen />)

        await fireEvent.press(await screen.findByText('Save'))

        expect(DeploymentService.correctLocation).toHaveBeenCalledWith('dep-1', ME, FIX)
        expect(mockNavigation.goBack).toHaveBeenCalled()
    })

    it('Save after a drag gives the pin, with no altitude or accuracy', async () => {
        seed()
        await render(<DeploymentLocationScreen />)

        await fireEvent(await screen.findByTestId('deployment-location-pin'), 'dragEnd', { nativeEvent: { coordinate: CAMERA } })
        await fireEvent.press(screen.getByText('Save'))

        expect(DeploymentService.correctLocation).toHaveBeenCalledWith('dep-1', ME, {
            ...CAMERA, altitude: null, accuracy: null, timestamp: expect.any(Number),
        })
    })

    it('with no fix, starts on the stored point and saves only after a drag', async () => {
        jest.mocked(currentFix).mockResolvedValue(null)
        seed()
        await render(<DeploymentLocationScreen />)

        expect(await screen.findByText('The phone has not found its location. Drag the pin to the camera.')).toBeTruthy()
        expect(screen.getByTestId('deployment-location-pin').props.coordinate).toEqual(STORED)
        // Saving the stored point back would only drop its altitude
        expect(screen.getByText('Save').parent).toBeDisabled()

        await fireEvent(screen.getByTestId('deployment-location-pin'), 'dragEnd', { nativeEvent: { coordinate: CAMERA } })
        expect(screen.getByText('Save').parent).toBeEnabled()
        await fireEvent.press(screen.getByText('Save'))
        expect(DeploymentService.correctLocation).toHaveBeenCalledWith('dep-1', ME, expect.objectContaining(CAMERA))
    })

    it('warns when the pin is more than 500 m from the stored point', async () => {
        seed()
        await render(<DeploymentLocationScreen />)
        const warning = /If the camera was moved, end this deployment and start a new one\.$/

        expect(await screen.findByText('Save')).toBeTruthy()
        expect(screen.queryByText(warning)).toBeNull()

        await fireEvent(screen.getByTestId('deployment-location-pin'), 'dragEnd', { nativeEvent: { coordinate: { latitude: -44.65, longitude: 167.917 } } })
        expect(screen.getByText(warning)).toBeTruthy()
    })

    it('says who changed it last, and when', async () => {
        seed({ deployment: { locationChangedBy: 'user-tui', locationChangedAt: '2026-12-01T00:00:00.000Z' } })
        await render(<DeploymentLocationScreen />)

        expect(await screen.findByText(/^Changed by Tui Smith on /)).toBeTruthy()
    })

    describe('the camera', () => {
        const connected = () => { mockState.devices = { 'ble-1': { id: 'ble-1', connected: true } } }

        it('gets the saved point when connected, the deployment open and the project recording GPS', async () => {
            seed()
            connected()
            await render(<DeploymentLocationScreen />)

            await fireEvent.press(await screen.findByText('Save'))

            expect(mockSent).toEqual([`AI setgps ${formatGPSString(FIX.latitude, FIX.longitude, FIX.altitude)}`])
        })

        it('gets nothing when not connected, the project has GPS off or the deployment ended', async () => {
            seed()
            await render(<DeploymentLocationScreen />)
            await fireEvent.press(await screen.findByText('Save'))
            expect(createBleSession).not.toHaveBeenCalled()

            for (const setup of [{ gps: false }, { status: 3 }]) {
                resetFakeDatabase()
                seed(setup)
                connected()
                await render(<DeploymentLocationScreen />)
                await fireEvent.press(await screen.findByText('Save'))
            }
            expect(mockSent).toEqual([])
        })

        it('says so when the camera does not take it, and that its next connection will', async () => {
            jest.mocked(createBleSession).mockReturnValueOnce({ execute: jest.fn(async () => { throw new Error('Timeout') }) } as any)
            const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
            seed()
            connected()
            await render(<DeploymentLocationScreen />)

            await fireEvent.press(await screen.findByText('Save'))

            expect(alert).toHaveBeenCalledWith(
                'Location saved',
                'The camera did not take the new location: Timeout. It gets it at its next connection.',
                expect.any(Array),
            )
        })
    })
})
