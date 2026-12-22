import { renderHook } from '@testing-library/react-native'

import { configuredOps, DeploymentConfig, flashUpdates, useDeploymentConfiguration } from '../useDeploymentConfiguration'
import { FACTORY_DEFAULTS, OP_PARAMETER } from '../useDeviceSettings'
import { executeResetToDefaults } from '../../ble/workflows/resetToDefaults'
import { createBleSession } from '../../ble/session/createBleSession'

jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))

/**
 * Start Monitoring resets the camera and then configures it. The reset used to
 * write the factory value of every op the configuration then wrote again: on
 * the bench on 15 December 2026, op6, op8, op16, op17 and op32 on every start,
 * 1.7 s on a slow link. The reset now leaves `configuredOps` to the
 * configuration. These tests hold the camera to the same end state as before,
 * with each op written once.
 */

/** A camera that applies every `AI setop` it is sent to its own table */
const makeCamera = (ops: string[]) => {
    const table = [...ops]
    const lines: string[] = []
    return {
        table,
        lines,
        execute: jest.fn(async (build: any) => {
            const command = typeof build === 'function' ? build() : build
            const line: string = command?.build?.() ?? ''
            lines.push(line)
            const setop = /^AI setop (\d+) (-?\d+)$/.exec(line)
            if (setop) table[Number(setop[1])] = setop[2]
            return true
        }),
    }
}

/** What the last deployment left on the camera: no op at its factory value */
const leftByLastDeployment = (): string[] =>
    Array.from({ length: 37 }, (_, index) => {
        const factory = FACTORY_DEFAULTS[index]
        return factory === undefined ? '0' : (factory + 7).toString()
    })

const PROJECTS: [string, DeploymentConfig][] = [
    ['motion with a burst, threshold and LoRaWAN', {
        deploymentId: 'd',
        captureMethod: 'activity',
        mdSensitivity: 2,
        flash: { flash_type: 'none' } as any,
        burst: { photos_per_trigger: 3, photo_interval_milliseconds: 1000 },
        detectionThreshold: { detection_threshold: 57 } as any,
        lorawanRequired: false,
    }],
    ['timelapse with a single picture', {
        deploymentId: 'd',
        captureMethod: 'timelapse',
        timelapseInterval: 600,
        burst: { photos_per_trigger: 1, photo_interval_milliseconds: 500 },
        lorawanRequired: true,
        lorawanPingMinutes: 60,
    }],
    ['motion with the light-sensor IR flash and day/night switching', {
        deploymentId: 'd',
        captureMethod: 'activity',
        flash: { flash_mode: 'light_sensor', flash_led: 'ir' } as any,
        burst: { photos_per_trigger: 3, photo_interval_milliseconds: 1000 },
        lorawanRequired: true,
        lorawanPingMinutes: 240,
        dayNightSwitching: true,
    }],
    ['motion with an IR flash at a chosen brightness', {
        deploymentId: 'd',
        captureMethod: 'activity',
        flash: { flash_mode: 'always_on', flash_led: 'ir' } as any,
        flashBrightness: 75,
    }],
    ['an unknown capture method', {
        deploymentId: 'd',
        captureMethod: 'unknown',
    }],
]

/** Reset then configure, as Start Monitoring does, with or without leaving the configured ops */
const resetThenConfigure = async (config: DeploymentConfig, writeOnce: boolean) => {
    const camera = makeCamera(leftByLastDeployment())
    ;(createBleSession as jest.Mock).mockReturnValue(camera)
    const before = [...camera.table]

    const afterReset = await executeResetToDefaults(camera as any, {
        currentOps: before,
        skipIdentityReset: true,
        preserveModel: true,
        leaveToCaller: writeOnce ? configuredOps(config, before) : undefined,
    })
    const { result } = await renderHook(() => useDeploymentConfiguration())
    await result.current.configure({ id: 'dev' } as any, config, afterReset!)
    return camera
}

const setops = (lines: string[]) => lines.filter(line => line.startsWith('AI setop '))
const opsWritten = (lines: string[]) => setops(lines).map(line => Number(line.split(' ')[2]))

describe('Start Monitoring writes each op once', () => {
    it.each(PROJECTS)('leaves the camera as two writes did: %s', async (_, config) => {
        const twice = await resetThenConfigure(config, false)
        const once = await resetThenConfigure(config, true)

        expect(once.table).toEqual(twice.table)
        expect(setops(once.lines).length).toBeLessThanOrEqual(setops(twice.lines).length)
    })

    it('spares the five writes the bench saw on every start', async () => {
        const config = PROJECTS[0][1]
        const twice = await resetThenConfigure(config, false)
        const once = await resetThenConfigure(config, true)

        expect(setops(twice.lines).length - setops(once.lines).length).toBeGreaterThanOrEqual(5)
    })

    it.each(PROJECTS)('writes no op twice: %s', async (_, config) => {
        const once = await resetThenConfigure(config, true)
        const written = opsWritten(once.lines)

        // op8 is the exception the configuration makes itself: the capture
        // method writes it, then a burst raises it past the interval
        const repeated = written.filter((index, i) => written.indexOf(index) !== i)
        expect(repeated.filter(index => index !== OP_PARAMETER.INTERVAL_BEFORE_DPD)).toEqual([])
    })

    it('still writes the factory value of an op the configuration does not write', async () => {
        const config = PROJECTS[0][1]
        const once = await resetThenConfigure(config, true)

        expect(configuredOps(config, leftByLastDeployment()).has(OP_PARAMETER.MD_FLASH_LED)).toBe(false)
        expect(once.table[OP_PARAMETER.MD_FLASH_LED]).toBe(FACTORY_DEFAULTS[OP_PARAMETER.MD_FLASH_LED].toString())
    })
})

describe('configuredOps', () => {
    it('names every op configure writes against an all-wrong table', async () => {
        for (const [, config] of PROJECTS) {
            const camera = makeCamera(leftByLastDeployment().map(() => '9999'))
            ;(createBleSession as jest.Mock).mockReturnValue(camera)
            const { result } = await renderHook(() => useDeploymentConfiguration())
            await result.current.configure({ id: 'dev' } as any, config, [...camera.table])

            expect(new Set(opsWritten(camera.lines))).toEqual(configuredOps(config, camera.table))
        }
    })

    it('leaves out op32 on firmware where it is not the LoRaWAN ping', () => {
        const shortTable = Array.from({ length: OP_PARAMETER.FLASH_MODE }, () => '0')

        expect(configuredOps({ deploymentId: 'd', captureMethod: 'activity', lorawanRequired: true }, shortTable)
            .has(OP_PARAMETER.LORAWAN_PING_MINUTES)).toBe(false)
    })
})

describe('day/night switching', () => {
    it('leaves op26 on and the light checked every 30 min', async () => {
        const camera = await resetThenConfigure(PROJECTS[2][1], true)

        expect(camera.table[OP_PARAMETER.SLOT_SWITCH]).toBe('1')
        expect(camera.table[OP_PARAMETER.AE_CHECK_INTERVAL]).toBe('30')
    })

    it('leaves the reset\'s op26 = 0 when the plan said off, with the light-sensor timer still on', async () => {
        const camera = await resetThenConfigure({ ...PROJECTS[2][1], dayNightSwitching: false }, true)

        expect(camera.table[OP_PARAMETER.SLOT_SWITCH]).toBe('0')
        expect(camera.table[OP_PARAMETER.AE_CHECK_INTERVAL]).toBe('30')
    })

    it('writes op26 after everything else, so the camera cannot switch mid-configuration', async () => {
        const camera = await resetThenConfigure(PROJECTS[2][1], true)
        const written = opsWritten(camera.lines)

        expect(written[written.length - 1]).toBe(OP_PARAMETER.SLOT_SWITCH)
    })
})

describe('the flash brightness (op9 photos, op22 motion frames)', () => {
    const lit: DeploymentConfig = {
        deploymentId: 'd',
        captureMethod: 'activity',
        flash: { flash_mode: 'light_sensor', flash_led: 'ir' } as any,
        flashBrightness: 75,
    }
    const brightnessAfter = async (config: DeploymentConfig) => {
        const { table } = await resetThenConfigure(config, true)
        return [table[OP_PARAMETER.LED_BRIGHTNESS], table[OP_PARAMETER.MD_FLASH_BRIGHTNESS_PERCENT]]
    }

    it('writes the chosen brightness to both', async () => {
        expect(await brightnessAfter(lit)).toEqual(['75', '75'])
    })

    it('leaves both at the reset\'s 50 with the flash off, or no brightness given', async () => {
        expect(await brightnessAfter({ ...lit, flash: { flash_mode: 'off', flash_led: 'ir' } as any })).toEqual(['50', '50'])
        expect(await brightnessAfter({ ...lit, flashBrightness: undefined })).toEqual(['50', '50'])
    })

    it('leaves op22 alone on a 23-entry table, where it is a flash duration', () => {
        expect(flashUpdates(lit.flash!, Array(23).fill('0'), 75)).toEqual([
            { index: OP_PARAMETER.FLASH_LED, value: 2 },
            { index: OP_PARAMETER.LED_BRIGHTNESS, value: 75 },
        ])
    })
})

describe('the light check timer (op24)', () => {
    const fullTable = leftByLastDeployment()

    // 18 December 2026: the firmware checks the light only after a photo and
    // on this timer, and arms the night IR for motion only after a DARK check.
    // Without the timer a quiet camera at dusk never notices the night.
    it('is 30 min for a light-sensor flash, without day/night switching too', async () => {
        const config: DeploymentConfig = {
            deploymentId: 'd',
            captureMethod: 'activity',
            flash: { flash_mode: 'light_sensor', flash_led: 'white' } as any,
        }
        const camera = await resetThenConfigure(config, true)

        expect(camera.table[OP_PARAMETER.AE_CHECK_INTERVAL]).toBe('30')
        expect(camera.table[OP_PARAMETER.SLOT_SWITCH]).toBe('0')
    })

    it.each(['off', 'always_on', 'time_of_day'])('stays at the reset\'s 0 for flash mode %s', (mode) => {
        const updates = flashUpdates({ flash_mode: mode, flash_led: 'ir' } as any, fullTable)
        expect(updates.map(u => u.index)).not.toContain(OP_PARAMETER.AE_CHECK_INTERVAL)
    })

    it('is not written on firmware without the flash mode', () => {
        const shortTable = Array.from({ length: OP_PARAMETER.FLASH_MODE }, () => '0')
        expect(flashUpdates({ flash_mode: 'light_sensor', flash_led: 'ir' } as any, shortTable))
            .toEqual([{ index: OP_PARAMETER.FLASH_LED, value: 2 }])
    })
})
