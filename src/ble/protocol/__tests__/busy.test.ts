import { rxRouter } from '../rxRouter';
import { bleTransport } from '../bleTransportController';
import { runCommandPipeline } from '../runCommandPipeline';
import { CAMERA_BUSY_MSG, commandRegistry, isCameraBusy } from '../commandRegistry';
import { logWarn } from '../../../utils/logger';
import { bleEventBus } from '../eventBus';
import * as transport from '../../transport';

/**
 * `Busy`, the BLE processor's line for a write it did not take: a second
 * command while one is waiting for the AI processor, or a write that came
 * before the one ahead of it was read (ww-hardware issue 98, BLE 0.30.65).
 * Every command ends on it and is not sent again, as agreed on that issue,
 * except `ping`, whose own `Busy` means the LoRaWAN radio is in use. Through
 * the real router, transport and pipeline with only the BLE write simulated.
 */

jest.mock('../../transport', () => ({
  writeToDevice: jest.fn(),
}));
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn(), logInfo: jest.fn() }));

const DEVICE_ID = 'sim_device';
const peripheral = { id: DEVICE_ID, name: 'Sim', rssi: -50, connected: true } as any;
const mockWrite = transport.writeToDevice as jest.Mock;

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
});

afterEach(() => {
  bleTransport.clearAll();
  rxRouter.clearBuffer(DEVICE_ID);
});

describe('a command ends on `Busy` and is not sent again (ww-hardware issue 98)', () => {
  it('ends an `AI ` command at once, though it retries on other failures', async () => {
    const outcome = run(() => commandRegistry.aiver());
    await jest.advanceTimersByTimeAsync(50);
    reply('Busy');
    await jest.advanceTimersByTimeAsync(50);

    const error = await errorOf(outcome);
    expect(error?.message).toBe(CAMERA_BUSY_MSG);
    expect(isCameraBusy(error)).toBe(true);
    expect(logWarn).toHaveBeenCalledWith('[BLE] aiver: "Busy", the camera did not take it');

    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('ends a command the BLE processor answers itself', async () => {
    const outcome = run(() => commandRegistry.getutc());
    await jest.advanceTimersByTimeAsync(50);
    reply('Busy');
    await jest.advanceTimersByTimeAsync(50);

    expect(isCameraBusy(await errorOf(outcome))).toBe(true);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it('leaves `ping` its own `Busy`, the LoRaWAN radio in use', async () => {
    const outcome = run(() => commandRegistry.ping());
    await jest.advanceTimersByTimeAsync(50);
    reply('Busy');
    await jest.advanceTimersByTimeAsync(50);

    await expect(outcome).resolves.toBe('busy');
  });

  it('takes only the whole line: a reply that mentions busy is not it', async () => {
    const outcome = run(() => commandRegistry.getutc());
    await jest.advanceTimersByTimeAsync(50);
    reply('Busy wait done');
    reply('UTC is: 2026-12-05T03:30:00Z');
    await jest.advanceTimersByTimeAsync(50);

    await expect(outcome).resolves.toBe('2026-12-05T03:30:00Z');
  });
});
