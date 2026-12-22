import { Q } from '@nozbe/watermelondb'

import database from '../database'
import type Deployment from '../database/models/Deployment'
import type Device from '../database/models/Device'
import type SyncOutbox from '../database/models/SyncOutbox'
import { DeviceRow, prepareDeviceRow } from './serverDevices'
import { forgetRow } from './cameraPeripheralMap'

/** The outbox statuses of a change not yet on the server, `orphaned` included since it may go back to `pending` */
export const NOT_UPLOADED = ['pending', 'failed', 'syncing', 'refused', 'orphaned']

/**
 * Move a stale local camera row onto the camera's kept row, in one write
 * (#451, #685):
 * - the kept row is written to the phone, from `target` when it is the
 *   server's row, else left as it is;
 * - the stale row's deployments, and the `device_id` in their queued changes,
 *   move to the kept row;
 * - the stale row's own queued changes not yet uploaded are marked synced,
 *   with `why`;
 * - the stale row is deleted from the phone.
 *
 * The sync's 23505 settle calls it when the server already has the camera
 * under another id, and `resolveCamera` when an iPhone meets a camera whose
 * row it made under its own id and the server shows that row no more. A
 * refused or orphaned change of a deployment keeps its status: only its device
 * changes. Returns what moved, for the log.
 */
export async function rehomeDevice(args: {
    fromId: string
    target: DeviceRow | { id: string }
    why: string
    /** Device changes already in hand, such as the CREATE being pushed; merged with the stored ones */
    deviceOps?: SyncOutbox[]
}): Promise<{ deployments: number; queued: number }> {
    const { fromId, target, why } = args
    const toId = target.id
    const outbox = database.get<SyncOutbox>('sync_outbox')

    const deviceOps = Array.from(new Map([
        ...(args.deviceOps ?? []),
        ...await outbox.query(
            Q.where('table_name', 'devices'),
            Q.where('record_id', fromId),
            Q.where('status', Q.oneOf(NOT_UPLOADED)),
        ).fetch(),
    ].map(op => [op.id, op])).values())
    const deploymentOps = (await outbox.query(
        Q.where('table_name', 'deployments'),
        Q.where('status', Q.oneOf(NOT_UPLOADED)),
    ).fetch()).filter(op => {
        try {
            return JSON.parse(op.payload).device_id === fromId
        } catch (e) {
            return false
        }
    })
    const deployments = await database.get<Deployment>('deployments')
        .query(Q.where('device_id', fromId))
        .fetch()
    const stale = await database.get<Device>('devices').find(fromId).catch(() => undefined)

    await database.write(async () => {
        await database.batch(
            ...('bluetooth_id' in target ? [await prepareDeviceRow(target)] : []),
            ...deployments.map(deployment => deployment.prepareUpdate(rec => {
                rec.deviceId = toId
            })),
            ...deploymentOps.map(op => op.prepareUpdate(o => {
                o.payload = JSON.stringify({ ...JSON.parse(op.payload), device_id: toId })
            })),
            ...deviceOps.map(op => op.prepareUpdate(o => {
                o.status = 'synced'
                o.errorMessage = why
            })),
            ...(stale && fromId !== toId ? [stale.prepareDestroyPermanently()] : []),
        )
    })
    await forgetRow(fromId)
    return { deployments: deployments.length, queued: deploymentOps.length }
}
