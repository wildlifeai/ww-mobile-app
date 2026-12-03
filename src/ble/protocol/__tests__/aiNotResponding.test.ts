import { rxRouter } from '../rxRouter';
import { bleTransport } from '../bleTransportController';
import { runCommandPipeline } from '../runCommandPipeline';
import { commandRegistry, endOnAiNotResponding, isAiNotResponding } from '../commandRegistry';
import { bleEventBus } from '../eventBus';
import * as transport from '../../transport';

/**
 * "AI processor not responding", the BLE processor's line when an AI command
 * it passed on had no reply in 10 s (#613), through the real router,
 * transport and pipeline with only the BLE write simulated. A command a caller
 * wraps in `endOnAiNotResponding` ends on it at once and is not sent again;
 * the same command unwrapped waits out its timeout and retry as before.
 */

jest.mock('../../transport', () => ({
  writeToDevice: jest.fn(),
}));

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

beforeEach(() => {
  jest.clearAllMocks();
  mockWrite.mockResolvedValue(true);
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
  bleEventBus.removeAllListeners();
});

afterEach(() => {
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
});

describe('a command that ends on "AI processor not responding" (#613)', () => {
  it('ends `AI ver` on the line during its retry, and sends it no more (bench, 3 December 2026)', async () => {
    const outcome = run(() => endOnAiNotResponding(commandRegistry.aiver()));

    // No answer in 8 s: the app's own retry, as before
    await jest.advanceTimersByTimeAsync(8_050);
    expect(mockWrite).toHaveBeenCalledTimes(2);

    // The BLE processor gives up on the first `AI ver` 10 s after it went out
    await jest.advanceTimersByTimeAsync(2_050);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);

    const error = await outcome.then(() => null, (e: Error) => e);
    expect(error?.message).toBe('aiver failed: AI processor not responding');
    expect(isAiNotResponding(error)).toBe(true);

    await jest.advanceTimersByTimeAsync(30_000);
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });

  it('does not retry it when the line comes before the app\'s own timeout', async () => {
    const outcome = run(() => endOnAiNotResponding(commandRegistry.slots()));

    await jest.advanceTimersByTimeAsync(5_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(100);

    const error = await outcome.then(() => null, (e: Error) => e);
    expect(isAiNotResponding(error)).toBe(true);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('passes an answer through, and the command\'s own failure', async () => {
    const version = run(() => endOnAiNotResponding(commandRegistry.aiver()));
    await jest.advanceTimersByTimeAsync(100);
    reply(VERSION);
    await jest.advanceTimersByTimeAsync(100);
    await expect(version).resolves.toBe(VERSION);

    const slots = endOnAiNotResponding(commandRegistry.slots());
    slots.collect('Slots error: cannot read the selector');
    expect(slots.isComplete()).toBe(true);
    let error: unknown = null;
    try { slots.getResult(); } catch (e) { error = e; }
    expect((error as Error).message).toMatch(/^slots failed: Slots error/);
    expect(isAiNotResponding(error)).toBe(false);
  });

  it('keeps the verdict when a late reply follows the line', () => {
    const command = endOnAiNotResponding(commandRegistry.aiver());

    expect(command.match(NOT_RESPONDING)).toBe(true);
    command.collect(NOT_RESPONDING);
    command.collect(VERSION);

    expect(command.isComplete()).toBe(true);
    expect(() => command.getResult()).toThrow('aiver failed: AI processor not responding');
  });

  it('leaves `AI ver` as it was for every caller that does not ask', async () => {
    const outcome = run(() => commandRegistry.aiver());

    await jest.advanceTimersByTimeAsync(2_000);
    reply(NOT_RESPONDING);
    await jest.advanceTimersByTimeAsync(14_100);

    const error = await outcome.then(() => null, (e: Error) => e);
    expect(error?.message).toBe('TIMEOUT');
    expect(mockWrite).toHaveBeenCalledTimes(2);
  });
});
