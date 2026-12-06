import { renderHook } from '@testing-library/react-native'

import { useDeploymentMonitor } from '../useDeploymentMonitor'

jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/** #601: what the connection wrote, such as the camera's GPS, opens End Deployment's activity log */
describe('useDeploymentMonitor connectNotes', () => {
    it('lists each note as an info entry', async () => {
        const { result } = await renderHook(() =>
            useDeploymentMonitor(null, null, { connectNotes: ['Camera GPS set to the deployment\'s location'] }))

        expect(result.current.activityLog).toEqual([expect.objectContaining({
            category: 'info',
            label: 'Camera GPS set to the deployment\'s location',
            icon: 'map-marker',
        })])
    })

    it('starts empty with none', async () => {
        const { result } = await renderHook(() => useDeploymentMonitor(null, null))

        expect(result.current.activityLog).toEqual([])
    })
})
