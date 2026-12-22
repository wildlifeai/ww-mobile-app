import { Q } from '@nozbe/watermelondb'
import database from '../database'
import Device from '../database/models/Device'
import Deployment from '../database/models/Deployment'
import { DeviceStatus, DeviceWithStatus } from '../types/device'
import OutboxService from './OutboxService'
import { endedDeploymentClauses, openDeploymentClauses } from './deploymentStatus'

import { isKnownOffline } from './connectivityWatch'
import { DeviceRow, fetchLiveCameraRow, prepareDeviceRow } from './serverDevices'
import { log, logError, logWarn } from '../utils/logger'
import { logCloudFailure } from '../utils/networkErrors'

/**
 * What the server said about a camera this phone has not met (#451). `found`
 * carries the device, now on the phone under the server's id.
 */
export type ServerDeviceLookup =
    | { kind: 'found'; device: Device }
    | { kind: 'none' }
    | { kind: 'unchecked' }

/**
 * How long the scanner waits for that answer before registering the camera
 * itself. Short, because missing it costs little: a second id for a camera the
 * server has is refused 23505, and the push then takes the server's row
 * (SupabaseSyncService.settleTakenBluetoothId).
 */
const SERVER_LOOKUP_MS = 5_000


export const DeviceService = {
    /**
     * Get all devices from local database
     */
    getDevices: async (): Promise<Device[]> => {
        const devicesCollection = database.get<Device>('devices')
        return await devicesCollection.query().fetch()
    },

    /**
     * Get a single device by Bluetooth ID
     */
    getDeviceByBluetoothId: async (bluetoothId: string): Promise<Device | undefined> => {
        const devicesCollection = database.get<Device>('devices')
        const devices = await devicesCollection.query(
            Q.where('bluetooth_id', bluetoothId)
        ).fetch()
        return devices.length > 0 ? devices[0] : undefined
    },

    /**
     * The local row holding this DevEUI, or undefined (#685). Finds a camera
     * whose row an iPhone made under its own id, before ww-backend B2 gives the
     * row the camera's address.
     */
    getDeviceByDeviceEui: async (deviceEui: string): Promise<Device | undefined> => {
        const eui = deviceEui.toUpperCase()
        const devices = await database.get<Device>('devices').query(
            Q.where('device_eui', Q.oneOf([eui, eui.toLowerCase()]))
        ).fetch()
        return devices[0]
    },

    /**
     * Get a single device by ID
     */
    getDeviceById: async (deviceId: string): Promise<Device | undefined> => {
        const devicesCollection = database.get<Device>('devices')
        try {
            return await devicesCollection.find(deviceId)
        } catch (error) {
            return undefined
        }
    },

    /**
     * Search devices by name or bluetooth ID
     */
    searchDevices: async (query: string): Promise<Device[]> => {
        const devicesCollection = database.get<Device>('devices')
        return await devicesCollection.query(
            Q.or(
                Q.where('name', Q.like(`%${query}%`)),
                Q.where('bluetooth_id', Q.like(`%${query}%`))
            )
        ).fetch()
    },

    /**
     * Calculate device status based on deployments
     */
    calculateDeviceStatus: async (deviceId: string): Promise<DeviceStatus> => {
        // Check for active deployment
        const deploymentsCollection = database.get<Deployment>('deployments')
        const activeDeployments = await deploymentsCollection.query(
            Q.where('device_id', deviceId),
            ...openDeploymentClauses()
        ).fetch()

        if (activeDeployments.length > 0) {
            return 'deployed'
        }

        // Check if any ended deployment exists
        const endedDeployments = await deploymentsCollection.query(
            Q.where('device_id', deviceId),
            ...endedDeploymentClauses(),
            Q.sortBy('deployment_end', Q.desc),
            Q.take(1)
        ).fetch()

        if (endedDeployments.length > 0) {
            return 'prepared' // Device has been deployed before
        }

        return 'needs_preparation'
    },

    /**
     * Get device with full status information
     */
    getDeviceWithStatus: async (deviceId: string): Promise<DeviceWithStatus | undefined> => {
        const device = await DeviceService.getDeviceById(deviceId)
        if (!device) return undefined

        const status = await DeviceService.calculateDeviceStatus(deviceId)
        const deploymentsCollection = database.get<Deployment>('deployments')

        // Get active deployment if deployed
        let activeDeployment: Deployment | undefined
        if (status === 'deployed') {
            const deployments = await deploymentsCollection.query(
                Q.where('device_id', deviceId),
                ...openDeploymentClauses(),
                Q.sortBy('deployment_start', Q.desc)
            ).fetch()
            activeDeployment = deployments[0]
        }

        // Get most recent ended deployment (for "last session" display)
        let lastDeployment: Deployment | undefined
        const endedDeployments = await deploymentsCollection.query(
            Q.where('device_id', deviceId),
            ...endedDeploymentClauses(),
            Q.sortBy('deployment_end', Q.desc),
            Q.take(1)
        ).fetch()
        lastDeployment = endedDeployments[0]

        return {
            device,
            status,
            activeDeployment,
            lastDeployment,
        }
    },

    /**
     * Get deployment history for a device
     */
    getDeviceDeploymentHistory: async (deviceId: string): Promise<Deployment[]> => {
        const deploymentsCollection = database.get<Deployment>('deployments')
        return await deploymentsCollection.query(
            Q.where('device_id', deviceId),
            Q.sortBy('deployment_start', Q.desc)
        ).fetch()
    },

    /**
     * Ask the server for a camera this phone has no row for, by its Bluetooth
     * address or its DevEUI (#451, #685). A row this account may read is
     * written to the phone under the server's id, with no outbox CREATE:
     * `bluetooth_id` is unique on the server, so a second id for the camera
     * would be refused on every sync. When the two keys name different rows the
     * address wins and the clash is logged. "none" means no live row: the
     * camera is unregistered, or its row was deleted (#501). Offline, failed,
     * slower than SERVER_LOOKUP_MS, or with neither key, the answer is
     * "unchecked".
     */
    adoptFromServer: async (keys: { address?: string | null; deviceEui?: string | null }): Promise<ServerDeviceLookup> => {
        if (!keys.address && !keys.deviceEui) return { kind: 'unchecked' }
        if (await isKnownOffline()) return { kind: 'unchecked' }
        const bluetoothId = keys.address ?? `DevEUI ${keys.deviceEui}`

        let timer: ReturnType<typeof setTimeout> | undefined
        const timedOut = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new TypeError(`Network request timed out after ${SERVER_LOOKUP_MS / 1000} s`)),
                SERVER_LOOKUP_MS,
            )
        })
        let row: DeviceRow | null
        try {
            const found = await Promise.race([fetchLiveCameraRow(keys), timedOut])
            row = found.row
            if (found.clash) {
                logWarn(`[DeviceService] Camera ${bluetoothId}: its address names row ${found.row?.id}, its DevEUI names row ${found.clash.id}; took the address's`)
            }
        } catch (error) {
            logCloudFailure('[DeviceService] Could not ask the server about this camera:', error)
            return { kind: 'unchecked' }
        } finally {
            clearTimeout(timer)
        }
        if (!row) return { kind: 'none' }

        const serverRow = row
        try {
            await database.write(async () => {
                await database.batch(await prepareDeviceRow(serverRow))
            })
            const device = await DeviceService.getDeviceById(serverRow.id)
            if (!device) throw new Error(`device ${serverRow.id} not found after writing it`)
            log(`[DeviceService] Camera ${bluetoothId} is on the server as ${serverRow.id}, written to the phone`)
            return { kind: 'found', device }
        } catch (error) {
            logError("[DeviceService] Could not write the server's row for this camera to the phone:", error)
            return { kind: 'unchecked' }
        }
    },

    /**
     * Register a camera the server has no row for, from BLE discovery.
     *
     * No organisation: since ww-backend #346 a camera belongs to none (#327).
     * Any signed-in account but the demo one may register one, and every such
     * account reads every camera. `devices.organisation_id` is gone from both
     * sides (ww-backend #394, #533).
     *
     * `deviceEui` is the camera's LoRaWAN DevEUI as 16 hex digits, read over BLE
     * by `resolveCamera` (#536). After the insert only a ww_admin may change
     * it; a camera registered without one is filled once (`fillDeviceEui`).
     */
    createDevice: async (bluetoothId: string, name: string, userId: string, deviceEui?: string): Promise<Device> => {
        const devicesCollection = database.get<Device>('devices')

        let newDevice: Device | undefined

        await database.write(async () => {
            newDevice = devicesCollection.prepareCreate(device => {
                device.bluetoothId = bluetoothId
                device.name = name
                if (deviceEui) device.deviceEui = deviceEui
            })

            const outboxOp = OutboxService.recordOperation({
                operation: 'CREATE',
                tableName: 'devices',
                recordId: newDevice.id,
                payload: {
                    id: newDevice.id,
                    bluetooth_id: bluetoothId,
                    name: name,
                    device_eui: deviceEui ?? null,
                    modified_by: userId
                }
            })

            await database.batch(newDevice, outboxOp)
        })

        if (!newDevice) throw new Error("Failed to create device")

        return newDevice
    },

    /**
     * Save a DevEUI read from the camera on a record that has none, and queue
     * it for the server (#620). Never over one the record has: a ww_admin's
     * value wins, and a camera that reports another is only logged. Returns
     * whether it filled.
     *
     * The UPDATE carries the stored name: `push_changes` sets a device's name
     * from every update, and counts a field worker's update, which row-level
     * security keeps from the name, as applied only when it filled the DevEUI
     * and named the stored name (ww-backend #420). `fill_device_eui` takes the
     * DevEUI only for a live camera with none. No `user_id` on the operation,
     * as for the CREATE: it is the camera's, not one account's work (#267).
     */
    fillDeviceEui: async (deviceId: string, deviceEui: string, userId?: string): Promise<boolean> => {
        return await database.write(async () => {
            const device = await database.get<Device>('devices').find(deviceId)
            if (device.deviceEui) {
                if (device.deviceEui.toUpperCase() !== deviceEui.toUpperCase()) {
                    logWarn(`[DeviceService] Camera ${device.bluetoothId} reports DevEUI ${deviceEui}, its record has ${device.deviceEui}: kept the record's`)
                }
                return false
            }
            const outboxOp = OutboxService.recordOperation({
                operation: 'UPDATE',
                tableName: 'devices',
                recordId: device.id,
                payload: {
                    id: device.id,
                    name: device.name,
                    device_eui: deviceEui,
                    modified_by: userId ?? null,
                },
            })
            await database.batch(device.prepareUpdate(d => { d.deviceEui = deviceEui }), outboxOp)
            log(`[DeviceService] Camera ${device.bluetoothId} DevEUI ${deviceEui} saved, it goes to the server at the next sync`)
            return true
        })
    },
}
