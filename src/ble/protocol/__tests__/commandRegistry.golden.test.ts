import { AI_NOT_ANSWERING_MSG, CAMERA_BUSY_MSG, commandRegistry, parseLorawanRadioLine } from '../commandRegistry'

/**
 * Golden wire-format tests: one row per command in the registry.
 *
 * Each row pins two things and nothing else. The exact string the app sends
 * for representative arguments, and one reply line the device is known to
 * send that the command must accept. Both are cross-repo contracts with the
 * nRF relay and the Himax firmware, and both have been broken by edits that
 * looked local.
 *
 * The case that motivated this file: `setgps` was built in two formats by two
 * call sites, and the one the deployment used was silently discarded by the
 * firmware for as long as the code existed (#315). Nothing asserted the bytes
 * on the wire. Now something does: change a builder and the row fails, and
 * the change has to say why the device still accepts it.
 *
 * Reply lines are taken from bench captures where one exists, and otherwise
 * word for word from the firmware source (ww-hardware ble_commands.c, Seeed
 * CLI-commands.c and CLI-FATFS-commands.c, both `dev` on 4 December 2026), so
 * a row that fails after a firmware change is telling you the firmware moved,
 * which is exactly when the app has to move with it. Every pattern is anchored
 * to the start of its line, so no line the camera sends unasked ends a
 * command (#615).
 *
 * Adding a command means adding a row. The last test enforces that.
 */

type Row = {
    /** Arguments passed to the registry factory. */
    args?: unknown[]
    /** Exact string that must go to the device. */
    wire: string | RegExp
    /** One reply line the device sends that this command must accept as success. */
    accepts: string | string[]
    /** Reply lines that must be treated as failure, when the command has a failure matcher. */
    rejects?: string | string[]
}

const GOLDEN: Record<keyof typeof commandRegistry, Row> = {
    // -- nRF-answered --
    // WILD-JEI5, BLE 0.30.64, bench of 3 December 2026
    battery: { wire: 'battery', accepts: 'Battery = 3158mV 4%' },
    version: { wire: 'ver', accepts: 'WW500-C02 V 00.30.50 02:56:03 Sep 15 2026' },
    dfu: { wire: 'dfu', accepts: 'Device will enter DFU mode after disconnecting.' },
    reset: { wire: 'reset', accepts: 'Device will reset after disconnecting.' },
    // Word for word from processPing() in ww-hardware ble_commands.c (dev,
    // October 2026). `Not joined yet.` from WILD-7VQI, nRF 0.30.52, on the
    // bench on 1 October 2026 (#348); `OK` and `Busy` from the source only.
    ping: { wire: 'ping', accepts: ['OK', 'Not joined yet.', 'Busy'] },
    join: { wire: 'join', accepts: ['OK (one-off join, LoRaWAN is off)', 'OK', 'Already joined', 'Wrong state: JOINING'] },
    network: { wire: 'network', accepts: ['RSSI: -80dB, SNR: 5dB, PER: 0%. Last seen 3 minutes ago.', 'No network comms yet.'] },
    setutc: {
        args: ['2026-09-20T05:17:54.123Z'],
        wire: 'setutc 2026-09-20T05:17:54Z',
        accepts: 'UTC is: 2026-09-20T04:43:38Z',
    },
    disconnect: { wire: 'dis', accepts: 'Disconnecting' },
    // No firmware answers `flashh` or `camera_type`; the BLE processor says `Unrecognised`
    flashh: { wire: 'flashh', accepts: 'Flash header ok', rejects: 'Flash error' },
    // Word for word from getKey() and acutetech_utils_make_key() in ww-hardware (#536)
    deveui: { wire: 'get deveui', accepts: 'DevEui: 70:B3:D5:7E:D0:07:00:01', rejects: 'Failed 2' },
    appeui: { wire: 'get appeui', accepts: 'AppEui: 00:00:00:00:00:00:00:00' },
    appkey: { wire: 'get appkey', accepts: 'AppKey: 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00' },
    selftest: { wire: 'selftest', accepts: 'Error bits = 0x0000' },
    // processSelfTestAck() and ble_commands_process() in ww-hardware
    // ble_commands.c (dev 88d0d31b, BLE 0.30.64, #589); `Unrecognised` from
    // 0.30.63 and older, which the app counts as done
    selftestAck: {
        args: [0x1000],
        wire: 'selftest ack 1000',
        accepts: ['Error bits = 0x0000', 'Error bits = 0x0a00', 'Unrecognised'],
        rejects: "selftest ack: expected hex bits, e.g. 'selftest ack 1000'",
    },
    // Charles's bench lines, ww-hardware Fault_Handling.md "The `fault` command" (PR #73)
    fault: {
        wire: 'fault',
        accepts: [
            'fault error 0x00000004 ble_commands.c:991 0x00027151 0x00000000 1',
            'fault hardfault 0x00010000 -:0 0x000299b8 0x00027151 2',
            'fault none',
        ],
        rejects: 'Unrecognised command',
    },
    wake: { wire: 'wake', accepts: ['Wake', 'Waking AI processor', 'AI processor is awake'] },
    camera_type: { wire: 'camera_type', accepts: 'Camera type: RP3' },
    temp: { wire: 'temp', accepts: 'Temperature: 24.75C' },
    getutc: { wire: 'getutc', accepts: 'UTC is: 2026-10-06T04:12:33Z' },
    boardLed: { args: ['g', 2, 300], wire: 'flashg 2 300', accepts: 'Flashing 300ms 2 times' },

    // -- relayed to the Himax with the `AI ` prefix --
    // The end of the reply; WILD-JEI5, bench of 3 December 2026
    aiinfo: { wire: 'AI info', accepts: ['30514512 K available.', 'Unrecognised'] },
    aiver: { wire: 'AI ver', accepts: ['WW500_C02 05:31:26 Sep 15 2026', 'WW500_C02 11:04:05 Dec  3 2026'] },
    aireset: { wire: 'AI reset', accepts: 'Forcing reset soon.' },
    aidpd: { wire: 'AI dpd', accepts: 'Forcing DPD by clearing inactivity period', rejects: 'Unrecognised command' },
    // The OK with its CRC from WILD-7VQI on the bench, 1 October 2026 (#374).
    // The refusals word for word from prvFirmwareCommand, CLI-FATFS-commands.c
    // in the Seeed repo (dev, 8 October 2026): both come before flash is touched.
    aifirmware: {
        args: ['OUTPUT.IMG', '0x1A2B'],
        wire: 'AI firmware OUTPUT.IMG 0x1A2B',
        accepts: ['Firmware update OK', 'Firmware CRC 0xAE0D matched. Firmware update OK. Executes at next reset.'],
        rejects: [
            'Error: CRC mismatch - file 0x1234, expected 0x1A2B. Flash NOT modified.',
            "Error: cannot read '/MANIFEST/OUTPUT.IMG' for CRC check (4)",
        ],
    },
    enableCamera: { wire: 'AI enable', accepts: 'Enabled Camera System' },
    setdid: {
        args: ['e5b9721d-1959-48e4-8385-6c2c8d837cb9'],
        wire: 'AI setdid e5b9721d-1959-48e4-8385-6c2c8d837cb9',
        accepts: 'Deployment ID set to e5b9721d-1959-48e4-8385-6c2c8d837cb9',
        rejects: ['Error: UUID must be 36 characters (got 35).', 'Error: going to sleep, try again.'],
    },
    // The firmware parses six whitespace-separated fields after underscores are
    // turned into spaces. Decimal CSV is one token and is silently discarded (#315).
    setgps: {
        args: ["0°0'0.00\"_N_0°0'0.00\"_E_0.00_Above"],
        wire: "AI setgps 0°0'0.00\"_N_0°0'0.00\"_E_0.00_Above",
        accepts: 'Device GPS set',
        rejects: ['Error: GPS string too long.', 'Error: going to sleep, try again.'],
    },
    // prvGetgps() and exif_gps.c (Seeed dev 72c2c7e2): what that setgps
    // sets comes back as the second line, the firmware's defaults as the third (#601)
    getgps: {
        wire: 'AI getgps',
        accepts: [
            'Device Location: 45°30\'6.5" S 167°45\'0.12" E 320.50m above sea level',
            'Device Location: 0°0\'0.0" N 0°0\'0.0" E 0.0m above sea level',
            'Device Location: 0°0\'0" N 0°0\'0" E 0m above sea level',
        ],
        rejects: 'Unrecognised',
    },
    setop: {
        args: [{ index: 26, value: 0 }],
        wire: 'AI setop 26 0',
        accepts: 'Set OpParam 26 = 0',
        // The last is prvSetOpParam on Seeed PR #276 refusing op33 = 0.
        rejects: ['Error: index must be between 0 and 38.', 'Error: value required.', 'Error: 0 is not a valid value for op 33.'],
    },
    getops: {
        wire: 'AI getop -1',
        accepts: 'OpParams 2 1 0 0 3 1 500 0 1000 5 1 1000 100 0 1 1 18 1 0 1 0 2 50 65 0 0 0 286 326 1 110 1 0 0 0 0 0 ',
    },
    getop: {
        args: [19],
        wire: 'AI getop 19',
        accepts: 'OpParam 19 = 1',
        rejects: 'Error: index (40) must be between 0 and 36',
    },
    // Also the Engineer Console's one-tap "Take one photo" (COMMANDS.capture_one).
    capture: {
        args: [1, 500],
        wire: 'AI capture 1 500',
        accepts: 'Captured 1 images. Last is AAF67400.JPG (File write 20ms avg.)',
        // The second: a capture dropped during the camera's own burst, WILD-DKOB,
        // 6 December 2026 (CAPTURE_DROPPED_LINE, a temporary workaround)
        rejects: [
            'Capture failed after 0 of 1 images: No frame',
            "IMAGE task unhandled event 'Image Event Start Capture' in 'Wait For Timer'",
        ],
    },
    light: { wire: 'AI light', accepts: 'Checking light level...', rejects: 'Unrecognised command' },
    // The firmware's `flash` replies with an empty line; the processor's Sleep
    // a second later is the first thing to match. Bench 3 September 2026,
    // capture-flash-and-keep-awake: `AI flash 50 500` lit the LED.
    // Bench, 6 October 2026, WILD-5WGJ on a 5 October RP3 build
    vcm: {
        args: [1023],
        wire: 'AI vcm 1023',
        accepts: 'VCM position set to 1023',
        rejects: ['VCM write failed (1). Is the camera powered?', 'Unrecognised command'],
    },
    aiSetutc: {
        args: ['2026-10-06T04:12:33.123Z'],
        wire: 'AI setutc 2026-10-06T04:12:33Z',
        accepts: ['RTC set to 2026-10-06T04:12:33Z', 'RTC set to 2026-10-06T04:12:33Z (was out by 2s)'],
        rejects: 'Error -2',
    },
    aiGetutc: { wire: 'AI getutc', accepts: ['2026-10-06T04:12:33Z', '2026:10:06 04:12:33'], rejects: 'Error -3' },
    // Test mode bit 3 writes no file, so no name (WILD-CAAE, bench of 1 December 2026)
    captureBurst: {
        args: [10, 300],
        wire: 'AI capture 10 300',
        accepts: 'Captured 10 images. Last is  (File write 0ms avg.)',
        rejects: "IMAGE task unhandled event 'Image Event Start Capture' in 'NN Processing'",
    },
    aiflash: {
        args: [50, 500],
        wire: 'AI flash 50 500',
        accepts: 'Sleep',
        rejects: ['Unrecognised command', 'Must supply brightness in range 0-100'],
    },
    txfile: { args: ['AAF67400.JPG'], wire: 'AI txfile AAF67400.JPG', accepts: ['251568 bytes in AAF67400.JPG', "Failed to open 'AAF67400.JPG'. (4)"] },
    // `Unrecognised` is the RP3 build's answer, bench 4 September 2026 (Seeed #211).
    md: {
        args: [2],
        wire: 'AI md 2',
        accepts: 'MD sensitivity set to 2',
        // The last is the wording of Seeed PR #276, which takes 1-3 only.
        rejects: [
            'Sleep',
            'Unrecognised',
            'Error: Sensitivity must be an integer between 0 and 3.',
            'Error: Sensitivity must be 1, 2 or 3 (op 11 = 0 switches MD off).',
        ],
    },
    erasemodel: { wire: 'AI erasemodel', accepts: ['Requested NN model is erased', 'Erased OK'] },
    // The image task's word once the model is read (image_task.c)
    loadmodel: {
        args: [1, 1],
        wire: 'AI loadmodel 1 1',
        accepts: 'Updated OK',
        rejects: ['Update failed', 'Failed to send model update request'],
    },
    slots: {
        wire: 'AI slots',
        accepts: "Active slot 1 running 'RP3 (day/colour)'. Slot A: 'HM0360 (night/IR)', Slot B: 'RP3 (day/colour)'. Auto-switch: off",
        rejects: 'Slots error: cannot read slot selector',
    },
    switchslot: {
        wire: 'AI switchslot',
        accepts: "Switched to slot 0 ('HM0360 (night/IR)'). Reset scheduled.",
        rejects: ['Slot switch failed: cannot read slot selector', 'Slot switch failed (-3)'],
    },
    dir: { wire: 'AI dir', accepts: '2 dirs, 5 files.' },
    crc: { args: ['1V1.TFL'], wire: 'AI crc 1V1.TFL', accepts: 'CRC 0x35D1 (251568 bytes)', rejects: "Error: cannot open '1V1.TFL' (4)" },
    inithm0360: { wire: 'AI inithm0360', accepts: 'OK', rejects: 'Error.' },
}

describe('commandRegistry golden wire format', () => {
    for (const [name, row] of Object.entries(GOLDEN) as Array<[keyof typeof commandRegistry, Row]>) {
        describe(name, () => {
            const make = () => (commandRegistry[name] as (...a: any[]) => any)(...(row.args ?? []))

            it('sends exactly the agreed bytes', () => {
                const sent = make().build()
                if (row.wire instanceof RegExp) expect(sent).toMatch(row.wire)
                else expect(sent).toBe(row.wire)
            })

            it('accepts the reply the device actually sends', () => {
                for (const line of ([] as string[]).concat(row.accepts)) {
                    const cmd = make()
                    expect(cmd.successMatcher(line)).toBe(true)
                    cmd.collect(line)
                    expect(cmd.isComplete()).toBe(true)
                }
            })

            if (row.rejects) {
                it('treats the known failure line as a failure, not a timeout', () => {
                    for (const line of ([] as string[]).concat(row.rejects!)) {
                        const cmd = make()
                        expect(cmd.failureMatcher(line)).toBe(true)
                        cmd.collect(line)
                        expect(cmd.isComplete()).toBe(true)
                        expect(() => cmd.parser()).toThrow()
                    }
                })
            }
        })
    }

    // The camera's own lines, sent whatever the app is waiting for: the BLE
    // processor's LoRaWAN news (lorawan_actions.c, stateMachine.c) and its
    // `AI NACK` on an I2C address NACK, after which it sends the command again
    // (aiProcessor.c, #647), and the AI processor's photos and readings
    const UNASKED = [
        'Failed to join.', 'Joined.', 'Retrying transmission now.', 'Uplink message acknowledged.',
        'Uplink message NOT acknowledged.', 'Unconfirmed uplink message sent.', 'Downlink message. RSSI=-68dBm SNR=7dB. Rx 0 bytes.',
        'Join failed after 6 retries. Ping timer will try again in 4 hours.', 'Empty packet failed after 6 retries. Sending a ping in 5s.',
        'AI NACK', 'ftx err 4', 'AI CRC error', 'NN+', 'NN-', 'HM0360 motion in 22 blocks:', 'HM0360 AE regs:', 'AE Mean = 76',
        'AE light check: AGain = 0, conv=Y -> BRIGHT', 'Set OpParam 32 = 240', 'Format failed (FRESULT 1).',
    ]

    it.each(Object.keys(GOLDEN))('%s ends on no line the camera sends unasked (#615)', (name) => {
        const row = GOLDEN[name as keyof typeof commandRegistry]
        const make = () => (commandRegistry[name as keyof typeof commandRegistry] as (...a: any[]) => any)(...(row.args ?? []))
        for (const line of UNASKED) {
            const cmd = make()
            // `dir` keeps every line of the listing until its last
            if (cmd.match(line)) cmd.collect(line)
            expect(`${line}: ${cmd.isComplete()}`).toBe(`${line}: false`)
        }
    })

    it.each(Object.keys(GOLDEN))('%s ends on "AI processor not responding" when it is an AI command (#615)', (name) => {
        const row = GOLDEN[name as keyof typeof commandRegistry]
        const cmd = (commandRegistry[name as keyof typeof commandRegistry] as (...a: any[]) => any)(...(row.args ?? []))
        const line = 'AI processor not responding'
        const ends = cmd.build().startsWith('AI ')
        expect(cmd.match(line)).toBe(ends)
        if (!ends) return
        cmd.collect(line)
        expect(cmd.isComplete()).toBe(true)
        expect(() => cmd.getResult()).toThrow(AI_NOT_ANSWERING_MSG)
    })

    // The BLE processor's word for a write it did not take (ww-hardware issue 98,
    // BLE 0.30.65, #644); `ping` alone answers `Busy` of its own
    it.each(Object.keys(GOLDEN))('%s ends on `Busy`, unless it is `ping`', (name) => {
        const row = GOLDEN[name as keyof typeof commandRegistry]
        const cmd = (commandRegistry[name as keyof typeof commandRegistry] as (...a: any[]) => any)(...(row.args ?? []))
        expect(cmd.match('Busy')).toBe(true)
        cmd.collect('Busy')
        expect(cmd.isComplete()).toBe(true)
        if (name === 'ping') {
            expect(cmd.getResult()).toBe('busy')
        } else {
            expect(() => cmd.getResult()).toThrow(CAMERA_BUSY_MSG)
        }
    })

    it('sends both clocks whole seconds, given a time with or without milliseconds', () => {
        // Cutting the string at the `.` sent `...54ZZ` for one without.
        for (const time of ['2026-09-20T05:17:54.123Z', '2026-09-20T05:17:54Z']) {
            expect(commandRegistry.setutc(time).build()).toBe('setutc 2026-09-20T05:17:54Z')
            expect(commandRegistry.aiSetutc(time).build()).toBe('AI setutc 2026-09-20T05:17:54Z')
        }
        // And now, when no time is given.
        expect(commandRegistry.aiSetutc().build()).toMatch(/^AI setutc \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    })

    it('reads each ping reply as what the nRF did, and nothing else as a reply', () => {
        // Until #348 the Signal Test waited for `Pong` and timed out on every
        // answer, while Start Monitoring passed on `Not joined yet.`
        const read = (line: string) => {
            const cmd = commandRegistry.ping()
            cmd.collect(line)
            return cmd.parser()
        }
        expect(read('OK')).toBe('sent')
        expect(read('Not joined yet.')).toBe('not_joined')
        expect(read('Busy')).toBe('busy')
        // BLE 0.30.56 and later, with op32 at 0 (#535)
        expect(read("LoRaWAN is off. Use 'AI setop 32 <minutes>' or 'join'")).toBe('off')
        // The nRF's unprompted LoRaWAN lines, and what the app used to wait for
        for (const line of ['Joined.', 'Already joined', 'Unconfirmed uplink message sent.', 'Pong', 'Not Joined',
            'Uplink message acknowledged.', 'Downlink message. RSSI=-19dBm SNR=15dB. Rx 0 bytes.']) {
            expect(commandRegistry.ping().match(line)).toBe(false)
        }
    })

    // processJoin() in ww-hardware ble_commands.c; the one-off join is BLE 0.30.56 on (#552)
    it('reads each join reply, and not the join result that follows it', () => {
        const read = (line: string) => {
            const cmd = commandRegistry.join()
            cmd.collect(line)
            return cmd.parser()
        }
        expect(read('OK (one-off join, LoRaWAN is off)')).toBe('joining')
        expect(read('OK')).toBe('joining')
        expect(read('Already joined')).toBe('already_joined')
        expect(read('Wrong state: JOINING')).toBe('wrong_state')
        for (const line of ['Joined.', 'Failed to join.', 'Not joined yet.', 'OK then']) {
            expect(commandRegistry.join().match(line)).toBe(false)
        }
    })

    // The nRF's unasked radio lines, word for word from ww-hardware
    // lorawan_actions.c and as Charles's bench logged them (Nov 2026)
    it('reads the LoRaWAN lines the nRF sends unasked, and nothing else', () => {
        expect(parseLorawanRadioLine('Joined.')).toEqual({ kind: 'joined' })
        expect(parseLorawanRadioLine('Failed to join.')).toEqual({ kind: 'join_failed' })
        expect(parseLorawanRadioLine('Uplink message acknowledged.')).toEqual({ kind: 'acknowledged' })
        expect(parseLorawanRadioLine('Uplink message NOT acknowledged.')).toEqual({ kind: 'not_acknowledged' })
        expect(parseLorawanRadioLine('Downlink message. RSSI=-19dBm SNR=15dB. Rx 0 bytes.')).toEqual({ kind: 'downlink', rssi: -19, snr: 15 })
        expect(parseLorawanRadioLine('Downlink message. RSSI=-118dBm SNR=-9dB. Rx 5 bytes.')).toEqual({ kind: 'downlink', rssi: -118, snr: -9 })
        for (const line of ['Already joined', 'Not joined yet.', 'Unconfirmed uplink message sent.', 'OK',
            'RSSI: -80dB, SNR: 5dB, PER: 0%. Last seen 3 minutes ago.', 'Sensor: enabled. LoRaWan: Joined. Seq: 12']) {
            expect(parseLorawanRadioLine(line)).toBeNull()
        }
    })

    // ww-hardware PR #81 relays a server's op get or set by downlink to the AI
    // processor, and its reply reaches a connected phone unasked (#535)
    it('takes only the reply for the op it asked about', () => {
        const getop = commandRegistry.getop(19)
        expect(getop.match('OpParam 1 = 7')).toBe(false)
        expect(getop.match('OpParam 190 = 7')).toBe(false)
        expect(getop.match('OpParam 19 = 1')).toBe(true)

        const setop = commandRegistry.setop({ index: 26, value: 0 })
        expect(setop.match('Set OpParam 2 = 0')).toBe(false)
        expect(setop.match('Set OpParam 260 = 0')).toBe(false)
        expect(setop.match('OpParam 32 = 240')).toBe(false)
        expect(setop.match('Set OpParam 26 = 0')).toBe(true)
    })

    it('reads the DevEUI as 16 hex digits, the form The Things Network sends (#536)', () => {
        // Until #536 the pattern wanted a space straight after `DevEui` and
        // matched no reply the nRF sends
        const read = (line: string) => {
            const cmd = commandRegistry.deveui()
            cmd.collect(line)
            return cmd.parser()
        }
        expect(read('DevEui: 70:B3:D5:7E:D0:07:00:01')).toBe('70B3D57ED0070001')
        expect(read('DevEui: 70:b3:d5:7e:d0:07:00:01 ')).toBe('70B3D57ED0070001')
        for (const line of ['DevEui: 70:B3:D5:7E', 'AppEui: 70:B3:D5:7E:D0:07:00:01', 'DevEui 70B3D57ED0060B7C']) {
            expect(commandRegistry.deveui().match(line)).toBe(false)
        }
    })

    it('names each firmware update error code for the step xip_manager.c returns it from', () => {
        // The table ran one off from -2 until #374: -2 is the erase, not an SD read
        const failure = (code: number) => {
            const cmd = commandRegistry.aifirmware('OUTPUT.IMG', '0x1A2B')
            cmd.collect(`Firmware update FAILED (error ${code}). Existing firmware unchanged.`)
            return () => cmd.parser()
        }
        expect(failure(-1)).toThrow('Firmware update failed: firmware file not found on SD card, or the slot selector could not be read')
        expect(failure(-2)).toThrow('Firmware update failed: flash erase failed')
        expect(failure(-3)).toThrow('Firmware update failed: flash write failed')
        expect(failure(-4)).toThrow('Firmware update failed: flash verify mismatch, the data written does not match the file')
        expect(failure(-5)).toThrow('Firmware update failed: slot selector write failed')
        expect(failure(-6)).toThrow('Firmware update failed: unknown error (-6)')
    })

    it('has a golden row for every command in the registry', () => {
        // A new command with no row is the only way to reintroduce #315.
        const registered = Object.keys(commandRegistry).sort()
        const covered = Object.keys(GOLDEN).sort()
        expect(covered).toEqual(registered)
    })
})
