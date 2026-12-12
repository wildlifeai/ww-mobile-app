import { rxRouter } from '../rxRouter';
import { bleTransport } from '../bleTransportController';
import { runCommandPipeline } from '../runCommandPipeline';
import { CAPTURE_DROPPED_MSG, commandRegistry, isSleepRefusal } from '../commandRegistry';
import { SLEEP_REFUSAL_MAX_RESENDS, SLEEP_REFUSAL_WAIT_MS } from '../deviceSleep';
import { BLE_PROTOCOL_TIMINGS } from '../protocolConstants';
import { FileTransferError } from '../fileTransfer/fileTransferTypes';
import * as transport from '../../transport';

/**
 * A command the AI processor refuses on its way to sleep is sent again after
 * each Sleep, three times at most (Victor, 4 December 2026, on Charles Palmer's
 * update advice, Seeed `dev` 9a217a24). Through the real router, transport and
 * pipeline, with only the BLE write simulated, on the fake clock. The file
 * transfer's FILE_START is in runFileTransferPipeline.sleepRefusal.test.ts.
 */

jest.mock('../../transport', () => ({
  writeToDevice: jest.fn(),
}));
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }));

const DEVICE_ID = 'sleep_refusal_device';
const peripheral = { id: DEVICE_ID, name: 'Sim', rssi: -50, connected: true } as any;
const mockWrite = transport.writeToDevice as jest.Mock;

// Word for word from the firmware: Seeed #296 and #207, prvFirmwareCommand
const GOING_TO_SLEEP = 'Error: going to sleep, try again.';
const FIRST_SLEEP = 'Error: no captures until after the first sleep.';
const CANNOT_READ = "Error: cannot read '/MANIFEST/R6C03044.IMG' for CRC check (4)";

const reply = (text: string) => rxRouter.handleIncomingBytes(DEVICE_ID, Buffer.from(`${text}\n`));

/** One write's answer: the lines to send back, each `ms` after the write. */
type Answer = Array<[number, string]>;

/** Answer the Nth write with `answers[N]`, and keep when each write went out. */
const answerWrites = (answers: Answer[]) => {
  const sentAt: number[] = [];
  let call = 0;
  mockWrite.mockImplementation(async () => {
    sentAt.push(Date.now());
    for (const [ms, line] of answers[call++] ?? []) setTimeout(() => reply(line), ms);
    return true;
  });
  return sentAt;
};

const refused = (line: string): Answer => [[20, line], [300, 'Sleep']];

/** Run a command to its end on the fake clock: what it resolved, or the error it ended with. */
const run = async (command: () => any, ms = 10_000) => {
  const settled = bleTransport
    .enqueue((signal) => runCommandPipeline(peripheral, command, { signal }))
    .then((value) => ({ value }), (error: Error) => ({ error }));
  await jest.advanceTimersByTimeAsync(ms);
  return settled;
};

beforeEach(() => {
  jest.clearAllMocks();
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
});

afterEach(() => {
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
});

// Each command that can be refused on the way to sleep: its refusal, and the
// reply it resolves on once the processor has slept
const COMMANDS: Array<[string, () => any, string, string, unknown]> = [
  ['capture', () => commandRegistry.capture(1, 500), GOING_TO_SLEEP, 'Captured 1 images. Last is IMAGE001.JPG', 'IMAGE001.JPG'],
  ['capture, cold boot', () => commandRegistry.capture(1, 500), FIRST_SLEEP, 'Captured 1 images. Last is IMAGE001.JPG', 'IMAGE001.JPG'],
  ['captureBurst', () => commandRegistry.captureBurst(3, 500), GOING_TO_SLEEP, 'Captured 3 images', 3],
  ['light', () => commandRegistry.light(), GOING_TO_SLEEP, 'Checking light level...', true],
  ['setop', () => commandRegistry.setop({ index: 17, value: 2 }), GOING_TO_SLEEP, 'Set OpParam 17 = 2', true],
  ['setdid', () => commandRegistry.setdid(null), GOING_TO_SLEEP, 'Deployment ID set to 00000000-0000-0000-0000-000000000000', true],
  ['setgps', () => commandRegistry.setgps('0 0 N 0 0 E 0 Above'), GOING_TO_SLEEP, 'Device GPS set', true],
  ['md', () => commandRegistry.md(2), GOING_TO_SLEEP, 'MD sensitivity set to 2', true],
  ['aifirmware', () => commandRegistry.aifirmware('R6C03044.IMG', '0xC825'), CANNOT_READ, 'Firmware CRC 0xC825 matched. Firmware update OK. Executes at next reset.', { kind: 'installed' }],
];

describe.each(COMMANDS)('`%s` refused on the way to sleep', (_name, command, refusal, done, result) => {
  it.each([1, 2, 3])('is sent again after each of %i Sleeps, and resolves', async (refusals) => {
    const sentAt = answerWrites([...Array(refusals).fill(refused(refusal)), [[20, done]]]);

    expect(await run(command)).toEqual({ value: result });
    expect(mockWrite).toHaveBeenCalledTimes(refusals + 1);
    const wire = mockWrite.mock.calls.map((call) => call[1]);
    expect(new Set(wire).size).toBe(1);
    // Each resend goes out on the Sleep, after the settle, never on a timer
    for (let i = 1; i < sentAt.length; i++) {
      expect(sentAt[i] - sentAt[i - 1]).toBe(300 + BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS);
    }
  });

  it('gives up with the refusal after three resends', async () => {
    answerWrites(Array(SLEEP_REFUSAL_MAX_RESENDS + 2).fill(refused(refusal)));

    const outcome = await run(command);
    expect((outcome as { error: Error }).error.message).toContain(refusal);
    expect(isSleepRefusal((outcome as { error: Error }).error)).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(SLEEP_REFUSAL_MAX_RESENDS + 1);
  });

  it('sends nothing again without a Sleep', async () => {
    answerWrites([[[20, refusal]], [[20, done]]]);

    const outcome = await run(command, SLEEP_REFUSAL_WAIT_MS + 5_000);
    expect((outcome as { error: Error }).error.message).toContain(refusal);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });
});

describe('a command refused on the way to sleep, and then something else', () => {
  it('gives up at once when the resend is refused for another reason', async () => {
    const invalid = 'Error: 0 is not a valid value for op 33.';
    answerWrites([refused(GOING_TO_SLEEP), [[20, invalid], [300, 'Sleep']], [[20, 'Set OpParam 33 = 0']]]);

    const outcome = await run(() => commandRegistry.setop({ index: 33, value: 0 }));
    expect((outcome as { error: Error }).error.message).toBe(`setop failed: ${invalid}`);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('gives up at once on a capture the camera abandoned after a resend', async () => {
    const failed = 'Capture failed after 0 of 1 images: No frame';
    answerWrites([refused(GOING_TO_SLEEP), [[20, failed], [300, 'Sleep']], [[20, 'Captured 1 images. Last is IMAGE001.JPG']]]);

    const outcome = await run(() => commandRegistry.capture(1, 500));
    expect((outcome as { error: Error }).error.message).toBe(failed);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('never sends `firmware` again on a CRC mismatch, Sleep or not', async () => {
    const mismatch = 'Error: CRC mismatch - file 0x1234, expected 0xC825. Flash NOT modified.';
    answerWrites([[[20, mismatch], [300, 'Sleep']], [[20, 'Firmware update OK']]]);

    const outcome = await run(() => commandRegistry.aifirmware('R6C03044.IMG', '0xC825'));
    expect((outcome as { error: Error }).error.message).toBe(`aifirmware failed: ${mismatch}`);
    expect(isSleepRefusal((outcome as { error: Error }).error)).toBe(false);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('does not spend the retry budget on a refusal: setdid, allowed three retries, waits for the Sleep', async () => {
    answerWrites([[[20, GOING_TO_SLEEP]], [[20, 'Deployment ID set to 00000000-0000-0000-0000-000000000000']]]);

    const outcome = await run(() => commandRegistry.setdid(null), SLEEP_REFUSAL_WAIT_MS + 5_000);
    expect((outcome as { error: Error }).error.message).toBe(`setdid failed: ${GOING_TO_SLEEP}`);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('takes a Sleep that arrives with the refusal, in the same notification', async () => {
    let call = 0;
    const sentAt: number[] = [];
    mockWrite.mockImplementation(async () => {
      sentAt.push(Date.now());
      const text = call++ === 0 ? `${GOING_TO_SLEEP}\nSleep\n` : 'Set OpParam 17 = 2\n';
      setTimeout(() => rxRouter.handleIncomingBytes(DEVICE_ID, Buffer.from(text)), 20);
      return true;
    });

    expect(await run(() => commandRegistry.setop({ index: 17, value: 2 }))).toEqual({ value: true });
    expect(sentAt[1] - sentAt[0]).toBe(20 + BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS);
  });

  it('does not count the Sleep that answered the refusal before', async () => {
    answerWrites([refused(GOING_TO_SLEEP), [[20, GOING_TO_SLEEP]], [[20, 'Set OpParam 17 = 2']]]);

    const outcome = await run(() => commandRegistry.setop({ index: 17, value: 2 }), SLEEP_REFUSAL_WAIT_MS + 5_000);
    expect((outcome as { error: Error }).error.message).toBe(`setop failed: ${GOING_TO_SLEEP}`);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });
});

// Seeed issue 321, closed as not planned: a capture that lands in the camera's own
// burst is acknowledged, then dropped with this unprompted line (bench, WILD-DKOB,
// 6 December 2026, 6 times in 6), and the burst ends in Sleep. The app's flows also
// turn motion detection and time-lapse off around their photos (capturePause, #684),
// so the resend after that Sleep is taken
describe('a capture dropped during the camera\'s own burst (CAPTURE_DROPPED_LINE)', () => {
  const DROPPED = "IMAGE task unhandled event 'Image Event Start Capture' in 'NN Processing'";
  const dropped = (about: string): Answer => [[20, about], [40, DROPPED], [3000, 'Sleep']];
  const ABOUT_1 = "About to capture 1 image with an interval of '500' milliseconds";
  const ABOUT_3 = "About to capture 3 images with an interval of '500' milliseconds";

  it.each([
    ['capture', () => commandRegistry.capture(1, 500), ABOUT_1, 'Captured 1 images. Last is IMAGE001.JPG', 'IMAGE001.JPG'],
    ['captureBurst', () => commandRegistry.captureBurst(3, 500), ABOUT_3, 'Captured 3 images', 3],
  ] as Array<[string, () => any, string, string, unknown]>)('`%s` is sent again after the burst\'s Sleep, and resolves', async (_name, command, about, done, result) => {
    const sentAt = answerWrites([dropped(about), [[20, about], [600, done]]]);

    expect(await run(command)).toEqual({ value: result });
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(sentAt[1] - sentAt[0]).toBe(3000 + BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS);
  });

  it('ends with words for the user when no Sleep comes to send it again', async () => {
    answerWrites([[[20, ABOUT_1], [40, DROPPED]], [[20, 'Captured 1 images. Last is IMAGE001.JPG']]]);

    const outcome = await run(() => commandRegistry.capture(1, 500), SLEEP_REFUSAL_WAIT_MS + 5_000);
    expect((outcome as { error: Error }).error.message).toBe(CAPTURE_DROPPED_MSG);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('ends `light` on nothing: its acknowledgement has already answered it', async () => {
    answerWrites([[[20, 'Checking light level...'], [40, DROPPED], [3000, 'Sleep']]]);

    expect(await run(() => commandRegistry.light())).toEqual({ value: true });
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });
});

describe('isSleepRefusal', () => {
  it('is a FILE_START refused with ftx err 6, and no other transfer error', () => {
    expect(isSleepRefusal(new FileTransferError('DEVICE_ERROR', 'refused', 6))).toBe(true);
    expect(isSleepRefusal(new FileTransferError('DEVICE_ERROR', 'write failed', 7))).toBe(false);
    expect(isSleepRefusal(new FileTransferError('DEVICE_SILENT', 'silent'))).toBe(false);
  });

  it('is not an error that only quotes the words', () => {
    expect(isSleepRefusal(new Error(`setop failed: ${GOING_TO_SLEEP}`))).toBe(false);
    expect(isSleepRefusal('Error: going to sleep, try again.')).toBe(false);
  });
});
