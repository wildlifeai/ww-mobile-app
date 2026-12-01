#!/usr/bin/env node
/**
 * Turn a bench log excerpt into a bench replay fixture, the script a Jest test
 * plays back through tests/setup/helpers/bleReplay.ts.
 *
 * Reads either leg of a bench log that carries the Bluetooth traffic:
 * - the nRF console (`nrf.log`): `BLE in: Received N bytes '<command>'` is a
 *   write from the app, `BLE out: Sent N bytes: '<line>'` a line the camera sent;
 * - the phone's logcat (`phone.log`, `app.log`) from a debug build:
 *   `Written <command> to the device ...` and
 *   `[useBleListeners] RAW_RX received for <id>: <line>`. A release build logs
 *   neither, so use the nRF leg for one. The phone log redacts `setutc`,
 *   `setgps` and the LoRaWAN keys as `[REDACTED]`, so those steps need writing
 *   out by hand; the nRF leg has them.
 *
 * Keeps only the command and line text and when each happened, in seconds from
 * the first step kept. Never copies anything else from the log: no device id,
 * no name, no other log line. A step that may hold a key, a token or a
 * LoRaWAN identifier is left out and marked with a comment, and the arguments
 * of `setutc` (a time) and `setgps` (a place) become `*`, which the replay
 * reads as any text.
 *
 *   node scripts/bench-log-to-replay.js <log> --from 22:19:31.8 --to 22:19:42.7 [--out <fixture>]
 *
 * Without --out it prints the fixture. Use --out from PowerShell, whose `>`
 * writes UTF-16 with a byte order mark. Times are the log's own, HH:MM:SS with
 * optional milliseconds, on one day. Read the result before committing it, and
 * cut steps that belong to another flow (the replay expects every write).
 */
const fs = require('fs')
const path = require('path')

/** A line that may hold a key, a token, a LoRaWAN identifier or an address. */
const SENSITIVE = /anon|eyJ|key|token|secret|password|appkey|appeui|joineui|nwkkey|apikey|eui|@/i
/** Commands whose arguments are a time or a place: kept as `*`. */
const ARGS_AS_WILDCARD = /^((?:AI )?set(?:utc|gps)) .+$/i

// The nRF console colours its lines with ANSI escapes, which start with the ESC control character
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g
const NRF_LINE = /^\[(\d{2}:\d{2}:\d{2}\.\d{3})\]\s?(.*)$/
const NRF_IN = /BLE in: Received\s+\d+ bytes '(.*)'$/
const NRF_OUT = /BLE out: Sent\s+\d+ bytes: '(.*)$/
const NRF_OUT_FAILED = /BLE out: Failed to send\s+\d+ bytes: '(.*)'$/
const PHONE_LINE = /^\d{2}-\d{2} (\d{2}:\d{2}:\d{2}\.\d{3}) .*?ReactNativeJS[^:]*: (.*)$/
const PHONE_WRITTEN = /^Written (.*) to the device .* \(\d{2}:\d{2}:\d{2}-\d{3}\)$/
const PHONE_RX = /^\[useBleListeners\] RAW_RX received for \S+?: (.*)$/

/** The longest a camera message runs over console lines before it is taken as cut off. */
const MAX_CONTINUATION_LINES = 20

function usage(message) {
    if (message) process.stderr.write(`${message}\n`)
    process.stderr.write('Usage: node scripts/bench-log-to-replay.js <log> --from HH:MM:SS[.mmm] --to HH:MM:SS[.mmm] [--out <fixture>]\n')
    process.exitCode = 2
}

/** `22:19:31.8` as `22:19:31.800`; `--to` without milliseconds runs to the end of that second. */
function clock(value, end) {
    const match = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(value || '')
    if (!match) return null
    const millis = match[4] === undefined ? (end ? '999' : '000') : match[4].padEnd(3, '0')
    return `${match[1].padStart(2, '0')}:${match[2]}:${match[3]}.${millis}`
}

const seconds = (time) => {
    const [h, m, s] = time.split(':')
    return Number(h) * 3600 + Number(m) * 60 + Number(s)
}

function parseArgs(argv) {
    const options = { log: null, from: null, to: null, out: null }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--from') options.from = clock(argv[++i], false)
        else if (arg === '--to') options.to = clock(argv[++i], true)
        else if (arg === '--out') options.out = argv[++i]
        else if (!options.log) options.log = arg
        else return null
    }
    return options.log && options.from && options.to ? options : null
}

/** Every write and camera line in the log, in order: `{ time, dir, text }`, or `{ time, note }`. */
function readSteps(lines) {
    const steps = []
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(ANSI, '').replace(/\r$/, '')

        const phone = PHONE_LINE.exec(line)
        if (phone) {
            const [, time, message] = phone
            const written = PHONE_WRITTEN.exec(message)
            const received = PHONE_RX.exec(message)
            if (written) {
                const redacted = written[1] === '[REDACTED]'
                if (redacted) steps.push({ time, note: 'The phone log redacts this command: write it out, for example "> setutc *"' })
                steps.push({ time, dir: '>', text: written[1] })
            } else if (received) {
                steps.push({ time, dir: '<', text: received[1] })
            }
            continue
        }

        const nrf = NRF_LINE.exec(line)
        if (!nrf) continue
        const [, time, message] = nrf
        const written = NRF_IN.exec(message)
        if (written) {
            steps.push({ time, dir: '>', text: written[1] })
            continue
        }
        const failed = NRF_OUT_FAILED.exec(message)
        if (failed) {
            steps.push({ time, note: SENSITIVE.test(failed[1]) ? 'The nRF failed to send a line' : `The nRF failed to send: ${failed[1]}` })
            continue
        }
        const sent = NRF_OUT.exec(message)
        if (!sent) continue
        // A message with line breaks runs over the next console lines, to the closing quote
        let text = sent[1]
        let more = 0
        while (!text.endsWith("'") && more < MAX_CONTINUATION_LINES && i + 1 < lines.length) {
            const next = NRF_LINE.exec(lines[i + 1].replace(ANSI, '').replace(/\r$/, ''))
            if (!next) break
            i++
            more++
            text += `\n${next[2]}`
        }
        text = text.replace(/'$/, '')
        for (const part of text.split('\n')) {
            if (part.trim()) steps.push({ time, dir: '<', text: part })
        }
    }
    return steps
}

/** One fixture line: the time from the first step, the direction, the text with nothing sensitive in it. */
function fixtureLine(step, start) {
    if (step.note) return `# ${step.note}`
    const text = step.text.trim()
    if (SENSITIVE.test(text)) return `# (left out: a ${step.dir === '>' ? 'command' : 'camera line'} that may hold a key or an identifier)`
    const shown = step.dir === '>' ? text.replace(ARGS_AS_WILDCARD, '$1 *') : text
    return `${(seconds(step.time) - start).toFixed(3).padStart(8)} ${step.dir} ${shown}`
}

function main() {
    const options = parseArgs(process.argv.slice(2))
    if (!options) return usage()
    if (!fs.existsSync(options.log)) return usage(`No such log: ${options.log}`)

    const lines = fs.readFileSync(options.log, 'utf8').split('\n')
    const steps = readSteps(lines).filter(step => step.time >= options.from && step.time <= options.to)
    const first = steps.find(step => step.dir)
    if (!first) return usage(`Nothing sent or received between ${options.from} and ${options.to}`)

    const source = path.join(path.basename(path.dirname(path.resolve(options.log))), path.basename(options.log)).replace(/\\/g, '/')
    const start = seconds(first.time)
    const fixture = [
        '# Bench replay fixture, from scripts/bench-log-to-replay.js',
        `# Source: ${source}, ${options.from} to ${options.to}`,
        '# What: <what the excerpt shows, the camera, its BLE and AI firmware, the app build>',
        '#',
        '# Seconds from the first step; ">" the app writes, "<" the camera sends.',
        ...steps.map(step => fixtureLine(step, start)),
        '',
    ].join('\n')

    if (options.out) {
        fs.writeFileSync(options.out, fixture, 'utf8')
        process.stdout.write(`Wrote ${steps.filter(step => step.dir).length} steps to ${options.out}\n`)
    } else {
        process.stdout.write(fixture)
    }
}

main()
