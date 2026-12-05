export const DeviceSignal = {
  SLEEP: 'SLEEP',
  WAKE: 'WAKE',
  /** Non-retryable device state error (e.g. "Camera system not enabled").
   *  A configuration problem that won't resolve on its own, so retrying
   *  would just waste time and queue bandwidth. */
  CONFIG_ERROR: 'CONFIG_ERROR',
  DISCONNECT: 'DISCONNECT',
} as const;

export type DeviceSignalType = typeof DeviceSignal[keyof typeof DeviceSignal];
