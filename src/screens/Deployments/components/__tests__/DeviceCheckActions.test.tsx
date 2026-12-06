import { render, screen, fireEvent } from '@testing-library/react-native'

import { BatteryAction, SdCardAction, SoftwareAction, NOT_CONNECTED_WORDS } from '../DeviceCheckActions'
import { batteryLowWarning } from '../../../../utils/initWarnings'

const firmware = (extra: Record<string, unknown> = {}) => ({
    isChecking: false,
    lastChecked: new Date(),
    errorMsg: null,
    checkStatus: jest.fn(),
    statuses: {},
    ...extra,
}) as any

// #529: Check Software says one thing about the camera's software, and offers
// one Update software; the processors and their versions are the Engineer Console's
describe('SoftwareAction', () => {
    beforeEach(() => jest.clearAllMocks())

    it('says nothing on the row until a check has found the latest builds', async () => {
        await render(<SoftwareAction firmwareStatus={firmware()} softwareState="not_checked" onShowHelp={jest.fn()} />)
        expect(screen.queryByText('Up to date')).toBeNull()
        expect(screen.getByText('Not checked')).toBeTruthy()
    })

    it('says up to date with no button and no processors, and checks again when opened', async () => {
        const status = firmware()
        await render(<SoftwareAction firmwareStatus={status} softwareState="up_to_date" onUpdateSoftware={jest.fn()} onShowHelp={jest.fn()} />)
        expect(screen.getAllByText('Up to date').length).toBeGreaterThan(0)
        expect(screen.queryByText('Update software')).toBeNull()
        expect(screen.queryByText(/Bluetooth|AI processor/)).toBeNull()
        await fireEvent.press(screen.getByLabelText('Check Software'))
        expect(status.checkStatus).toHaveBeenCalledTimes(1)
    })

    it.each([
        ['available', 'Update available'],
        ['unfinished', 'Update not finished'],
    ] as const)('when %s, offers Update software and closes the popup before it opens', async (state, words) => {
        const onUpdate = jest.fn()
        await render(<SoftwareAction firmwareStatus={firmware()} softwareState={state} onUpdateSoftware={onUpdate} onShowHelp={jest.fn()} />)
        expect(screen.getAllByText(words).length).toBeGreaterThan(0)
        await fireEvent.press(screen.getByLabelText('Check Software'))
        expect(screen.getByTestId('dialog')).toHaveProp('visible', true)
        await fireEvent.press(screen.getByText('Update software'))
        expect(onUpdate).toHaveBeenCalledTimes(1)
        // Left open, it stayed drawn over the update screen
        expect(screen.getByTestId('dialog')).toHaveProp('visible', false)
    })

    it('says the camera did not answer when a check found nothing', async () => {
        await render(<SoftwareAction firmwareStatus={firmware({ errorMsg: 'timed out' })} softwareState="not_checked" onShowHelp={jest.fn()} />)
        expect(screen.getByText('The camera did not answer. Wake it, then check again.')).toBeTruthy()
    })
})

describe('BatteryAction', () => {
    it('shows the level on the row and the warning at or below 30%', async () => {
        await render(<BatteryAction batteryLevel={25} onCheck={jest.fn()} onShowHelp={jest.fn()} />)
        expect(screen.getAllByText('25%').length).toBeGreaterThan(0)
        expect(screen.getByText(batteryLowWarning())).toBeTruthy()
    })

    it('does not warn above 30%', async () => {
        await render(<BatteryAction batteryLevel={78} onCheck={jest.fn()} onShowHelp={jest.fn()} />)
        expect(screen.queryByText(batteryLowWarning())).toBeNull()
    })

    it('reads the battery again when opened, unless the camera cannot answer', async () => {
        const onCheck = jest.fn()
        const { rerender } = await render(<BatteryAction batteryLevel={78} onCheck={onCheck} onShowHelp={jest.fn()} />)
        await fireEvent.press(screen.getByLabelText('Check Battery Level'))
        expect(onCheck).toHaveBeenCalledTimes(1)
        await rerender(<BatteryAction batteryLevel={78} onCheck={onCheck} disabled onShowHelp={jest.fn()} />)
        await fireEvent.press(screen.getByLabelText('Check Battery Level'))
        expect(onCheck).toHaveBeenCalledTimes(1)
    })
})

describe('SdCardAction', () => {
    const GB = 1024 * 1024 // the camera reports KB

    it('shows the free space on the row and the share in the popup', async () => {
        await render(<SdCardAction sdCardStatus={{ total: 32 * GB, free: 16 * GB }} onCheck={jest.fn()} onShowHelp={jest.fn()} />)
        expect(screen.getByText('16 GB free')).toBeTruthy()
        expect(screen.getByText('50% free of 32 GB')).toBeTruthy()
        expect(screen.queryByText(/Nearly full/)).toBeNull()
    })

    it('says the card is nearly full at or below 10% free', async () => {
        await render(<SdCardAction sdCardStatus={{ total: 32 * GB, free: 2 * GB }} onCheck={jest.fn()} onShowHelp={jest.fn()} />)
        expect(screen.getByText(/Nearly full/)).toBeTruthy()
    })
})

// #571: a camera that dropped the link is not asked, and its popup does not
// pass the last reading off as a new one
describe('checks while the camera is not connected', () => {
    it('Battery says it is not connected, shows the last reading as that, and asks nothing', async () => {
        const onCheck = jest.fn()
        await render(<BatteryAction batteryLevel={25} onCheck={onCheck} disabled notConnected onShowHelp={jest.fn()} />)
        await fireEvent.press(screen.getByLabelText('Check Battery Level'))
        expect(screen.getByText(NOT_CONNECTED_WORDS)).toBeTruthy()
        expect(screen.getByText('Last reading: 25%')).toBeTruthy()
        expect(screen.queryByText(batteryLowWarning())).toBeNull()
        expect(onCheck).not.toHaveBeenCalled()
    })

    it('SD card says it is not connected and shows the last reading as that', async () => {
        const onCheck = jest.fn()
        const gb = 1024 * 1024
        await render(<SdCardAction sdCardStatus={{ total: 32 * gb, free: 16 * gb }} onCheck={onCheck} disabled notConnected onShowHelp={jest.fn()} />)
        await fireEvent.press(screen.getByLabelText('Check SD Card'))
        expect(screen.getByText(NOT_CONNECTED_WORDS)).toBeTruthy()
        expect(screen.getByText('Last reading: 50% free of 32 GB')).toBeTruthy()
        expect(onCheck).not.toHaveBeenCalled()
    })
})
