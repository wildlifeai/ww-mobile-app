import { rxRouter } from '../rxRouter';
import { bleTransport } from '../bleTransportController';
import { runCommandPipeline } from '../runCommandPipeline';
import { aiFirmwareRefusal, commandRegistry, isSleepRefusal } from '../commandRegistry';
import { SLEEP_REFUSAL_MAX_RESENDS } from '../deviceSleep';
import * as transport from '../../transport';

/**
 * The replies of `AI firmware <file> 0xCRC`, word for word from prvFirmwareCommand
 * in the Seeed repo's CLI-FATFS-commands.c, read by `commandRegistry.aifirmware`
 * as an AiFirmwareReply: it resolves `installed`, and ends on the other three,
 * which `aiFirmwareRefusal` reads from its error. `cannot_read` is a sleep
 * refusal, so it is reported only once the resends after each Sleep are used up.
 */

jest.mock('../../transport', () => ({
  writeToDevice: jest.fn(),
}));
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }));

const DEVICE_ID = 'firmware_reply_device';
const peripheral = { id: DEVICE_ID, name: 'Sim', rssi: -50, connected: true } as any;
const mockWrite = transport.writeToDevice as jest.Mock;

const INSTALLED = 'Firmware CRC 0xC825 matched. Firmware update OK. Executes at next reset.';
const MISMATCH = 'Error: CRC mismatch - file 0x1234, expected 0xC825. Flash NOT modified.';
const CANNOT_READ = "Error: cannot read '/MANIFEST/R6C03044.IMG' for CRC check (4)";
const FAILED = 'Firmware update FAILED (error -3). Existing firmware unchanged.';

const firmware = () => commandRegistry.aifirmware('R6C03044.IMG', '0xC825');

/** The command's verdict on one line, without the pipeline: what it resolved, or the error it ended with. */
const readLine = (line: string) => {
  const cmd = firmware();
  expect(cmd.match(line)).toBe(true);
  cmd.collect(line);
  try {
    return { value: cmd.parser() };
  } catch (error) {
    return { error: error as Error };
  }
};

/** Answer the Nth write with `answers[N]`, each line `ms` after the write. */
const answerWrites = (answers: Array<Array<[number, string]>>) => {
  let call = 0;
  mockWrite.mockImplementation(async () => {
    for (const [ms, line] of answers[call++] ?? []) {
      setTimeout(() => rxRouter.handleIncomingBytes(DEVICE_ID, Buffer.from(`${line}\n`)), ms);
    }
    return true;
  });
};

/** Run `AI firmware` to its end on the fake clock, through the real router, transport and pipeline. */
const run = async () => {
  const settled = bleTransport
    .enqueue((signal) => runCommandPipeline(peripheral, firmware, { signal }))
    .then((value) => ({ value }), (error: Error) => ({ error }));
  await jest.advanceTimersByTimeAsync(10_000);
  return settled as Promise<{ value?: unknown; error?: Error }>;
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

describe('each reply of `AI firmware`', () => {
  it.each([INSTALLED, 'Firmware update OK'])('reads "%s" as installed', (line) => {
    expect(readLine(line)).toEqual({ value: { kind: 'installed' } });
  });

  it('reads a CRC mismatch as crc_mismatch, in the words it always had', () => {
    const { error } = readLine(MISMATCH);
    expect(error?.message).toBe(`aifirmware failed: ${MISMATCH}`);
    expect(aiFirmwareRefusal(error)).toEqual({ kind: 'crc_mismatch' });
    expect(isSleepRefusal(error)).toBe(false);
  });

  it('reads a file it cannot read as cannot_read, and as a sleep refusal', () => {
    const { error } = readLine(CANNOT_READ);
    expect(error?.message).toBe(`aifirmware failed: ${CANNOT_READ}`);
    expect(aiFirmwareRefusal(error)).toEqual({ kind: 'cannot_read' });
    expect(isSleepRefusal(error)).toBe(true);
  });

  it.each([
    [FAILED, -3, 'Firmware update failed: flash write failed'],
    ['Firmware update FAILED (error -9). Existing firmware unchanged.', -9, 'Firmware update failed: unknown error (-9)'],
    ['Firmware update FAILED', null, 'Firmware update failed: unknown error (?)'],
  ])('reads "%s" as failed with code %s', (line, code, message) => {
    const { error } = readLine(line);
    expect(error?.message).toBe(message);
    expect(aiFirmwareRefusal(error)).toEqual({ kind: 'failed', code });
    expect(isSleepRefusal(error)).toBe(false);
  });

  it('reads nothing into any other error', () => {
    expect(aiFirmwareRefusal(new Error('TIMEOUT'))).toBeNull();
    expect(aiFirmwareRefusal(new Error(`aifirmware failed: ${MISMATCH}`))).toBeNull();
    expect(aiFirmwareRefusal(MISMATCH)).toBeNull();
    expect(aiFirmwareRefusal(null)).toBeNull();
  });
});

describe('`AI firmware` through the pipeline', () => {
  it('resolves installed', async () => {
    answerWrites([[[20, INSTALLED]]]);

    expect(await run()).toEqual({ value: { kind: 'installed' } });
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('installs after a file it could not read, sent again on the Sleep', async () => {
    answerWrites([[[20, CANNOT_READ], [300, 'Sleep']], [[20, INSTALLED]]]);

    expect(await run()).toEqual({ value: { kind: 'installed' } });
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('reports cannot_read only once the resends after each Sleep are used up', async () => {
    answerWrites(Array(SLEEP_REFUSAL_MAX_RESENDS + 1).fill([[20, CANNOT_READ], [300, 'Sleep']]));

    const { error } = await run();
    expect(aiFirmwareRefusal(error)).toEqual({ kind: 'cannot_read' });
    expect(mockWrite).toHaveBeenCalledTimes(SLEEP_REFUSAL_MAX_RESENDS + 1);
  });

  it.each([
    [MISMATCH, { kind: 'crc_mismatch' }],
    [FAILED, { kind: 'failed', code: -3 }],
  ])('ends at once on "%s", Sleep or not', async (line, refusal) => {
    answerWrites([[[20, line], [300, 'Sleep']], [[20, INSTALLED]]]);

    const { error } = await run();
    expect(aiFirmwareRefusal(error)).toEqual(refusal);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('reads cannot_read, then a CRC mismatch on the resend, as the mismatch', async () => {
    answerWrites([[[20, CANNOT_READ], [300, 'Sleep']], [[20, MISMATCH]]]);

    const { error } = await run();
    expect(aiFirmwareRefusal(error)).toEqual({ kind: 'crc_mismatch' });
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });
});
