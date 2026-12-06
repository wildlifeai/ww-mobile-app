import { rxRouter } from '../rxRouter';
import { bleTransport } from '../bleTransportController';
import { MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG, runCommandPipeline } from '../runCommandPipeline';
import { AI_NOT_ANSWERING_MSG, AI_REPLY_BACKSTOP_MS, commandRegistry, isAiNoAnswerTimeout, isAiNotResponding } from '../commandRegistry';
import { logWarn } from '../../../utils/logger';
import { bleEventBus } from '../eventBus';
import { DeviceSignal } from '../deviceSignals';
import { bleVersionCache } from '../bleVersionCache';
import * as transport from '../../transport';

/**
 * "AI processor not responding", the BLE processor's line when an AI command
 * it passed on had no reply in 10 s (#613), through the real router,
 * transport and pipeline with only the BLE write simulated. Every `AI `
 * command ends on it (#615). One that retries at all is sent once more first
 * on BLE firmware older than 0.30.66, or whose version this connection has not
 * read (Victor, 5 December 2026), and not on 0.30.66 or later, where
 * ww-hardware issues 98 and 99 make the line mean a hang (#644, 6 December
 * 2026). A command the BLE processor answers itself never takes it.
 */

jest.mock('../../transport', () => ({
  writeToDevice: jest.fn(),
}));
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn(), logInfo: jest.fn() }));

const DEVICE_ID = 'sim_device';
const peripheral = { id: DEVICE_ID, name: 'Sim', rssi: -50, connected: true } as any;
const mockWrite = transport.writeToDevice as jest.Mock;

const NOT_RESPONDING = 'AI processor not responding';
const VERSION = 'WW500_C02 01:36:23 Nov 28 2026';

const reply = (line: string) => rxRouter.handleIncomingBytes(DEVICE_ID, Buffer.from(`${line}\n`));

const run = <T>(command: () => any) => {
  const outcome = bleTransport.enqueue<T>((signal) => runCommandPipeline(peripheral, command, { signal }));
  outcome.catch(() => {});
  return outcome;
};

const errorOf = (outcome: Promise<unknown>) => outcome.then(() => null, (e: Error) => e);

beforeEach(() => {
  jest.clearAllMocks();
  mockWrite.mockResolvedValue(true);
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
  bleEventBus.removeAllListeners();
  bleVersionCache.clear();
});

afterEach(() => {
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
});

describe('an AI command ends on "AI processor not responding" (#613, #615)', () => {
  it('waits past its old 8 s for the line, sends `AI ver` once more on it, and ends on the second (bench, 5 December 2026)', async () => {
    const outcome = run(() => commandRegistry.aiver());

    // The app's own timer no longer races the BLE processor's 10 s
    await jest.advanceTimersByTimeAsync(8_050);
    expect(mockWrite).toHaveBeenCalledTimes(1);

    // The BLE processor gives up on `AI ver` 10.2 s after it went out
    await jest.advanceTimersByTimeAsync(2_100);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown), sending it once more');

    // and on the resend 10 s later
    await jest.advanceTimersByTimeAsync(10_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);

    const error = await errorOf(outcome);
    expect(error?.message).toBe(AI_NOT_ANSWERING_MSG);
    expect(isAiNotResponding(error)).toBe(true);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown)');

    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('takes the reply to the resend, as from an AI processor that was still booting', async () => {
    const outcome = run(() => commandRegistry.aiver());

    await jest.advanceTimersByTimeAsync(4_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);
    reply(VERSION);
    await jest.advanceTimersByTimeAsync(100);

    await expect(outcome).resolves.toBeTruthy();
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('gives up on an AI command with neither reply nor line only after the backstop, logs it and sends it once more', async () => {
    const outcome = run(() => commandRegistry.setop({ index: 18, value: 0 }));

    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS - 100);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(200);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith(expect.stringMatching(/setop: no reply and no "AI processor not responding"/));

    // setop allows 3 retries, the backstop only one
    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS);
    const error = await errorOf(outcome);
    expect(error?.message).toBe('TIMEOUT');
    expect(isAiNoAnswerTimeout(error)).toBe(true);
    expect(isAiNotResponding(error)).toBe(false);

    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS * 2);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('does not send again past the backstop a command that never retries', async () => {
    const outcome = run(() => commandRegistry.aiSetutc());

    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS + 100);
    expect(isAiNoAnswerTimeout(await errorOf(outcome))).toBe(true);
    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS * 2);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('keeps a longer timeout of its own, and BLE processor commands keep theirs', () => {
    expect(commandRegistry.aiver().timeoutMs).toBe(AI_REPLY_BACKSTOP_MS);
    expect(commandRegistry.captureBurst(10, 500).timeoutMs).toBeGreaterThanOrEqual(AI_REPLY_BACKSTOP_MS);
    expect(commandRegistry.version().timeoutMs).toBeUndefined();
  });

  it('still ends a multi-line AI command on its timeout once it has lines', async () => {
    const outcome = run(() => commandRegistry.dir());
    await jest.advanceTimersByTimeAsync(100);
    reply('CONFIG.TXT');
    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS);

    await expect(outcome).resolves.toEqual(['CONFIG.TXT']);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['AI slots', () => commandRegistry.slots()],
    ['AI setop', () => commandRegistry.setop({ index: 18, value: 0 })],
    ['AI setdid', () => commandRegistry.setdid(null)],
  ])('sends `%s` once more on the line, and ends on the second', async (_name, command) => {
    const outcome = run(command);

    await jest.advanceTimersByTimeAsync(5_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);

    expect(isAiNotResponding(await errorOf(outcome))).toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('ends a command that never retries on the first line', async () => {
    const outcome = run(() => commandRegistry.aiinfo());

    await jest.advanceTimersByTimeAsync(5_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);

    expect(isAiNotResponding(await errorOf(outcome))).toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('passes an answer through, and the command\'s own failure', async () => {
    const version = run(() => commandRegistry.aiver());
    await jest.advanceTimersByTimeAsync(100);
    reply(VERSION);
    await jest.advanceTimersByTimeAsync(100);
    await expect(version).resolves.toBe(VERSION);

    const slots = commandRegistry.slots();
    slots.collect('Slots error: cannot read slot selector');
    expect(slots.isComplete()).toBe(true);
    let error: unknown = null;
    try { slots.getResult(); } catch (e) { error = e; }
    expect((error as Error).message).toMatch(/^slots failed: Slots error/);
    expect(isAiNotResponding(error)).toBe(false);
  });

  it('keeps the verdict when a late reply follows the line', () => {
    const command = commandRegistry.aiver();

    expect(command.match(NOT_RESPONDING)).toBe(true);
    command.collect(NOT_RESPONDING);
    command.collect(VERSION);

    expect(command.isComplete()).toBe(true);
    expect(() => command.getResult()).toThrow(AI_NOT_ANSWERING_MSG);
  });

  it('is no reply to a command the BLE processor answers itself', async () => {
    const outcome = run(() => commandRegistry.ping());

    await jest.advanceTimersByTimeAsync(100);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);
    reply('Not joined yet.');
    await jest.advanceTimersByTimeAsync(100);

    await expect(outcome).resolves.toBe('not_joined');
  });
});

describe('"AI processor not responding" by the camera\'s BLE firmware (#644)', () => {
  const OTHER_ID = 'other_device';
  const other = { id: OTHER_ID, name: 'Other', rssi: -50, connected: true } as any;

  // The nRF's `ver` reply, as the golden test and bleFirmwareFloor.test.ts write it
  const verReply = (version: string) => `WW500-C02 V ${version} 08:21:46 Dec 05 2026`;

  /** The camera answers `ver` through the pipeline, as any flow that reads it does. */
  const readVersion = async (version: string, on = peripheral) => {
    const outcome = bleTransport.enqueue<string>((signal) => runCommandPipeline(on, () => commandRegistry.version(), { signal }));
    await jest.advanceTimersByTimeAsync(50);
    rxRouter.handleIncomingBytes(on.id, Buffer.from(`${verReply(version)}\n`));
    await jest.advanceTimersByTimeAsync(50);
    await expect(outcome).resolves.toBe(version);
    mockWrite.mockClear();
  };

  /** `command`, answered "AI processor not responding" each time it is sent; resolves with what ended it. */
  const hungAi = async (command: () => any) => {
    const outcome = run(command);
    for (let line = 0; line < 3; line++) {
      await jest.advanceTimersByTimeAsync(10_000);
      reply(NOT_RESPONDING);
      await jest.advanceTimersByTimeAsync(100);
    }
    return errorOf(outcome);
  };

  afterEach(() => rxRouter.clearBuffer(OTHER_ID));

  it('names the floor as 0.30.66', () => {
    expect(MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG).toBe('0.30.66');
  });

  it.each([
    ['00.30.66', '0.30.66'],
    ['00.30.67', '0.30.67'],
    ['00.31.00', '0.31.0'],
  ])('ends `AI ver` on the first line from a camera on BLE %s, sending it once', async (reading, shown) => {
    await readVersion(reading);
    const outcome = run(() => commandRegistry.aiver());

    await jest.advanceTimersByTimeAsync(10_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    // Ended at once: no timer is advanced from here on until the error is read
    const error = await errorOf(outcome);
    expect(error?.message).toBe(AI_NOT_ANSWERING_MSG);
    expect(isAiNotResponding(error)).toBe(true);
    expect(logWarn).toHaveBeenCalledWith(`[BLE] aiver: "AI processor not responding" (BLE ${shown}), not sent again`);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('ends a command with a larger retry budget on the first line too', async () => {
    await readVersion('00.30.66');

    const error = await hungAi(() => commandRegistry.setop({ index: 18, value: 0 }));

    expect(isAiNotResponding(error)).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['00.30.64', '0.30.64'],
    ['00.30.65', '0.30.65'],
  ])('sends it twice to a camera on BLE %s, and ends on the second line', async (reading, shown) => {
    await readVersion(reading);

    const error = await hungAi(() => commandRegistry.aiver());

    expect(isAiNotResponding(error)).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith(`[BLE] aiver: "AI processor not responding" (BLE ${shown}), sending it once more`);
    expect(logWarn).toHaveBeenCalledWith(`[BLE] aiver: "AI processor not responding" (BLE ${shown})`);
  });

  it('sends it twice to a camera whose `ver` this connection has not read', async () => {
    const error = await hungAi(() => commandRegistry.aiver());

    expect(isAiNotResponding(error)).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown), sending it once more');
  });

  it('forgets the version on disconnect, and sends it twice again', async () => {
    await readVersion('00.30.66');
    expect(isAiNotResponding(await hungAi(() => commandRegistry.aiver()))).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    mockWrite.mockClear();

    bleEventBus.emitEvent({ type: 'DEVICE_SIGNAL', signal: DeviceSignal.DISCONNECT, deviceId: DEVICE_ID, ts: Date.now() });

    expect(isAiNotResponding(await hungAi(() => commandRegistry.aiver()))).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown), sending it once more');
  });

  it('forgets the version on a reading it cannot parse', async () => {
    await readVersion('00.30.66');
    // Taken by the `ver` pattern, refused by parseBleFirmwareVersion
    await readVersion('0000.30.66');

    expect(isAiNotResponding(await hungAi(() => commandRegistry.aiver()))).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown), sending it once more');
  });

  it('keeps each camera\'s version to itself', async () => {
    await readVersion('00.30.66', other);

    expect(isAiNotResponding(await hungAi(() => commandRegistry.aiver()))).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "AI processor not responding" (BLE version unknown), sending it once more');
  });

  it('still sends a command once more past the backstop on BLE 0.30.66 (unchanged by #644)', async () => {
    await readVersion('00.30.66');
    const outcome = run(() => commandRegistry.setop({ index: 18, value: 0 }));

    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS + 100);
    expect(mockWrite).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(AI_REPLY_BACKSTOP_MS);

    expect(isAiNoAnswerTimeout(await errorOf(outcome))).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });
});
