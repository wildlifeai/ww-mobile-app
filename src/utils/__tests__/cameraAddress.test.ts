import { addressFromDevEui, devEuiFromAddress, isBluetoothAddress, DEFAULT_DEVICE_EUI } from '../cameraAddress'

describe('cameraAddress (#685)', () => {
    it('reads the address from a credentialed DevEUI, least significant byte first', () => {
        expect(addressFromDevEui('112233FEFF445566')).toBe('66:55:44:33:22:11')
    })

    it('takes lower case and surrounding space', () => {
        expect(addressFromDevEui(' a0b1c2feffd3e4f5 ')).toBe('F5:E4:D3:C2:B1:A0')
    })

    it('runs both ways', () => {
        const address = 'DE:AD:BE:EF:00:01'
        expect(addressFromDevEui(devEuiFromAddress(address))).toBe(address)
    })

    it.each([
        ['the firmware default', DEFAULT_DEVICE_EUI],
        ['all zeros', '0000000000000000'],
        ['no FEFF after the third byte', '1122334455667788'],
        ['too short', '112233FEFF4455'],
        ['not hex', '112233FEFF4455ZZ'],
        ['empty', ''],
        ['missing', undefined],
    ])('names no address for %s', (_, eui) => {
        expect(addressFromDevEui(eui)).toBeNull()
    })

    it('tells an address from an iPhone id', () => {
        expect(isBluetoothAddress('66:55:44:33:22:11')).toBe(true)
        expect(isBluetoothAddress('aa:bb:cc:dd:ee:ff')).toBe(true)
        expect(isBluetoothAddress('5A1C3E0F-1D2B-4C5D-8E9F-0123456789AB')).toBe(false)
        expect(isBluetoothAddress(null)).toBe(false)
    })
})
