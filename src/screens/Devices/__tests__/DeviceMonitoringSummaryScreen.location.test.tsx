import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { DeviceMonitoringSummaryScreen } from '../DeviceMonitoringSummaryScreen'
import { locationRefusal } from '../../../services/deploymentAccess'

/** #601: Correct location on the deployment, for members and not viewers */

const mockNavigation = { navigate: jest.fn(), setOptions: jest.fn(), goBack: jest.fn() }
const mockDeployment = {
    id: 'dep-1', projectId: 'p-1', locationName: 'Ridge',
    deploymentStart: new Date('2026-11-01T00:00:00Z'), deploymentEnd: new Date('2026-11-20T00:00:00Z'),
}

jest.mock('@react-navigation/native', () => ({
    useNavigation: () => mockNavigation,
    useRoute: () => ({ params: { deviceId: 'device-1' } }),
}))
jest.mock('../../../redux', () => ({ useAppSelector: (select: (state: any) => any) => select({ authentication: { user: { id: 'user-me' } } }) }))
jest.mock('../../../redux/slices/authSlice', () => ({ selectCurrentUser: (state: any) => state.authentication.user }))
jest.mock('../../../database', () => ({ __esModule: true, default: {} }))
jest.mock('../../../services/DeviceService', () => ({
    DeviceService: {
        getDeviceWithStatus: jest.fn(async () => ({
            device: { id: 'device-1', name: 'WILD-TEST' }, status: 'available', lastDeployment: mockDeployment,
        })),
    },
}))
jest.mock('../../../services/deploymentAccess', () => ({ locationRefusal: jest.fn() }))
jest.mock('../../../components/ui/DeploymentPhotoStrip', () => ({ DeploymentPhotoStrip: () => null }))
jest.mock('../components/RemoteCheckInCard', () => ({ RemoteCheckInCard: () => null }))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

describe('DeviceMonitoringSummaryScreen, Correct location', () => {
    beforeEach(() => jest.mocked(locationRefusal).mockReset())

    it('opens the location screen for a member, on an ended deployment too', async () => {
        jest.mocked(locationRefusal).mockResolvedValue(null)
        await render(<DeviceMonitoringSummaryScreen />)

        await fireEvent.press(await screen.findByText('Correct location'))

        expect(locationRefusal).toHaveBeenCalledWith('user-me', 'p-1')
        expect(mockNavigation.navigate).toHaveBeenCalledWith('DeploymentLocation', { deploymentId: 'dep-1' })
    })

    it('is not there for a viewer', async () => {
        jest.mocked(locationRefusal).mockResolvedValue('You are a viewer in "Sinbad Gully", and viewers cannot change a deployment\'s location.')
        await render(<DeviceMonitoringSummaryScreen />)

        expect(await screen.findByText('Ridge')).toBeTruthy()
        await waitFor(() => expect(locationRefusal).toHaveBeenCalledWith('user-me', 'p-1'))
        await act(async () => {})
        expect(screen.queryByText('Correct location')).toBeNull()
    })
})
