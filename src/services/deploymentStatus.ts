import { Q } from '@nozbe/watermelondb'

// Deployment Status IDs based on backend deployment_statuses lookup table
// 1 = planned, 2 = started (active), 3 = ended
export const DEPLOYMENT_STATUS = {
    PLANNED: 1,
    STARTED: 2,
    ENDED: 3
}

/** An end at or before this, in epoch milliseconds, is no end: WatermelonDB once kept a missing date as 0. */
const NO_END_UP_TO_MS = 1000

/**
 * A deployment is open while it is started and has no end, the server's rule
 * (`deployments_one_open_per_device`, ww-backend PR 324). The status alone is
 * not enough: production held 154 deployments ended between January and May
 * 2026 whose status was still started, and reading the status alone sent each
 * camera to Stop Monitoring once per row (#681).
 */
export function isOpenDeployment(deployment: { deploymentStatusId?: number | null; deploymentEnd?: Date | null }): boolean {
    if (deployment.deploymentStatusId !== DEPLOYMENT_STATUS.STARTED) return false
    const end = deployment.deploymentEnd ? new Date(deployment.deploymentEnd).getTime() : null
    return end === null || Number.isNaN(end) || end <= NO_END_UP_TO_MS
}

/** `isOpenDeployment` as clauses, for a local query of deployments. */
export function openDeploymentClauses() {
    return [
        Q.where('deployment_status_id', DEPLOYMENT_STATUS.STARTED),
        Q.or(Q.where('deployment_end', null), Q.where('deployment_end', Q.lte(NO_END_UP_TO_MS))),
    ]
}

/** An ended deployment as clauses: ended, or started with an end (#681). */
export function endedDeploymentClauses() {
    return [
        Q.or(
            Q.where('deployment_status_id', DEPLOYMENT_STATUS.ENDED),
            Q.and(
                Q.where('deployment_status_id', DEPLOYMENT_STATUS.STARTED),
                Q.where('deployment_end', Q.gt(NO_END_UP_TO_MS)),
            ),
        ),
    ]
}
