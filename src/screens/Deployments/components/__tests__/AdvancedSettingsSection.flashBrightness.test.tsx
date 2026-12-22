import { fireEvent, render, screen } from '@testing-library/react-native'

import { AdvancedSettingsSection } from '../AdvancedSettingsSection'

const show = (flash_mode: string) => render(
    <AdvancedSettingsSection
        onCameraHeightChange={jest.fn()}
        onLocationNameChange={jest.fn()}
        setIsCustomLocation={jest.fn()}
        handleBatteryCheck={jest.fn()}
        handleSdCardCheck={jest.fn()}
        project={{ flash_mode, flash_led: 'ir' }}
        flashBrightness={50}
        onFlashBrightnessChange={jest.fn()}
        submitting={false}
        cameraHeight=""
        locationName=""
        availableLocations={[]}
        isCustomLocation
        batteryLevel={80}
        sdCardStatus={null}
        isInitializing={false}
        bleDeviceConnected
        firmwareStatus={{ isChecking: false, statuses: {}, checkStatus: jest.fn() } as any}
        softwareState="not_checked"
        onShowHelp={jest.fn()}
    />,
)

describe('Flash brightness in Advanced settings', () => {
    it.each(['light_sensor', 'always_on', 'time_of_day'])('shows once opened, for flash mode %s', async mode => {
        await show(mode)
        expect(screen.queryByText('Flash brightness')).toBeNull()
        await fireEvent.press(screen.getByText('Advanced settings'))
        expect(screen.getByText('Flash brightness')).toBeTruthy()
    })

    it('stays hidden with the project\'s flash off', async () => {
        await show('off')
        await fireEvent.press(screen.getByText('Advanced settings'))
        expect(screen.getByText('Camera Height (cm)')).toBeTruthy()
        expect(screen.queryByText('Flash brightness')).toBeNull()
    })
})
