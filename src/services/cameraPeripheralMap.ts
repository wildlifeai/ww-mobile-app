import database from '../database'
import { logWarn } from '../utils/logger'

/**
 * cameraPeripheralMap: an iPhone's own id for a camera, to the camera's row
 * (#685).
 *
 * Core Bluetooth gives each iPhone its own id for the same camera, so that id
 * is not the camera's identity: the row's `bluetooth_id` is the camera's
 * address (`utils/cameraAddress.ts`). The iPhone keeps its id here, on the
 * phone, and never sends it to the server. It is only asked when the camera
 * gives no address (factory credentials, or no answer to `get deveui`), so a
 * camera the iPhone has met before is still found.
 *
 * Kept in WatermelonDB's local storage, which is cleared with the rows it
 * points at when the schema version changes. Android never writes it: its
 * peripheral id is the address.
 */
const KEY = 'cameraPeripheralMap'

type PeripheralMap = Record<string, string>

async function read(): Promise<PeripheralMap> {
    try {
        const stored = await database.localStorage.get<PeripheralMap>(KEY)
        return stored && typeof stored === 'object' ? stored : {}
    } catch (e) {
        logWarn('[CameraPeripheralMap] could not read the map:', e)
        return {}
    }
}

/** The row id this iPhone last used for the camera it calls `peripheralId`, or undefined */
export async function rowForPeripheral(peripheralId: string): Promise<string | undefined> {
    return (await read())[peripheralId]
}

/** Remember the row for this peripheral. A failure is only logged: the map is a convenience. */
export async function rememberPeripheral(peripheralId: string, deviceId: string): Promise<void> {
    try {
        const map = await read()
        if (map[peripheralId] === deviceId) return
        map[peripheralId] = deviceId
        await database.localStorage.set(KEY, map)
    } catch (e) {
        logWarn('[CameraPeripheralMap] could not save the map:', e)
    }
}

/** Forget every peripheral that points at this row, for a row deleted from the phone */
export async function forgetRow(deviceId: string): Promise<void> {
    try {
        const map = await read()
        const kept = Object.fromEntries(Object.entries(map).filter(([, id]) => id !== deviceId))
        if (Object.keys(kept).length === Object.keys(map).length) return
        await database.localStorage.set(KEY, kept)
    } catch (e) {
        logWarn('[CameraPeripheralMap] could not update the map:', e)
    }
}

/**
 * The connected peripheral that is this camera row, among `peripherals` keyed
 * by peripheral id: the one with the row's address on Android, else the one
 * this iPhone's map points at the row.
 */
export async function connectedPeripheralFor<P extends { connected: boolean }>(
    peripherals: Record<string, P>,
    deviceId: string,
    bluetoothId: string | null | undefined,
): Promise<P | undefined> {
    const direct = bluetoothId ? peripherals[bluetoothId] : undefined
    if (direct?.connected) return direct
    const map = await read()
    const id = Object.keys(peripherals).find(pid => peripherals[pid].connected && map[pid] === deviceId)
    return id ? peripherals[id] : direct
}
