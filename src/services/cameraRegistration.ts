import Device from '../database/models/Device'
import { commandRegistry } from '../ble/protocol/commandRegistry'
import type { CommandContext } from '../ble/protocol/commandRegistry'
import { DeviceService } from './DeviceService'
import { log, logError, logWarn } from '../utils/logger'
import { addressFromDevEui, DEFAULT_DEVICE_EUI, isBluetoothAddress, normaliseAddress } from '../utils/cameraAddress'
import { rememberPeripheral, rowForPeripheral } from './cameraPeripheralMap'
import { rehomeDevice } from './rehomeDevice'
import { serverShowsDevice } from './serverDevices'
import { isKnownOffline } from './connectivityWatch'

export const CANNOT_REGISTER_TITLE = 'Cannot register this camera'

/** The DevEUI a camera reports, and the different one its record holds (#743) */
export interface DevEuiDifference {
    onCamera: string
    onRecord: string
}

export type CameraRegistration =
    | { kind: 'registered'; device: Device; devEuiDiffers?: DevEuiDifference }
    | { kind: 'cancelled' }
    | { kind: 'failed' }
    | { kind: 'no_address' }

/** What an iPhone says when it meets a camera it cannot identify and has no row for (#685, decision 2) */
export const NO_ADDRESS_MESSAGE = 'This iPhone cannot identify this camera yet. Connect from an Android phone, or once the camera has its LoRaWAN credentials.'

export const DEV_EUI_DIFFERS_TITLE = "This camera's DevEUI does not match its record"

/** What the user is told, once, about a camera whose DevEUI is not its record's (#743). Nothing is refused. */
export const devEuiDiffersMessage = ({ onCamera, onRecord }: DevEuiDifference): string =>
    `The camera reports ${onCamera}, and its record has ${onRecord}. You can keep using the camera, but its LoRaWAN messages may not reach its record. Please tell wildlife.ai, so the record can be checked.`

// The rows already told about in this run of the app: one notice each, not one per connection
const toldDevEuiDiffers = new Set<string>()

/** Whether to tell the user now: true the first time a row's difference is seen in this run of the app */
export function firstDevEuiNotice(registration: CameraRegistration): registration is { kind: 'registered'; device: Device; devEuiDiffers: DevEuiDifference } {
    if (registration.kind !== 'registered' || !registration.devEuiDiffers) return false
    if (toldDevEuiDiffers.has(registration.device.id)) return false
    toldDevEuiDiffers.add(registration.device.id)
    return true
}

/** For tests: forget which rows were told about */
export const forgetDevEuiNotices = (): void => toldDevEuiDiffers.clear()

/** The subset of a BLE session registration needs. `createBleSession` satisfies it. */
export interface RegistrationSession {
    execute: <T>(commandConstructor: () => CommandContext<T>) => Promise<T>
}

/**
 * Find the phone's row for the camera just connected, or give it one (#685).
 * The scanner and the Dev Deployment Test both come here, on every
 * connection.
 *
 * A camera is its Bluetooth address (`utils/cameraAddress.ts`). Android's
 * peripheral id is the address. An iPhone's is its own, so the iPhone works
 * the address out from the DevEUI, read here with `get deveui`. In order:
 *
 * 1. A local row with the address.
 * 2. A local row with the DevEUI: a row an iPhone made under its own id before
 *    #685, which ww-backend B2 has not yet given the address.
 * 3. On an iPhone, a local row this iPhone made under its own id that still
 *    holds an open deployment and that the server still shows, or cannot be
 *    asked about, so that deployment can be ended. It stays in use until
 *    ww-backend B3 merges it.
 * 4. The server's live row, by address or DevEUI (#451, #501). Every signed-in
 *    account but the demo one reads every live camera.
 * 5. A new row, under the address.
 * 6. An iPhone with no address: the row its map holds for this peripheral, or
 *    one it made under its own id before #685. Else no row, `no_address`
 *    (decision 2): a row under the iPhone's id is the duplicate #685 is about.
 *
 * Then an iPhone remembers the row for this peripheral (`cameraPeripheralMap`)
 * and moves the rows it made under its own id, which the server shows no
 * more, onto the found row (`rehomeDevice`): an iPhone locked out by
 * ww-backend #474 repairs itself here. Only the phone's database is written,
 * never the camera.
 *
 * A row found without a DevEUI gets the one read (#620). A row found with one
 * has it compared with the camera's (#743): Android reads the DevEUI for that
 * too, one `get deveui` per connection. A camera that reports another DevEUI
 * keeps its row and the row keeps its DevEUI, and the result says so in
 * `devEuiDiffers` for the caller to tell the user. Nothing is refused: the
 * DevEUI follows from the address, so it proves nothing about the camera, and
 * a phone cannot change a record's DevEUI. A DevEUI that cannot be read, all
 * zeros or the firmware's default is no difference. `isCancelled` is asked
 * before anything is written.
 */
export async function resolveCamera(args: {
    peripheralId: string
    name: string
    userId: string
    session?: RegistrationSession
    isCancelled?: () => boolean
    onStep?: (step: string) => unknown
}): Promise<CameraRegistration> {
    const { peripheralId, name, userId, session, isCancelled, onStep } = args
    const isAndroid = isBluetoothAddress(peripheralId)

    // Android reads the DevEUI once a row is found or made, to fill it or to
    // compare it (#743); an iPhone needs it for the address, so it reads it first.
    let euiRead = false
    let deviceEui: string | undefined
    const readEui = async () => {
        if (!euiRead && session) deviceEui = await readDeviceEui(session, peripheralId)
        euiRead = true
        return deviceEui
    }

    const address = isAndroid ? normaliseAddress(peripheralId) : addressFromDevEui(await readEui())
    const finish = async (device: Device): Promise<CameraRegistration> => {
        // One read per connection: a DevEUI already read, or found unreadable, is not asked again
        const onRecord = device.deviceEui
        if (session && !(euiRead && !deviceEui)) await fillDeviceEui(device, session, userId, deviceEui)
        if (!isAndroid) {
            await rememberPeripheral(peripheralId, device.id)
            await rehomeLegacyRows(peripheralId, device)
        }
        const onCamera = onRecord ? await readEui() : undefined
        if (onRecord && onCamera && onCamera.toUpperCase() !== onRecord.toUpperCase()) {
            logWarn(`Camera ${device.bluetoothId} reports DevEUI ${onCamera}, its record has ${onRecord}: the user is told, nothing is refused (#743)`)
            return { kind: 'registered', device, devEuiDiffers: { onCamera, onRecord } }
        }
        return { kind: 'registered', device }
    }

    // 1 and 2, on the phone
    const local = (address && await DeviceService.getDeviceByBluetoothId(address))
        || (isAndroid && await DeviceService.getDeviceByBluetoothId(peripheralId))
        || (deviceEui && await liveLegacyByEui(deviceEui))
        || undefined
    // 3, an open deployment on a row this iPhone made under its own id
    if (!isAndroid) {
        const legacy = await DeviceService.getDeviceByBluetoothId(peripheralId)
        if (legacy && legacy.id !== local?.id && await DeviceService.calculateDeviceStatus(legacy.id) === 'deployed'
            && await mayStillBeLive(legacy.id)) {
            log(`Camera ${peripheralId}: kept its row ${legacy.id} for the open deployment on it`)
            if (isCancelled?.()) return { kind: 'cancelled' }
            await rememberPeripheral(peripheralId, legacy.id)
            return { kind: 'registered', device: legacy }
        }
    }
    if (local) {
        if (isCancelled?.()) return { kind: 'cancelled' }
        return finish(local)
    }

    // 4, on the server
    if (address || deviceEui) {
        await onStep?.('Looking for this camera on the server...')
        const onServer = await DeviceService.adoptFromServer({ address, deviceEui })
        log(`Server lookup for ${address ?? peripheralId}: ${onServer.kind}`)
        if (isCancelled?.()) return { kind: 'cancelled' }
        if (onServer.kind === 'found') return finish(onServer.device)
    }

    // 6, an iPhone with no address
    if (!address) {
        const mapped = await rowForPeripheral(peripheralId)
        const known = (mapped && await DeviceService.getDeviceById(mapped))
            || await DeviceService.getDeviceByBluetoothId(peripheralId)
        if (isCancelled?.()) return { kind: 'cancelled' }
        if (known) return finish(known)
        logWarn(`Camera ${peripheralId} gives no address (DevEUI ${deviceEui ?? 'none'}), so no row is made (#685)`)
        return { kind: 'no_address' }
    }

    // 5, a new row under the address
    if (isAndroid) await readEui()
    if (isCancelled?.()) return { kind: 'cancelled' }
    log(`Registering camera ${address} on this phone...`)
    try {
        const device = await DeviceService.createDevice(address, name, userId, deviceEui)
        log(`Device created: ${device?.id}`)
        return finish(device)
    } catch (error) {
        logError('Error creating device in DB:', error)
        const existing = await DeviceService.getDeviceByBluetoothId(address)
        return existing ? finish(existing) : { kind: 'failed' }
    }
}

/**
 * The row this phone already has for a peripheral, without touching the camera
 * or the server, or undefined (#685). Android's peripheral id is the row's
 * address. An iPhone's is its own: the row it resolved last time is in its
 * map, and a row it made before #685 holds the id itself.
 */
export async function findLocalCamera(peripheralId: string): Promise<Device | undefined> {
    const byId = await DeviceService.getDeviceByBluetoothId(
        isBluetoothAddress(peripheralId) ? normaliseAddress(peripheralId) : peripheralId,
    )
    if (byId || isBluetoothAddress(peripheralId)) return byId
    const mapped = await rowForPeripheral(peripheralId)
    return mapped ? DeviceService.getDeviceById(mapped) : undefined
}

/**
 * The local row with this DevEUI, unless it is a row an iPhone made under its
 * own id that the server shows no more: ww-backend #474 merged it, and the
 * kept row is the one to find.
 */
async function liveLegacyByEui(deviceEui: string): Promise<Device | undefined> {
    const row = await DeviceService.getDeviceByDeviceEui(deviceEui)
    if (!row || isBluetoothAddress(row.bluetoothId)) return row
    return (await mayStillBeLive(row.id)) ? row : undefined
}

/**
 * Whether the server may still show this row: true when it does, or when it
 * cannot be asked. A row it shows no more was merged away by ww-backend #474.
 */
async function mayStillBeLive(deviceId: string): Promise<boolean> {
    if (await isKnownOffline()) return true
    try {
        return await serverShowsDevice(deviceId)
    } catch {
        return true
    }
}

/**
 * On an iPhone, move each row it made under its own id for this camera onto
 * the row just found, when the server shows that row no more: ww-backend #474
 * merged it away. A row the server still shows waits for ww-backend B3, and
 * nothing moves while the server cannot be asked.
 */
async function rehomeLegacyRows(peripheralId: string, kept: Device): Promise<void> {
    const legacy = await DeviceService.getDeviceByBluetoothId(peripheralId)
    if (!legacy || legacy.id === kept.id) return
    if (await isKnownOffline()) return
    try {
        if (await serverShowsDevice(legacy.id)) return
        const moved = await rehomeDevice({
            fromId: legacy.id,
            target: { id: kept.id },
            why: `replaced: the server merged this camera into ${kept.id} (#685)`,
        })
        logWarn(`📷 Camera ${peripheralId}: moved ${moved.deployments} deployment(s) and ${moved.queued} queued change(s) from its merged row ${legacy.id} to ${kept.id}`)
    } catch (error) {
        logWarn(`Could not move the merged row ${legacy.id} of ${peripheralId}; tried again at the next connection:`, error)
    }
}

/**
 * Give a camera's record the DevEUI it lacks, read from the camera (#620). A
 * camera registered before 0.0.72 has none, so the server cannot link its
 * LoRaWAN messages and #619 deploys it with LoRaWAN off. The scanner calls this
 * for a camera on the phone, and `resolveCamera` for the server's row.
 *
 * One `get deveui`, a read, and only when the record has no DevEUI. It is
 * answered by the BLE processor itself, and fails within its 3 s with no
 * retry; a failure of the read or of the save is logged, and the connection
 * carries on as it would have. The value goes up with the device's UPDATE at
 * the next sync (`DeviceService.fillDeviceEui`).
 */
export async function fillDeviceEui(device: Device, session: RegistrationSession, userId?: string, known?: string): Promise<void> {
    if (device.deviceEui) return
    const deviceEui = known ?? await readDeviceEui(session, device.bluetoothId)
    if (!deviceEui) return
    try {
        await DeviceService.fillDeviceEui(device.id, deviceEui, userId)
    } catch (error) {
        logError(`Could not save the DevEUI of ${device.bluetoothId} on this phone:`, error)
    }
}

/**
 * The camera's DevEUI, or undefined when it cannot be read: the camera then
 * stays without one, as before #536. All zeros is a camera with no LoRaWAN
 * identity, and the firmware's default is shared by every camera not given its
 * own, so neither is recorded.
 */
async function readDeviceEui(session: RegistrationSession, bluetoothId: string): Promise<string | undefined> {
    try {
        const eui = await session.execute(commandRegistry.deveui)
        if (/^0+$/.test(eui) || eui === DEFAULT_DEVICE_EUI) {
            logWarn(`Camera ${bluetoothId} reports ${eui === DEFAULT_DEVICE_EUI ? "the firmware's default" : 'an all-zero'} DevEUI, none is recorded`)
            return undefined
        }
        log(`Camera ${bluetoothId} DevEUI: ${eui}`)
        return eui
    } catch (error) {
        logWarn(`Could not read the DevEUI of ${bluetoothId}, none is recorded:`, error)
        return undefined
    }
}
