/**
 * cameraAddress: a camera's Bluetooth address, the one key every phone agrees
 * on (#685).
 *
 * Android reports the address as the peripheral id. An iPhone never sees it:
 * Core Bluetooth gives each iPhone its own id for the same camera, so a row
 * found by that id splits the camera across rows. An iPhone works the address
 * out from the DevEUI it reads after connecting instead. A camera's target
 * DevEUI is its address, least significant byte first, with FE FF after the
 * third byte (ww-hardware acutetech_utils.c), and a camera only takes
 * credentials that name that value, so bytes `b0 b1 b2 FE FF b3 b4 b5` give
 * `b5:b4:b3:b2:b1:b0`. ww-hardware issue 85 keeps this rule as a contract.
 *
 * No address comes from the firmware's default DevEUI, all zeros, or a DevEUI
 * set by hand: an iPhone then has no key every phone shares.
 */

/** The firmware's built-in DevEUI, reported by every camera not given its own */
export const DEFAULT_DEVICE_EUI = '0080E10101010101'

const ADDRESS = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i

/** Whether `id` is a Bluetooth address as Android reports it, not an iPhone's own id */
export const isBluetoothAddress = (id: string | null | undefined): id is string => !!id && ADDRESS.test(id)

/** An address in the form the server keeps, `AA:BB:CC:DD:EE:FF` in capitals */
export const normaliseAddress = (address: string): string => address.toUpperCase()

/**
 * The Bluetooth address a DevEUI names, or null when it names none: not 16 hex
 * digits, all zeros, the firmware's default, or no FEFF after the third byte.
 */
export function addressFromDevEui(deviceEui: string | null | undefined): string | null {
    if (!deviceEui) return null
    const eui = deviceEui.trim().toUpperCase()
    if (!/^[0-9A-F]{16}$/.test(eui)) return null
    if (/^0+$/.test(eui) || eui === DEFAULT_DEVICE_EUI) return null
    if (eui.slice(6, 10) !== 'FEFF') return null
    const bytes = [eui.slice(0, 2), eui.slice(2, 4), eui.slice(4, 6), eui.slice(10, 12), eui.slice(12, 14), eui.slice(14, 16)]
    return bytes.reverse().join(':')
}

/**
 * The DevEUI a camera with this address is given, the rule above run forwards.
 * For tests and for matching a row by either key.
 */
export function devEuiFromAddress(address: string): string | null {
    if (!isBluetoothAddress(address)) return null
    const b = normaliseAddress(address).split(':').reverse()
    return `${b[0]}${b[1]}${b[2]}FEFF${b[3]}${b[4]}${b[5]}`
}
