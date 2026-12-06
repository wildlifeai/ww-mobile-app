import { Model } from '@nozbe/watermelondb'
import { field, text, date, readonly } from '@nozbe/watermelondb/decorators'

export default class Project extends Model {
    static table = 'projects'
    static associations = {
        deployments: { type: 'has_many', foreignKey: 'project_id' },
        organisations: { type: 'belongs_to', key: 'organisation_id' },
    } as const

    @field('organisation_id') organisationId!: string
    @text('name') name!: string
    @text('description') description?: string | null
    @field('is_active') isActive!: boolean
    @field('sampling_design_id') samplingDesignId?: number | null
    @field('activity_detection_sensitivity_id') activityDetectionSensitivityId?: number | null
    @field('capture_method_id') captureMethodId?: number | null
    @field('model_id') modelId?: string | null
    @field('is_baited') isBaited?: boolean
    @field('is_monitoring_marked_individuals') isMonitoringMarkedIndividuals?: boolean
    @field('timelapse_interval_seconds') timelapseIntervalSeconds?: number | null
    @field('record_gps_in_images') recordGpsInImages!: boolean
    @field('lorawan_required') lorawanRequired!: boolean
    /** Minutes between LoRaWAN check-ins, written as op32 when LoRaWAN is required (#551). Set on the website. */
    @field('lorawan_ping_minutes') lorawanPingMinutes!: number
    /** Capture flash mode written to the device as op34: off | light_sensor | always_on | time_of_day */
    @text('flash_mode') flashMode!: string
    /** LED the capture flash uses, written as op13: white | ir */
    @text('flash_led') flashLed!: string
    /** time_of_day only: start of the flash window, minutes after midnight UTC (op35) */
    @field('flash_window_start_minutes_utc') flashWindowStartMinutesUtc?: number | null
    /** time_of_day only: length of the flash window in minutes (op36) */
    @field('flash_window_minutes') flashWindowMinutes?: number | null
    /** Pictures per trigger, 1 to 10, written as op5 (doubled with the raw BMP) */
    @field('photos_per_trigger') photosPerTrigger!: number
    /** Milliseconds between those pictures, 200 to 2000, written as op6 */
    @field('photo_interval_milliseconds') photoIntervalMilliseconds!: number
    /** On-device detection threshold, percent, 50 to 99, written as op16 unchanged (Seeed PR #289) */
    @field('detection_threshold_pct') detectionThresholdPct!: number
    @field('is_archived') isArchived!: boolean
    /** The project's GBIF dataset, set on the website for the GBF report (ww-backend #329) */
    @text('gbif_dataset_key') gbifDatasetKey?: string | null
    /** The project monitors an area under restoration, set on the website for the GBF report's Target 2 (ww-backend #442) */
    @field('restoration_site') restorationSite!: boolean
    @text('project_image') projectImage?: string | null
    @text('website') website?: string | null
    @text('created_by') createdBy?: string
    @text('modified_by') modifiedBy!: string

    @field('_version') version!: number
    @text('_custom_sync_status') customSyncStatus?: string

    @readonly @date('created_at') createdAt!: number
    @readonly @date('updated_at') updatedAt!: number
    @readonly @date('deleted_at') deletedAt!: number

    // @children('deployments') deployments: any // REMOVED: deployments table missing project_id column
}
