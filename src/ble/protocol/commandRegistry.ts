import { FileTransferError, FileTxErrorCode } from './fileTransfer/fileTransferTypes';

export interface CommandContext<T = any> {
  id: string;
  name: string;
  /** Generate the UART string to send to the device */
  build: (params?: any) => string;
  
  /** Matchers for line-by-line processing */
  successMatcher: (line: string) => boolean;
  failureMatcher: (line: string) => boolean;
  
  /** Check if an incoming line is relevant to this command (matches either success or failure) */
  match: (line: string) => boolean;
  
  /** Accumulate matched lines */
  collect: (line: string) => void;
  /** Sole authority on whether collection is finished */
  isComplete: () => boolean;
  
  /** Format and return the final data */
  parser: () => T;
  getResult: () => T; // Alias to parser for backwards compatibility during migration
  
  /** Optional handler for logging unmatched lines during active state (MUST NOT mutate completion) */
  onUnexpected?: (line: string) => void;
  /** Optional handler for translating a timeout into a specific failure state (e.g., assigning a default) */
  onTimeout?: () => void;
  
  /** Timeout in milliseconds before the command is considered dead */
  timeoutMs?: number;
  
  /** Retry boundaries (violent retry of raw submission if timeout or failure occurs) */
  retryPolicy?: {
      maxRetries: number;
      delayMs?: number;
  };
  
  /** Defines if this command expects a response, is fire-and-forget, or is a continuous stream */
  responseMode?: 'single_line' | 'multi_line' | 'fire_and_forget' | 'stream';
  
  /** Whether the command is safe to execute multiple times (helps queue decide if it can be violently retried safely) */
  idempotent?: boolean;
  
  /** Whether the command can be safely sent while a binary stream is active without corrupting it */
  safeDuringStreaming?: boolean;

  /** If true, runCommandPipeline will automatically pause heartbeats for the
   *  duration of this command and resume them on completion/failure. */
  isLongRunning?: boolean;

  /** If true, the command acquires an exclusive transport lock.
   *  While held, the transport controller rejects all other enqueue attempts. */
  requiresExclusiveLock?: boolean;
}

export interface CommandDefinitionOptions {
   timeoutMs?: number;
   retryPolicy?: {
       maxRetries: number;
       delayMs?: number;
   };
   failureRegex?: RegExp;
   /** The error message for a line `failureRegex` matched; `<name> failed: <line>` by default */
   failureMessage?: (line: string) => string;
   /**
    * The error for a line `failureRegex` matched, given its message, when a
    * caller acts on which failure it was: `aifirmware` marks its refusals for
    * `aiFirmwareRefusal`, so no caller reads the error's text.
    */
   failureError?: (line: string, message: string) => Error;
   /**
    * A failure line of this command's own, besides SLEEP_REFUSAL, that asks for
    * the command again after the AI processor's next Sleep (`isSleepRefusal`).
    * `failureRegex` must match it too.
    */
   sleepRefusalRegex?: RegExp;
   /**
    * A command for which `Busy` is a reply of its own, not BUSY_LINE: only
    * `ping`, whose `Busy` means the LoRaWAN radio is already in use.
    */
   busyIsReply?: boolean;
   responseMode?: 'single_line' | 'multi_line' | 'fire_and_forget' | 'stream';
   idempotent?: boolean;
   safeDuringStreaming?: boolean;
   isLongRunning?: boolean;
   requiresExclusiveLock?: boolean;
}

/**
 * A capture the AI processor abandoned, from the firmware of Seeed PR #275:
 * `Capture failed after N of M images: <reason>`, about 5 s after the photo
 * was due, and no `Captured`. N photos were saved, and the reason is a
 * datapath event such as `EDM WDT2 timeout` or `No frame`. That firmware no
 * longer retries by itself. Older firmware never sends it (#476).
 */
export const CAPTURE_FAILED_LINE = /^Capture failed after \d+ of \d+ images/i;

/**
 * The replies that ask for the command again after the AI processor's next
 * Sleep:
 * - `Error: no captures until after the first sleep.`, to `AI capture` and
 *   `AI light` between a cold boot and the first sleep. A cold boot follows
 *   power-on, RESET, `AI reset`, `AI switchslot`, a firmware update, and the
 *   AI processor resetting itself after a fault (#476).
 * - `Error: going to sleep, try again.`, while the processor is already on
 *   its way to sleep: `capture` and `light` (Seeed #296; #535), and since
 *   Seeed #207 `setop`, `setdid`, `setgps` and `md`, whose `^Error:` patterns
 *   catch it.
 * Any command whose `failureRegex` matches one of these ends on it as a sleep
 * refusal (`isSleepRefusal`), and runCommandPipeline sends it again after the
 * next Sleep, up to SLEEP_REFUSAL_MAX_RESENDS times (deviceSleep.ts), so no
 * screen has to.
 */
const SLEEP_REFUSAL = /^Error: (?:no captures until after the first sleep|going to sleep, try again)/i;

/**
 * A capture dropped during the camera's own burst (Seeed issue 321, closed as
 * not planned; bench, WILD-DKOB, 6 December 2026): an `AI capture` that
 * reaches the AI processor while it is taking its own photos, the burst of a
 * motion or timelapse wake, is answered `About to capture ...` and then
 * dropped. The image task cannot start a capture in `NN Processing` or
 * `Wait For Timer`, and its only word is this unprompted line, 30 to 380 ms later
 * (flagUnexpectedEvent in the Seeed repo's image_task.c), seen 6 times in 6.
 * Only a command from the CLI starts a capture while the processor is awake,
 * and the app sends one command at a time, so the line means the capture the
 * app is waiting for was dropped. `capture` and `captureBurst` end on it as a
 * sleep refusal, so runCommandPipeline sends them again after the burst's
 * Sleep (`isSleepRefusal`), and no screen waits out its timeout. The firmware
 * keeps this behaviour, so the app's photos also run with motion detection and
 * time-lapse off (`withCapturePause`, #684): the burst's Sleep then arms
 * neither, and the resend is taken. The resend stays for a burst already
 * running when the pause lands.
 */
export const CAPTURE_DROPPED_LINE = /^IMAGE task unhandled event 'Image Event Start Capture'/i;

/** A capture dropped during the camera's own bursts every time, three resends included, or with no Sleep to send it again after. */
export const CAPTURE_DROPPED_MSG = 'The camera was busy taking its own photos and did not take this one. Try again.';

/** Every line that ends a capture without its photos: CAPTURE_FAILED_LINE, SLEEP_REFUSAL, CAPTURE_DROPPED_LINE. */
const CAPTURE_REFUSED = new RegExp(`${CAPTURE_FAILED_LINE.source}|${SLEEP_REFUSAL.source}|${CAPTURE_DROPPED_LINE.source}`, 'i');

/** The camera's own words for a failed capture, or CAPTURE_DROPPED_MSG for a dropped one. */
const captureFailureMessage = (line: string): string =>
  CAPTURE_DROPPED_LINE.test(line) ? CAPTURE_DROPPED_MSG : line.trim();

/**
 * `AI firmware <file> 0xCRC`'s refusal when it cannot read the file for its
 * CRC check, `Error: cannot read '<path>' for CRC check (<n>)`, from
 * prvFirmwareCommand in the Seeed repo's CLI-FATFS-commands.c. It comes before
 * flash is touched, so nothing was written. Its usual cause is the card
 * unmounted for the sleep, so it is a sleep refusal for `aifirmware` (Charles
 * Palmer's update advice, Seeed `dev` 9a217a24). A file that is not on the
 * card gets the same line, after every Sleep.
 */
const FIRMWARE_CRC_READ_REFUSAL = /^Error: cannot read '[^']*' for CRC check/i;

/** The mark a command's error carries when it ended on a sleep refusal. */
interface SleepRefusalMark {
  sleepRefusal?: true;
}

/**
 * Whether `error` refused a request only because the AI processor was on its
 * way to sleep, or had not slept since a cold boot, so the same request works
 * once the processor has said Sleep. The processor does not queue a refused
 * request, and the message after its Sleep wakes it and is handled normally
 * (Charles Palmer's update advice, Seeed `dev` 9a217a24). Three kinds:
 * - a command that ended on SLEEP_REFUSAL, or on its own `sleepRefusalRegex`
 *   (`aifirmware`'s FIRMWARE_CRC_READ_REFUSAL; `capture`'s and
 *   `captureBurst`'s CAPTURE_DROPPED_LINE, a capture dropped during the
 *   camera's own burst, which works once that burst has ended in Sleep);
 * - a FILE_START refused with `ftx err 6` (FILE_OPEN_FAIL): the card is
 *   unmounted for the sleep. Since Seeed PR #312 it comes at once, before that
 *   about 4 s after the FILE_START (Seeed #305). A missing card gives the same
 *   code, so an `ftx err 6` from a camera whose last final self-test reported
 *   no card (`noSdCard`, set by the file transfer) is not one (#602).
 * runCommandPipeline and runFileTransferPipeline send the request again after
 * each Sleep (`sleepRefusalResends`, deviceSleep.ts).
 */
export function isSleepRefusal(error: unknown): boolean {
  if (error instanceof FileTransferError) {
    return error.reason === 'DEVICE_ERROR' && error.errorCode === FileTxErrorCode.FILE_OPEN_FAIL && !error.noSdCard;
  }
  return error instanceof Error && (error as Error & SleepRefusalMark).sleepRefusal === true;
}

/** The error a command ends with on `line`, its failure line, marked when it is a sleep refusal. */
function commandFailure(name: string, line: string, options?: CommandDefinitionOptions): Error {
  const message = options?.failureMessage?.(line) ?? `${name} failed: ${line}`;
  const error: Error & SleepRefusalMark = options?.failureError?.(line, message) ?? new Error(message);
  if (SLEEP_REFUSAL.test(line) || options?.sleepRefusalRegex?.test(line)) error.sleepRefusal = true;
  return error;
}

/**
 * What `AI firmware <file> 0xCRC` answered, from prvFirmwareCommand in the
 * Seeed repo's CLI-FATFS-commands.c. It checks the file's CRC before it
 * touches flash, so only `installed` changed anything:
 * - `installed`: `Firmware CRC 0xNNNN matched. Firmware update OK. Executes at
 *   next reset.` (or `Firmware update OK` without a CRC). The image is in the
 *   inactive slot and runs from the next boot of any kind. `aifirmware`
 *   resolves with it.
 * - `crc_mismatch`: `Error: CRC mismatch - file 0x..., expected 0x.... Flash
 *   NOT modified.` The card holds an old or partial file of that name.
 * - `cannot_read`: `Error: cannot read '<path>' for CRC check (<n>)`, still
 *   after the SLEEP_REFUSAL_MAX_RESENDS resends that follow each Sleep: the
 *   file is not on the card, or the card keeps being unmounted. Nothing was
 *   written.
 * - `failed`: `Firmware update FAILED (error n). Existing firmware unchanged.`,
 *   `code` being n (FIRMWARE_ERROR_CODES), null when the line has none.
 * `aifirmware` ends on the last three, and `aiFirmwareRefusal` reads which.
 */
export type AiFirmwareReply =
  | { kind: 'installed' }
  | { kind: 'crc_mismatch' }
  | { kind: 'cannot_read' }
  | { kind: 'failed'; code: number | null };

/** The replies `aifirmware` ends on instead of resolving. */
export type AiFirmwareRefusal = Exclude<AiFirmwareReply, { kind: 'installed' }>;

/** `AI firmware`'s CRC check: the file on the card does not have the CRC it was sent with. */
const FIRMWARE_CRC_MISMATCH = /^Error: CRC mismatch .*Flash NOT modified/i;

/** The mark the error of an `aifirmware` refusal carries. */
interface FirmwareRefusalMark {
  aiFirmwareRefusal?: AiFirmwareRefusal;
}

/** An `aifirmware` error with `message`, marked as `refusal`. */
const firmwareRefused = (message: string, refusal: AiFirmwareRefusal): Error => {
  const error: Error & FirmwareRefusalMark = new Error(message);
  error.aiFirmwareRefusal = refusal;
  return error;
};

/**
 * Which refusal an `aifirmware` ended on (`AiFirmwareReply`), or null for
 * anything else: a timeout, a dropped link, a cancel, which the caller's own
 * retry decides about. Read from the mark the command put on its error, never
 * from the error's text. `cannot_read` comes only once the resends after
 * Sleep are used up.
 */
export function aiFirmwareRefusal(error: unknown): AiFirmwareRefusal | null {
  return error instanceof Error ? (error as Error & FirmwareRefusalMark).aiFirmwareRefusal ?? null : null;
}

/**
 * The BLE processor's word that the AI processor did not answer: an AI command
 * it sent had no reply within 10 s, or it could not deliver one (no Wake after
 * two pulses, no IDLE within 3 s of the Wake, the command crossed Sleep twice).
 * Exactly this text, with no count and no reason (ww-hardware aiStateMachine.c,
 * BLE 0.30.64). It can arrive with no app command outstanding, since the BLE
 * processor sends `AI sdused` of its own, and a late reply can still follow it.
 * The BLE processor sets self-test bit 1 with it (aiMonitor.c), so the next
 * self-test reading puts it on the health banner. Every `AI ` command ends on
 * it (`endOnBleEndings`).
 */
const AI_NOT_RESPONDING_LINE = /^AI processor not responding$/;

/**
 * What a command that ended on AI_NOT_RESPONDING_LINE says, as its error's
 * message (#613, #615). A hung AI processor is awake, so waking it does
 * nothing: the BLE processor's `reset` restarts the camera once the link
 * drops, and the camera then advertises again only after its middle button.
 */
export const AI_NOT_ANSWERING_MSG =
  'The AI processor is not answering. Restart the camera: send reset in the Engineer Console and disconnect, or power cycle it. Then press its middle button to reconnect.';

/**
 * The BLE processor's word that it did not take a write: a second command
 * while one is still waiting for the AI processor, or a write that came
 * before the one ahead of it was read. The whole line, and nothing was sent
 * on or changed (ww-hardware issue 98, BLE 0.30.65). The app sends one
 * command at a time, so it should not come; a server op request held by the
 * BLE processor is the likely cause. The command ends on it and is not sent
 * again: "no timed resend", agreed on ww-hardware issue 98 (5 December 2026).
 * `ping` keeps its own `Busy`, the LoRaWAN radio's (`busyIsReply`).
 */
const BUSY_LINE = /^Busy$/;

/** What a command that ended on BUSY_LINE says, as its error's message. */
export const CAMERA_BUSY_MSG = 'The camera is busy with another request. Try again.';

/** The mark the error of a command that ended on BUSY_LINE carries. */
interface CameraBusyMark {
  cameraBusy?: true;
}

/** Whether `error` is a command that BUSY_LINE ended. runCommandPipeline never sends one again. */
export const isCameraBusy = (error: unknown): boolean =>
  error instanceof Error && (error as Error & CameraBusyMark).cameraBusy === true;

/** The mark the error of a command that ended on AI_NOT_RESPONDING_LINE carries. */
interface AiNotRespondingMark {
  aiNotResponding?: true;
}

/** Whether `error` is a command that AI_NOT_RESPONDING_LINE ended. runCommandPipeline sends one once more at most, and never on BLE 0.30.66 or later. */
export const isAiNotResponding = (error: unknown): boolean =>
  error instanceof Error && (error as Error & AiNotRespondingMark).aiNotResponding === true;

/**
 * How long an `AI ` command waits before the app gives up on it (#615). The
 * BLE processor ends every one it takes with its reply or
 * AI_NOT_RESPONDING_LINE, about 30 s at worst (ww-hardware Fault_Handling.md,
 * "What the app sees"), and its own `sdused` can hold ours back by up to 10 s
 * more. So the app's timer never races that message. It fires only when the
 * camera dropped the write without a word, or the app did not recognise the
 * reply, and runCommandPipeline sends the command again once at most.
 */
export const AI_REPLY_BACKSTOP_MS = 40000;

/** The mark an `AI ` command's TIMEOUT carries: nothing ended it within AI_REPLY_BACKSTOP_MS. */
interface AiNoAnswerMark {
  aiNoAnswer?: true;
}

/** Whether `error` is an `AI ` command's TIMEOUT, past AI_REPLY_BACKSTOP_MS. runCommandPipeline retries one once at most. */
export const isAiNoAnswerTimeout = (error: unknown): boolean =>
  error instanceof Error && (error as Error & AiNoAnswerMark).aiNoAnswer === true;

/**
 * Helper to create a simple single-line matching command.
 */
export function createSingleLineCommand<T>(
  name: string,
  buildCommand: (...args: any[]) => string,
  // A pattern, or one built from the command's arguments when the reply
  // names them, as `getop` and `setop` name their op (#535)
  pattern: RegExp | ((...args: any[]) => RegExp),
  _parseResult: (match: RegExpMatchArray, line?: string) => T,
  options?: CommandDefinitionOptions
): (...args: any[]) => CommandContext<T> {
  return (...args: any[]) => {
    const regex = typeof pattern === 'function' ? pattern(...args) : pattern;
    let matchedString: string | null = null;
    let failedString: string | null = null;

    return endOnBleEndings<T>({
      id: `${name}_${Date.now()}`,
      name,
      timeoutMs: options?.timeoutMs,
      retryPolicy: options?.retryPolicy,
      responseMode: options?.responseMode || 'single_line',
      idempotent: options?.idempotent,
      safeDuringStreaming: options?.safeDuringStreaming,
      isLongRunning: options?.isLongRunning,
      requiresExclusiveLock: options?.requiresExclusiveLock,
      build: () => buildCommand(...args),
      successMatcher: (line: string) => regex.test(line),
      failureMatcher: (line: string) => options?.failureRegex?.test(line) ?? false,
      match: (line: string) => regex.test(line) || (options?.failureRegex?.test(line) ?? false),
      collect: (line: string) => {
        if (options?.failureRegex?.test(line)) {
            failedString = line;
        } else if (regex.test(line)) {
            matchedString = line;
        }
      },
      isComplete: () => matchedString !== null || failedString !== null,
      parser: () => {
        if (failedString) throw commandFailure(name, failedString, options);
        if (!matchedString) throw new Error(`${name}: Result accessed before complete`);
        const match = matchedString.match(regex);
        if (!match) throw new Error(`${name}: Parse failure on getResult`);
        return _parseResult(match, matchedString);
      },
      getResult: function() { return this.parser(); }
    }, options);
  };
}

/**
 * Helper to create a multi-line matching command.
 */
export function createMultiLineCommand<T>(
  name: string,
  buildCommand: (...args: any[]) => string,
  lineMatcher: RegExp,
  endMatcher: RegExp,
  parseResult: (lines: string[]) => T,
  options?: CommandDefinitionOptions
): (...args: any[]) => CommandContext<T> {
  return (...args: any[]) => {
    const lines: string[] = [];
    let isDone = false;
    let failedString: string | null = null;

    return endOnBleEndings<T>({
      id: `${name}_${Date.now()}`,
      name,
      timeoutMs: options?.timeoutMs,
      retryPolicy: options?.retryPolicy,
      responseMode: options?.responseMode || 'multi_line',
      idempotent: options?.idempotent,
      safeDuringStreaming: options?.safeDuringStreaming,
      isLongRunning: options?.isLongRunning,
      requiresExclusiveLock: options?.requiresExclusiveLock,
      build: () => buildCommand(...args),
      successMatcher: (line: string) => lineMatcher.test(line) || endMatcher.test(line),
      failureMatcher: (line: string) => options?.failureRegex?.test(line) ?? false,
      match: (line: string) => lineMatcher.test(line) || endMatcher.test(line) || (options?.failureRegex?.test(line) ?? false),
      collect: (line: string) => {
        if (options?.failureRegex?.test(line)) {
            failedString = line;
            isDone = true;
        } else if (endMatcher.test(line)) {
          lines.push(line);
          isDone = true;
        } else if (lineMatcher.test(line)) {
          lines.push(line);
        }
      },
      isComplete: () => isDone,
      parser: () => {
        if (failedString) throw commandFailure(name, failedString, options);
        if (!isDone) throw new Error(`${name}: Result accessed before complete`);
        return parseResult(lines);
      },
      getResult: function() { return this.parser(); },
      onTimeout: () => {
        if (lines.length > 0) {
          isDone = true;
        }
      }
    }, options);
  };
}

/**
 * `command`, ended at once by the BLE processor's two lines that are not its
 * reply. BUSY_LINE ends any command but `ping`, with an error that says
 * CAMERA_BUSY_MSG (`isCameraBusy`). AI_NOT_RESPONDING_LINE ends an `AI `
 * command, with an error that says AI_NOT_ANSWERING_MSG (`isAiNotResponding`).
 * No normal reply takes the BLE processor's 10 s, so the line means the AI
 * processor is hung, or the command was dropped (#615). On BLE firmware older
 * than 0.30.66 (ww-hardware issues 98 and 99) it can also be the end of the
 * BLE processor's own `sdused`, so runCommandPipeline sends a command that
 * retries at all once more on it there, and on a camera whose version it has
 * not read (MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG, #644). A late reply
 * changes nothing once the line has ended the command. A command the BLE
 * processor answers itself never takes the line.
 *
 * The app's own timer for an `AI ` command is AI_REPLY_BACKSTOP_MS at least,
 * so the line always comes first; on a hung AI processor the bench saw the
 * old 8 s timer resend `AI ver` 2 s before the line (5 Dec 2026).
 */
function endOnBleEndings<T>(command: CommandContext<T>, options?: CommandDefinitionOptions): CommandContext<T> {
  const isBusy = (line: string): boolean => !options?.busyIsReply && BUSY_LINE.test(line);
  let busy = false;
  // Read from the bytes the command sends, once they are known
  let forAi: boolean | undefined;
  const isAi = (): boolean => {
    if (forAi === undefined) forAi = command.build().startsWith('AI ');
    return forAi;
  };
  const isNotResponding = (line: string): boolean => AI_NOT_RESPONDING_LINE.test(line) && isAi();
  let notResponding = false;
  const parser = (): T => {
    if (busy) throw cameraBusyError();
    if (notResponding) {
      const error: Error & AiNotRespondingMark = new Error(AI_NOT_ANSWERING_MSG);
      error.aiNotResponding = true;
      throw error;
    }
    return command.parser();
  };
  return {
    ...command,
    get timeoutMs() {
      return isAi() ? Math.max(command.timeoutMs ?? 0, AI_REPLY_BACKSTOP_MS) : command.timeoutMs;
    },
    onTimeout: () => {
      command.onTimeout?.();
      if (!isAi() || command.isComplete()) return;
      const error: Error & AiNoAnswerMark = new Error('TIMEOUT');
      error.aiNoAnswer = true;
      throw error;
    },
    failureMatcher: (line: string) => isBusy(line) || isNotResponding(line) || command.failureMatcher(line),
    match: (line: string) => isBusy(line) || isNotResponding(line) || command.match(line),
    collect: (line: string) => {
      if (busy || notResponding) return;
      if (isBusy(line)) {
        busy = true;
      } else if (isNotResponding(line)) {
        notResponding = true;
      } else {
        command.collect(line);
      }
    },
    isComplete: () => busy || notResponding || command.isComplete(),
    parser,
    getResult: parser,
  };
}

/** The error a command that ended on BUSY_LINE throws. */
function cameraBusyError(): Error {
  const error: Error & CameraBusyMark = new Error(CAMERA_BUSY_MSG);
  error.cameraBusy = true;
  return error;
}

/** A BLE (nRF) firmware version as numbers, from `parseBleFirmwareVersion`. */
export interface BleFirmwareVersion {
  major: number;
  minor: number;
  patch: number;
}

const BLE_FIRMWARE_VERSION_PATTERN = /(?:^|\bV\s*)(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?=$|[\s-])/i;

/**
 * Read the BLE (nRF) firmware version out of a `ver` reply.
 *
 * Takes the whole reply, `WW500-C02 V 00.30.51 08:16:11 Sep 18 2026`, or the
 * token the `version` command returns from it, `00.30.51`. The nRF pads each
 * part to two digits and the cloud's `ble` rows do not (`0.30.48`), so both
 * forms read the same. Anything else is null, never a guess.
 *
 * `AI ver` answers for the Himax, a different processor with its own version
 * scheme: never pass its reply here.
 */
export function parseBleFirmwareVersion(reply: string | null | undefined): BleFirmwareVersion | null {
  if (typeof reply !== 'string') return null;
  const match = reply.trim().match(BLE_FIRMWARE_VERSION_PATTERN);
  if (!match) return null;
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
  };
}

/**
 * Below zero when `a` is older than `b`, zero when they are the same build
 * number, above zero when `a` is newer. Every BLE firmware gate compares with
 * this: the transfer floor (bleFirmwareFloor.ts) and `selftest ack` (#589).
 */
export function compareBleFirmwareVersions(a: BleFirmwareVersion, b: BleFirmwareVersion): number {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

/**
 * HX6538 firmware update error codes returned by xip_update_firmware_from_sd()
 * in the Seeed repo's ww500_md/xip_manager.c, one per step: -1 before flash is
 * touched, then erase, write, verify and the slot selector. A failed SD read
 * while writing is a write failure. Every one leaves the running image alone.
 */
const FIRMWARE_ERROR_CODES: Record<number, string> = {
  [-1]: 'firmware file not found on SD card, or the slot selector could not be read',
  [-2]: 'flash erase failed',
  [-3]: 'flash write failed',
  [-4]: 'flash verify mismatch, the data written does not match the file',
  [-5]: 'slot selector write failed',
};

/**
 * True when `md` failed because the camera refused it, `Unrecognised` from a
 * build without the command or the firmware's own `Error:`, as opposed to a
 * reply that never came. Kept here so no caller matches device text itself.
 */
export function isMdRefusal(error: unknown): boolean {
  return error instanceof Error && /^md failed: (?:Unrecogni[sz]ed|Error:)/i.test(error.message);
}

/**
 * A time as both processors' `setutc` takes it, whole seconds and `Z`:
 * `2026-10-06T04:12:33Z`, now when none is given. Formatted from a Date, so a
 * time with or without milliseconds comes out the same; cutting the string at
 * the `.` turned one without into `...33ZZ`.
 */
const utcSeconds = (isoDateStr?: string): string =>
  new Date(isoDateStr || Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** What the nRF did with a `ping`, the LoRaWAN uplink it sends on request. */
export type LorawanPingReply = 'sent' | 'not_joined' | 'busy' | 'off';

/**
 * The nRF's answers to `ping`, word for word: processPing() in ww-hardware
 * MokoTech/Workspace/WildlifeWatcher_1/ble_commands.c. `OK` means joined and
 * the uplink is scheduled, `Busy` means joined but the radio is already in
 * use, and nothing is sent for the other two. `LoRaWAN is off. Use 'AI setop
 * 32 <minutes>' or 'join'` comes from BLE 0.30.56 on, the firmware that made
 * op32 decide the join, when op32 is 0 or not reported yet (#535).
 */
const LORAWAN_PING_REPLIES: Record<string, LorawanPingReply> = {
  'OK': 'sent',
  'Not joined yet.': 'not_joined',
  'Busy': 'busy',
  'LoRaWAN is off.': 'off',
};

/**
 * What the nRF did with a `join`: processJoin() in ww-hardware ble_commands.c.
 * `joining` is `OK`, or `OK (one-off join, LoRaWAN is off)`, the one-off join
 * for field testing that BLE 0.30.56 and later make while op32 is 0, leaving
 * op32 as it is. `wrong_state` is `Wrong state: <state>`, for instance a join
 * already under way. A join ends in `Joined.` or `Failed to join.` (#552).
 */
export type LorawanJoinReply = 'joining' | 'already_joined' | 'wrong_state';

/**
 * What the nRF tells a connected phone about its radio unasked (#552), word for
 * word from ww-hardware lorawan_actions.c:
 * - `Joined.` and `Failed to join.`, OnJoinRequest(). A join accept comes from
 *   the network server itself, so `Joined.` means a gateway heard the camera
 *   and the network knows it.
 * - `Uplink message acknowledged.` and `Uplink message NOT acknowledged.`,
 *   OnTxData(), after each confirmed uplink: a `ping`, a check-in, and the
 *   empty packets the camera sends right after it joins.
 * - `Downlink message. RSSI=-19dBm SNR=15dB. Rx 0 bytes.`, OnRxData(), for
 *   every downlink the camera receives, an acknowledgement included: the
 *   strength of the gateway's signal at the camera. On Charles's bench (Nov
 *   2026) it followed each `acknowledged` line by about 12 ms.
 * - `Retrying transmission now.`, stateMachine.c onRetryTimerEvent(): the camera
 *   tries a failed join or uplink again by itself, up to six times, the wait
 *   doubling from 5 s. `Failed to join.` and `Uplink message NOT acknowledged.`
 *   are each one attempt, not the result (#560).
 * - `Join failed after N retries. ...`, `Uplink failed after N retries. ...`
 *   (stateMachine.c reportRetriesFinished()) and `Empty packet failed after N
 *   retries. ...`: the camera has stopped trying.
 */
export type LorawanRadioEvent =
  | { kind: 'joined' }
  | { kind: 'join_failed' }
  | { kind: 'acknowledged' }
  | { kind: 'not_acknowledged' }
  | { kind: 'downlink'; rssi: number; snr: number }
  | { kind: 'retrying' }
  | { kind: 'gave_up'; retries: number };

const LORAWAN_RADIO_LINES: [RegExp, (match: RegExpMatchArray) => LorawanRadioEvent][] = [
  [/^Joined\.\s*$/, () => ({ kind: 'joined' })],
  [/^Failed to join\.\s*$/, () => ({ kind: 'join_failed' })],
  [/^Uplink message acknowledged\.\s*$/, () => ({ kind: 'acknowledged' })],
  [/^Uplink message NOT acknowledged\.\s*$/, () => ({ kind: 'not_acknowledged' })],
  [/^Downlink message\. RSSI=(-?\d+)dBm SNR=(-?\d+)dB\./, (m) => ({ kind: 'downlink', rssi: parseInt(m[1], 10), snr: parseInt(m[2], 10) })],
  [/^Retrying transmission now\.\s*$/, () => ({ kind: 'retrying' })],
  [/^(?:Join|Uplink|Empty packet) failed after (\d+) retries\./, (m) => ({ kind: 'gave_up', retries: parseInt(m[1], 10) })],
];

/** One of the nRF's unasked LoRaWAN lines (`LorawanRadioEvent`), or null for any other line. */
export function parseLorawanRadioLine(line: string): LorawanRadioEvent | null {
  for (const [pattern, read] of LORAWAN_RADIO_LINES) {
    const match = line.match(pattern);
    if (match) return read(match);
  }
  return null;
}

/**
 * The BLE processor's record of the fault it last reset itself after, the reply
 * to `fault` (ww-hardware PR #73, MokoTech/Workspace/_Documentation/Fault_Handling.md,
 * "Telling the app"). One line, at most 100 characters:
 * `fault <reason> <code> <file>:<line> <pc> <lr> <count>`, or `fault none`.
 */
export interface FaultRecord {
  /** `error`, `sdk_assert`, `sd_fault`, `hardfault`, `watchdog` or `test`; any other word is an unknown fault. */
  reason: string;
  /** The NRF_ERROR code for `error`, the CFSR for `hardfault`, otherwise 0x00000000. */
  code: string;
  /** `file:line` where the error was raised, `-:0` when there is none. */
  location: string;
  pc: string;
  lr: string;
  /** Fault resets in a row. */
  count: number;
  /** The line as the device sent it, for the log. */
  line: string;
}

const FAULT_LINE = /^fault\s+(?:none\s*$|(\S+)\s+(0x[0-9a-fA-F]+)\s+(\S+:\d+)\s+(0x[0-9a-fA-F]+)\s+(0x[0-9a-fA-F]+)\s+(\d+)\s*$)/i;

/**
 * Where `AI getgps` says the camera is: the location it writes into each
 * photo's EXIF (#601). prvGetgps() in the Seeed repo's CLI-commands.c answers
 * `Device Location: <lat> <lon> <alt>`, each part from exif_gps.c:
 * `45°30'6.5" S 167°45'0.12" E 320.50m above sea level`. A value set with no
 * fraction comes back without one: `0°0'0" N` and `0m` are the firmware's own
 * defaults.
 *
 * The fraction is printed with `%d`, so its leading zeros are lost: seconds set
 * as `6.05` come back as `6.5` (exif_gps_get_coordinate_as_string and
 * exif_gps_get_altitude_as_string, Seeed `dev` 72c2c7e2). `setgps` from the app
 * always carries two decimals (`formatGPSString`), so a one-digit fraction can
 * be either, and each field lists every value the reply can stand for.
 */
export interface DeviceLocation {
  /** The reply after `Device Location: `, written as `deviceLocationText` writes it */
  text: string;
  /** Decimal degrees, south negative */
  latitude: number[];
  /** Decimal degrees, west negative */
  longitude: number[];
  /** Metres, below sea level negative */
  altitude: number[];
}

/** Anything between the degrees and the minutes is the degree sign, however it decoded */
const DEVICE_LOCATION =
  /^(\d+)\D+?(\d+)'(\d+)(?:\.(\d+))?" ([NS]) (\d+)\D+?(\d+)'(\d+)(?:\.(\d+))?" ([EW]) (\d+)(?:\.(\d+))?m (above|below) sea level\s*$/;

/** A whole and a fraction as exif_gps.c prints them: the fraction's numerator with `%d` */
const printedNumber = (whole: string, fraction: string | undefined): string =>
  fraction === undefined ? `${parseInt(whole, 10)}` : `${parseInt(whole, 10)}.${parseInt(fraction, 10)}`;

/** Every value a printed whole and fraction can stand for: as read, and with the dropped zero of a two-decimal value */
const printedValues = (whole: string, fraction: string | undefined): number[] => {
  const asRead = parseFloat(printedNumber(whole, fraction));
  if (fraction === undefined || fraction.length > 1) return [asRead];
  return Array.from(new Set([asRead, parseInt(whole, 10) + parseInt(fraction, 10) / 100]));
};

const degreesValues = (deg: string, min: string, sec: string, fraction: string | undefined, ref: string): number[] =>
  printedValues(sec, fraction).map((seconds) => {
    const value = parseInt(deg, 10) + parseInt(min, 10) / 60 + seconds / 3600;
    return ref === 'S' || ref === 'W' ? -value : value;
  });

const coordinateText = (deg: string, min: string, sec: string, fraction: string | undefined, ref: string): string =>
  `${parseInt(deg, 10)}°${parseInt(min, 10)}'${printedNumber(sec, fraction)}" ${ref}`;

/** `AI getgps`'s reply after `Device Location: `, or null when it is not the shape exif_gps.c prints */
export function parseDeviceLocation(text: string): DeviceLocation | null {
  const m = text.trim().match(DEVICE_LOCATION);
  if (!m) return null;
  const altitudes = printedValues(m[11], m[12]);
  return {
    text: `${coordinateText(m[1], m[2], m[3], m[4], m[5])} ${coordinateText(m[6], m[7], m[8], m[9], m[10])} ${printedNumber(m[11], m[12])}m ${m[13]} sea level`,
    latitude: degreesValues(m[1], m[2], m[3], m[4], m[5]),
    longitude: degreesValues(m[6], m[7], m[8], m[9], m[10]),
    altitude: m[13] === 'below' ? altitudes.map((a) => -a) : altitudes,
  };
}

/**
 * What `AI getgps` answers once `AI setgps <gpsString>` is set, as
 * `DeviceLocation.text`: exif_gps.c keeps each value as a fraction whose
 * denominator is ten to the number of decimals sent, and prints it back with
 * the zeros dropped. Null for a string that is not `formatGPSString`'s shape.
 */
export function deviceLocationText(gpsString: string): string | null {
  const parts = gpsString.split('_');
  if (parts.length !== 6) return null;
  const [lat, latRef, lon, lonRef, alt, altRef] = parts;
  const dms = /^(\d+)°(\d+)'(\d+)(?:\.(\d*))?"$/;
  const latMatch = lat.match(dms);
  const lonMatch = lon.match(dms);
  const altMatch = alt.match(/^(\d+)(?:\.(\d*))?$/);
  if (!latMatch || !lonMatch || !altMatch) return null;
  // No digits after the dot is a denominator of 1, as setNumDenFromString reads it
  const fraction = (digits: string | undefined) => (digits ? digits : undefined);
  return `${coordinateText(latMatch[1], latMatch[2], latMatch[3], fraction(latMatch[4]), latRef)} `
    + `${coordinateText(lonMatch[1], lonMatch[2], lonMatch[3], fraction(lonMatch[4]), lonRef)} `
    + `${printedNumber(altMatch[1], fraction(altMatch[2]))}m ${altRef === 'Above' ? 'above' : 'below'} sea level`;
}

/**
 * Exported registry of constructed commands.
 *
 * Every reply and failure pattern starts at the start of the line, `^`, and
 * names the line the firmware sends for that command (#615): processX() in
 * ww-hardware ble_commands.c for a command the BLE processor answers, prvX()
 * in the Seeed repo's CLI-commands.c and CLI-FATFS-commands.c for an `AI `
 * one. Lines the camera sends unasked, such as the BLE processor's `Failed to
 * join.` while LoRaWAN cannot join, must never end a command. Nor does its
 * `AI NACK`, sent on any I2C address NACK, for instance a command that crossed
 * the AI processor's Sleep, or that `Sleep` for `AI info`: BLE 0.30.64 then
 * wakes the AI processor and sends the command again, and the reply follows
 * (WILD-RKDD, 5 December 2026, #647).
 * A camera that drops the command instead meets AI_REPLY_BACKSTOP_MS. The
 * golden test holds one firmware line per pattern.
 */
export const commandRegistry = {
  battery: createSingleLineCommand<number>(
    'battery',
    () => 'battery',
    /^Battery = \d+mV (\d+)%$/,
    (match) => parseInt(match[1], 10)
  ),
  aiinfo: createMultiLineCommand<{ total?: number; free?: number; error?: string }>(
    'aiinfo',
    () => 'AI info',
    /^(?:Label:|Serial No:|\s*\d+ K total drive space\.)/,
    /^(?:\s*\d+ K available\.|Unrecogni[sz]ed$)/,
    (lines) => {
      const full = lines.join(' ');
      const upper = full.toUpperCase();
      if (upper.includes('UNRECOGNISED') || upper.includes('UNRECOGNIZED')) return { error: 'AI UNRECOGNISED' };
      const totalMatch = full.match(/(\d+)\s*[Kk]\s*total/i);
      const freeMatch = full.match(/(\d+)\s*[Kk]\s*available/i);
      return {
        total: totalMatch ? parseInt(totalMatch[1], 10) : undefined,
        free: freeMatch ? parseInt(freeMatch[1], 10) : undefined,
      };
    },
    { timeoutMs: 12000, retryPolicy: { maxRetries: 0 } }
  ),
  wake: createSingleLineCommand<boolean>(
    'wake',
    () => 'wake',
    /^(Wake|Waking AI processor|AI processor is awake)/i,
    () => true,
    { timeoutMs: 3000, retryPolicy: { maxRetries: 3 } }
  ),
  selftest: createSingleLineCommand<string>(
    'selftest',
    () => 'selftest',
    /^Error bits = 0x[0-9a-fA-F]+/i,
    (match) => match[0]
  ),
  // Answered by the BLE processor itself, from BLE 0.30.64 (ww-hardware #92).
  // It keeps self-test bit 12 set until it has been reported, and this tells
  // it the app has shown the reading: the bits it keeps that `bits` names are
  // cleared, any others are ignored, and the reply is the value after the
  // clear, in the `selftest` reply's form (lowercase hex). Older firmware
  // answers `Unrecognised`, read as null: it keeps nothing to clear (#589).
  selftestAck: createSingleLineCommand<number | null>(
    'selftestAck',
    // eslint-disable-next-line no-bitwise
    (bits: number) => `selftest ack ${(bits & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`,
    /^(?:Error bits = 0x([0-9a-fA-F]+)|Unrecogni[sz]ed)/i,
    (match) => match[1] === undefined ? null : parseInt(match[1], 16),
    { timeoutMs: 3000, retryPolicy: { maxRetries: 0 }, failureRegex: /^selftest ack:/i }
  ),
  // Answered by the BLE processor itself, without waking the AI processor.
  // Sent only when self-test bit 5 is set: older firmware has neither, so its
  // refusal is a capability answer, not something to retry. Null for `fault none`.
  fault: createSingleLineCommand<FaultRecord | null>(
    'fault',
    () => 'fault',
    FAULT_LINE,
    (match, line) => match[1] === undefined ? null : {
      reason: match[1],
      code: match[2],
      location: match[3],
      pc: match[4],
      lr: match[5],
      count: parseInt(match[6], 10),
      line: (line ?? match[0]).trim(),
    },
    { timeoutMs: 3000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Unrecogni[sz]ed|^Unknown command/i }
  ),
  // Resolves `installed`; ends on the other three AiFirmwareReply kinds, which
  // `aiFirmwareRefusal` reads from its error.
  aifirmware: createSingleLineCommand<AiFirmwareReply>(
    'aifirmware',
    (filename: string, crc?: string) => crc ? `AI firmware ${filename} ${crc}` : `AI firmware ${filename}`,
    /^(?:Firmware CRC 0x[0-9A-F]{4} matched\. )?Firmware update (OK|FAILED)(?: \(error (-?\d+)\))?/i,
    (match) => {
      if (match[1].toUpperCase() === 'FAILED') {
         const errorCode = match[2] ? parseInt(match[2], 10) : NaN;
         const errorMsg = FIRMWARE_ERROR_CODES[errorCode] ?? `unknown error (${match[2] ?? '?'})`;
         throw firmwareRefused(`Firmware update failed: ${errorMsg}`, { kind: 'failed', code: Number.isNaN(errorCode) ? null : errorCode });
      }
      return { kind: 'installed' };
    },
    {
      timeoutMs: 120000,
      retryPolicy: { maxRetries: 0 },
      idempotent: false,
      isLongRunning: true,
      requiresExclusiveLock: true,
      // The CRC check before flash is touched (CLI-FATFS-commands.c in the
      // Seeed repo). Without it a refusal waited out the 120 s, then counted
      // as a timeout and the pass ran again.
      failureRegex: new RegExp(`${FIRMWARE_CRC_MISMATCH.source}|${FIRMWARE_CRC_READ_REFUSAL.source}`, 'i'),
      failureError: (line, message) =>
        firmwareRefused(message, FIRMWARE_CRC_READ_REFUSAL.test(line) ? { kind: 'cannot_read' } : { kind: 'crc_mismatch' }),
      // A file it cannot read is usually a card unmounted for the sleep:
      // nothing was written, so runCommandPipeline sends the same command
      // again after the next Sleep. A CRC mismatch is never sent again.
      sleepRefusalRegex: FIRMWARE_CRC_READ_REFUSAL,
    }
  ),
  aireset: createSingleLineCommand<boolean>(
    'aireset',
    () => 'AI reset',
    /^Forcing reset soon\.$/,
    () => true,
    { timeoutMs: 8000, retryPolicy: { maxRetries: 0 } }
  ),
  /**
   * Send the AI processor to sleep now instead of when op8 runs out. `AI reset`
   * only restarts it at its next sleep, so this after it makes the restart
   * happen at once: about 5 s on a unit whose op8 was 60 s, which otherwise
   * waited the full minute (bench, 7 October 2026).
   */
  aidpd: createSingleLineCommand<boolean>(
    'aidpd',
    () => 'AI dpd',
    /^Forcing DPD by clearing inactivity period$/,
    () => true,
    { timeoutMs: 8000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Unrecogni[sz]ed/i }
  ),
  // `<board> V <version> <__TIME__> <__DATE__>`, processVer():
  // `WW500-C02 V 00.30.64 08:21:46 Nov 29 2026`
  version: createSingleLineCommand<string>(
    'version',
    () => 'ver',
    /^\S+ V (\d+\.\d+\.\d+(?:-[\w.-]+)?) \d{2}:\d{2}:\d{2} /,
    (match) => match[1]
  ),
  // `<board> <__TIME__> <__DATE__>`, prvVer() and initVersionString():
  // `WW500_C02 11:04:05 Dec  3 2026`, a one-digit day space-padded
  aiver: createSingleLineCommand<string>(
    'aiver',
    () => 'AI ver',
    /^(WW500_[A-Z0-9_]+ \d{2}:\d{2}:\d{2} [A-Z][a-z]{2} [ \d]\d \d{4})$/,
    (match) => match[1],
    // 8s: AI processor may need DPD wake cycle (3-5s)
    { timeoutMs: 8000 }
  ),
  dfu: createSingleLineCommand<boolean>(
    'dfu',
    () => 'dfu',
    /^Device will enter DFU mode after disconnecting\.$/,
    () => true
  ),
  reset: createSingleLineCommand<boolean>(
    'reset',
    () => 'reset',
    /^Device will reset after disconnecting\.$/,
    () => true
  ),
  /** The BLE chip's own die temperature, in degrees C. */
  temp: createSingleLineCommand<number>(
    'temp',
    () => 'temp',
    /^Temperature: (-?\d+)\.(\d+)C$/,
    (match) => parseFloat(`${match[1]}.${match[2]}`)
  ),
  /** The BLE processor's clock, as the ISO time it reports. */
  getutc: createSingleLineCommand<string>(
    'getutc',
    () => 'getutc',
    /^UTC is: (\S+)$/,
    (match) => match[1]
  ),
  /** Flash one of the BLE board's own LEDs: `r`, `g` or `b`, `count` times for `ms` each. */
  boardLed: createSingleLineCommand<boolean>(
    'boardLed',
    (colour: 'r' | 'g' | 'b', count: number, ms: number) => `flash${colour} ${count} ${ms}`,
    /^Flashing \d+ms \d+ times$/,
    () => true,
    { retryPolicy: { maxRetries: 0 } }
  ),
  /**
   * Ask the nRF for a LoRaWAN uplink now. Every answer resolves, because none
   * is the command failing: callers go through `workflows/lorawanPing.ts`,
   * which says what each one means. Until #348 the Signal Test waited for
   * `Pong`, which the nRF never sends, so every test timed out. Never retried,
   * because a lost `OK` still sent an uplink. Whether the network heard it
   * comes afterwards, unasked (`parseLorawanRadioLine`).
   */
  ping: createSingleLineCommand<LorawanPingReply>(
    'ping',
    () => 'ping',
    /^(OK$|Not joined yet\.$|Busy$|LoRaWAN is off\.)/,
    (match) => LORAWAN_PING_REPLIES[match[1]],
    { retryPolicy: { maxRetries: 0 }, busyIsReply: true }
  ),
  /**
   * Ask the nRF to join the LoRaWAN network now (`LorawanJoinReply`). While
   * LoRaWAN is off it joins once without turning it on. Never retried: a lost
   * `OK` still started a join.
   */
  join: createSingleLineCommand<LorawanJoinReply>(
    'join',
    () => 'join',
    /^(?:(OK)(?: \(one-off join, LoRaWAN is off\))?\s*$|(Already joined)\s*$|(Wrong state): )/,
    (match) => (match[1] ? 'joining' : match[2] ? 'already_joined' : 'wrong_state'),
    { retryPolicy: { maxRetries: 0 } }
  ),
  network: createSingleLineCommand<{ rssi: number; snr: number; joined: boolean }>(
    'network',
    () => 'network',
    /^(?:RSSI: (-?\d+)dB, SNR: (-?\d+)dB, |No network comms yet\.$)/,
    (match) => {
      if (match[0].toLowerCase().includes('no network')) {
        return { rssi: 0, snr: 0, joined: false };
      }
      return { rssi: parseInt(match[1], 10), snr: parseInt(match[2], 10), joined: true };
    }
  ),
  setutc: createSingleLineCommand<boolean>(
    'setutc',
    (isoDateStr?: string) => `setutc ${utcSeconds(isoDateStr)}`,
    /^UTC is: \S+$/,
    () => true
  ),
  disconnect: createSingleLineCommand<boolean>(
    'disconnect',
    () => 'dis',
    /^Disconnecting$/,
    () => true,
    { timeoutMs: 2000, retryPolicy: { maxRetries: 0 } }
  ),
  enableCamera: createSingleLineCommand<boolean>(
    'enableCamera',
    () => 'AI enable',
    // prvEnable() has no refusal
    /^Enabled Camera System$/,
    () => true,
    { timeoutMs: 10000 }
  ),

  // -- Deployment & Operations --
  //
  // `^Error: ` on setdid and setgps, as on setop and md, is every refusal
  // prvSetdid(), prvSetgps() and prvSetOpParam() send. Since Seeed #207 all
  // four reply `Error: going to sleep, try again.` while the camera saves its
  // settings for sleep, and set nothing. runCommandPipeline waits for that
  // Sleep and sends the command again. Without the pattern the refusal matched
  // nothing and the command sat out its 8 s before a retry. Nothing else: the
  // BLE processor's `Failed to join.`, every 11 to 27 s on a camera that cannot
  // join, failed `setop` on its old `/Failed/` (#615).
  setdid: createSingleLineCommand<boolean>(
    'setdid',
    (uuid: string | null) => `AI setdid ${uuid || '00000000-0000-0000-0000-000000000000'}`,
    /^Deployment ID set to /,
    () => true,
    { timeoutMs: 8000, failureRegex: /^Error: /, retryPolicy: { maxRetries: 3 } }
  ),

  setgps: createSingleLineCommand<boolean>(
    'setgps',
    (gpsString: string) => `AI setgps ${gpsString}`,
    /^Device GPS set$/,
    () => true,
    { timeoutMs: 8000, failureRegex: /^Error: / }
  ),

  // The location photos get (`DeviceLocation`), null for a reply the app
  // cannot read. prvGetgps() changes nothing, so it has no `Error:` reply.
  // Read on connection to a camera whose deployment is open in a project that
  // records GPS (#601).
  getgps: createSingleLineCommand<DeviceLocation | null>(
    'getgps',
    () => 'AI getgps',
    /^Device Location: (.*)$/,
    (match) => parseDeviceLocation(match[1]),
    { timeoutMs: 8000, failureRegex: /^Unrecogni[sz]ed/i }
  ),

  setop: createSingleLineCommand<boolean>(
    'setop',
    ({ index, value }: { index: number, value: number | string }) => `AI setop ${index} ${value}`,
    // Only this op's reply: a server's op get or set by downlink (ww-hardware
    // PR #81) sends its reply to a connected phone too, unasked (#535)
    ({ index }: { index: number }) => new RegExp(`^(?:Set\\s+OpParam\\s+${index}(?!\\d)|Op(?:Param)?(?:\\s+|\\[)${index}\\]?\\s*=)`, 'i'),
    () => true,
    // 8s timeout: DPD wake cycle (boot → selftest → process → respond)
    // takes 3-5s. Default 3s caused premature retries/duplicates.
    //
    // `^Error:` is the firmware's own refusal: a missing or out-of-range
    // index or value, and since Seeed PR #276 a value op17 (1-3) or op33
    // (1-255) does not take, "Error: 0 is not a valid value for op 33.". It
    // used to match neither pattern, so a refusal sat out the 8 s twice and
    // ended in TIMEOUT. Nothing is saved, and runCommandPipeline does not
    // retry it.
    { timeoutMs: 8000, failureRegex: /^Error: /, retryPolicy: { maxRetries: 2 } }
  ),

  getops: createSingleLineCommand<string[]>(
    'getops',
    () => `AI getop -1`,
    /^OpParams\s+(.+)$/i,
    (match) => match[1].trim().split(/\s+/),
    // 8s: AI processor may need DPD wake cycle (3-5s)
    { timeoutMs: 8000 }
  ),

  getop: createSingleLineCommand<string>(
    'getop',
    (index: number | string) => `AI getop ${index}`,
    // Only this op's reply, as for setop (#535)
    (index: number | string) => new RegExp(`^Op(?:Param)?(?:\\s+|\\[)${index}\\]?\\s*=\\s*(.*)$`, 'i'),
    (match) => match[1].trim(),
    // 8s: AI processor may need DPD wake cycle (3-5s)
    //
    // failureRegex: the app and the firmware do not always agree on how many
    // op indices exist (the app once carried op32 before any build shipped
    // it), so asking for one the running build does not have is an expected
    // outcome, not a fault. Without this the rejection matches
    // neither success nor failure and the command sits for the full 8s,
    // then retries for another 8. Measured on the bench, 2 September:
    // 16s of dead time and two DPD wakes on entering Capture Preview,
    // which blocked the capture behind it for long enough that the flow
    // looked like it had simply done nothing.
    { timeoutMs: 8000, failureRegex: /^Error:\s*index\s*\(-?\d+\)\s*must be between/i }
  ),

  capture: createSingleLineCommand<string | boolean>(
    'capture',
    (count: number, interval: number) => `AI capture ${count} ${interval}`,
    /^Captured \d+ images\. Last is ([\w.]+)/,
    (match) => match[1] || true,
    // A failed capture ends the command with the camera's own words, which
    // name the reason, rather than 30 s later with TIMEOUT (#476). A capture
    // dropped during the camera's own burst goes again after its Sleep
    // (CAPTURE_DROPPED_LINE, beside the capture pause of #684).
    {
      timeoutMs: 30000,
      retryPolicy: { maxRetries: 0 },
      failureRegex: CAPTURE_REFUSED,
      failureMessage: captureFailureMessage,
      sleepRefusalRegex: CAPTURE_DROPPED_LINE,
    }
  ),

  /**
   * Request a light reading without capturing an image.
   *
   * Two-phase, and deliberately so: this resolves on the immediate
   * acknowledgement only. The reading itself arrives afterwards as unsolicited
   * telemetry (the "HM0360 AE regs" block and the "AE light check" decision
   * line), so a caller wanting the answer must listen for it — see
   * lightCheck.ts. An earlier firmware version that blocked until the reading
   * was ready deadlocked over BLE, so do not ask for a synchronous variant.
   *
   * The "Unrecognised" failure is the capability probe: firmware older than the
   * light-sensor work has no `light` command, and callers fall back to taking a
   * real capture instead.
   */
  light: createSingleLineCommand<boolean>(
    'light',
    () => 'AI light',
    /^Checking light level/i,
    () => true,
    // 8s to match the other AI commands: the processor may need a DPD wake first.
    //
    // Never retried, for two reasons. A retry fires a second real capture on the
    // device, and the caller is listening for the reading on the event bus rather
    // than on this reply, so a lost acknowledgement costs nothing as long as the
    // telemetry still arrives. Worse, a retry doubles the command's worst case to
    // 16s, which is longer than the caller's own 15s budget for the whole
    // measurement: observed on hardware, where the retry landed 8s late and the
    // wait expired before the second attempt could answer.
    //
    // The cold-boot refusal (#476) is a failure too, so it ends the command at
    // once and runCommandPipeline sends it again after the next Sleep. It is
    // never `Unrecognised`, so it cannot reach the fall-back-to-a-capture path.
    { timeoutMs: 8000, retryPolicy: { maxRetries: 0 }, failureRegex: new RegExp(`^Unrecognised|^Failed to queue light check|${SLEEP_REFUSAL.source}`, 'i') },
  ),

  /**
   * Light the white LED directly, at `brightness` percent for `ms` (1 to 1000),
   * whatever op13 and op34 say: the hardware and command path on their own.
   *
   * The firmware answers with an empty line once the LED is off again, so
   * there is nothing to match until the processor sleeps a second later; the
   * Dev Deployment Test's LED test treats a timeout as sent, not failed. Never retried:
   * a retry would light it twice. It also writes op12 FLASH_DURATION, which
   * nothing else reads.
   */
  aiflash: createSingleLineCommand<boolean>(
    'aiflash',
    (brightness: number, ms: number) => `AI flash ${brightness} ${ms}`,
    /^Sleep/i,
    () => true,
    { timeoutMs: 8000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Unrecogni[sz]ed|^Must supply/i }
  ),

  /**
   * Move the RP3's focus lens: 0 (infinity) to 1023 (closest). Only the RP3
   * image has it; the HM0360 image answers `Unrecognised`. The position holds
   * while the AI processor stays awake and is lost when it sleeps, because the
   * camera powers off, so a caller photographing at a position must keep the
   * device awake between the two commands (bench, 6 October 2026).
   */
  vcm: createSingleLineCommand<number>(
    'vcm',
    (position: number) => `AI vcm ${position}`,
    /^VCM position set to (\d+)/i,
    (match) => parseInt(match[1], 10),
    { timeoutMs: 8000, failureRegex: /^VCM (?:write failed|not detected)|^Position must be|^Unrecogni[sz]ed/i }
  ),

  /**
   * The AI processor's own clock. It answers with the bare time, which
   * `exif_utc_time_to_utc_string` writes; both the ISO and the EXIF shapes are
   * accepted, and the parser returns it as epoch milliseconds.
   */
  aiGetutc: createSingleLineCommand<number>(
    'aiGetutc',
    () => 'AI getutc',
    /^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})Z?$/,
    (match) => Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]),
    { timeoutMs: 8000, failureRegex: /^Error -?\d+|^Unrecogni[sz]ed/i }
  ),

  /**
   * Set the AI processor's own clock, which photos are stamped with. Its
   * reply echoes the string it was given, but setting the RTC holds the
   * processor's interrupts off for about a second and the reply can be lost
   * while the clock did change (bench, 6 October 2026): read it back with
   * `aiGetutc` rather than trusting a timeout. Never retried, since a retry
   * only sets it again.
   */
  aiSetutc: createSingleLineCommand<boolean>(
    'aiSetutc',
    (isoDateStr?: string) => `AI setutc ${utcSeconds(isoDateStr)}`,
    /^RTC set to/i,
    () => true,
    { timeoutMs: 8000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Error -?\d+/i }
  ),

  /**
   * `capture` for a burst whose files may not be kept: with test-mode bit 3
   * set the firmware writes no file, so its summary carries no `Last is` and
   * `capture` would wait out its timeout. Resolves on `Captured N images`.
   */
  captureBurst: createSingleLineCommand<number>(
    'captureBurst',
    (count: number, interval: number) => `AI capture ${count} ${interval}`,
    /^Captured\s+(\d+)\s+images/i,
    (match) => parseInt(match[1], 10),
    {
      timeoutMs: 45000,
      retryPolicy: { maxRetries: 0 },
      failureRegex: CAPTURE_REFUSED,
      failureMessage: captureFailureMessage,
      sleepRefusalRegex: CAPTURE_DROPPED_LINE,
    }
  ),

  txfile: createSingleLineCommand<boolean>(
    'txfile',
    (filename: string = '.') => `AI txfile ${filename}`,
    /^(?:\d+ bytes in |Failed to open ')/,
    (match) => {
      if (match[0].toLowerCase().includes('failed')) {
        throw new Error('No files found on device to download');
      }
      return true;
    },
    { timeoutMs: 10000, retryPolicy: { maxRetries: 0 } }
  ),

  // -- LoRaWAN Network Commands --
  /**
   * The camera's LoRaWAN DevEUI, answered by the nRF itself (`getKey` in
   * ww-hardware `ble_commands.c`): `DevEui: ` and eight bytes of colon-separated
   * hex, or `Failed <LoRaMacStatus_t>` when it cannot read it. Returned as 16
   * hex digits, uppercase and without separators, the form The Things Network
   * sends and `devices.device_eui` is matched on (#536). Not retried: registration
   * goes on without it.
   */
  deveui: createSingleLineCommand<string>(
    'deveui',
    () => 'get deveui',
    /^DevEui:\s*((?:[0-9A-F]{2}:){7}[0-9A-F]{2})\s*$/i,
    (match) => match[1].replace(/:/g, '').toUpperCase(),
    { timeoutMs: 3000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Failed -?\d+\s*$/ }
  ),
  
  // getKey() in ww-hardware ble_commands.c, as for deveui
  appeui: createSingleLineCommand<string>(
    'appeui',
    () => 'get appeui',
    /^AppEui: (.+)$/,
    (match) => match[1].trim()
  ),
  
  appkey: createSingleLineCommand<string>(
    'appkey',
    () => 'get appkey',
    /^AppKey: (.+)$/,
    (match) => match[1].trim()
  ),

  // -- AI Advanced Commands --
  // The md command sets the HM0360 motion detection sensitivity.
  // Response: "MD sensitivity set to N". We keep maxRetries: 0 because
  // the sensitivity is persisted to CONFIG.TXT regardless of whether
  // the response arrives over BLE.
  //
  // 2 s, not 5: the Himax answers within 0.2 s. On the HM0360 build an nRF
  // from before ww-hardware #60 takes that answer for its `MD <time>` motion
  // wake and drops it (ww-hardware #52); since #60 the wake is `Motion <time>`
  // and the reply arrives (BLE 0.30.55, bench 8 October 2026), well inside the
  // 2 s (#272, #412). The RP3 build has no `md` and answers
  // `Unrecognised` (Seeed #211); that and the firmware's own `Error:` lines
  // are refusals, told apart from a lost reply by `isMdRefusal`. Since #385
  // the motion test writes the level with `setop 17`, which is acknowledged,
  // and sends this only to learn whether the build applies a level at all.
  md: createSingleLineCommand<boolean>(
    'md',
    (level: number) => `AI md ${level}`,
    /^MD sensitivity set to/i,
    () => true,
    { timeoutMs: 2000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Sleep|^Unrecogni[sz]ed|^Error:/i }
  ),

  // prvEraseModel()'s reply; the image task's `Erased OK` follows unasked
  erasemodel: createSingleLineCommand<boolean>(
    'erasemodel',
    () => 'AI erasemodel',
    /^(?:Requested NN model is erased|Erased OK)$/,
    () => true,
    { timeoutMs: 15000 }
  ),

  // prvLoadModel() answers `Requested model update to <id>V<ver>.TFL` at once,
  // and the image task `Updated OK` or `Update failed` once the model is read
  loadmodel: createSingleLineCommand<boolean>(
    'loadmodel',
    (id: number, ver: number) => `AI loadmodel ${id} ${ver}`,
    /^Updated OK$/,
    () => true,
    { timeoutMs: 30000, failureRegex: /^(?:Update failed|Failed to send model update request)$/ }
  ),

  // No firmware answers `camera_type`: the BLE processor says `Unrecognised`
  camera_type: createSingleLineCommand<string>(
    'camera_type',
    () => 'camera_type',
    /^Camera type: (.*)$/,
    (match) => match[1].trim()
  ),

  // -- Day/night dual-image camera switching --
  // The device holds two firmware images in A/B flash slots: an HM0360 (night/IR)
  // variant and an RP3/IMX708 (day/colour) variant. See slots/switchslot on the
  // Himax CLI and camera_switch.c in the firmware.

  /** Report the active firmware slot and the camera variant recorded in each slot. */
  slots: createSingleLineCommand<{ activeSlot: number; running: string; slotA: string; slotB: string; autoSwitch: boolean }>(
    'slots',
    () => 'AI slots',
    // The '. Auto-switch: on/off' suffix only exists on op26-capable firmware;
    // older (but still slots-capable) images omit it, so keep that group
    // optional or the whole command fails to parse on them.
    /^Active slot (\d) running '([^']*)'\. Slot A: '([^']*)', Slot B: '([^']*)'(?:\. Auto-switch: (on|off))?/,
    (match) => ({
      activeSlot: parseInt(match[1], 10),
      running: match[2],
      slotA: match[3],
      slotB: match[4],
      autoSwitch: match[5] ? match[5].toLowerCase() === 'on' : false,
    }),
    // 8s: AI processor may need DPD wake cycle (3-5s)
    { timeoutMs: 8000, failureRegex: /^Slots error: / }
  ),

  /**
   * Manually boot the firmware image in the other slot (day/night camera change).
   * The device resets when it next sleeps, so expect a disconnect/Sleep+Wake
   * cycle shortly after the response.
   */
  switchslot: createSingleLineCommand<{ newSlot: number; variant: string }>(
    'switchslot',
    () => 'AI switchslot',
    /^Switched to slot (\d) \('([^']*)'\)\. Reset scheduled\.$/,
    (match) => ({ newSlot: parseInt(match[1], 10), variant: match[2] }),
    {
      timeoutMs: 10000,
      retryPolicy: { maxRetries: 0 },
      idempotent: false,
      failureRegex: /^Slot switch failed/,
    }
  ),
  
  flashh: createSingleLineCommand<boolean>(
    'flashh',
    () => 'flashh',
    /^Flash header ok/i,
    () => true,
    { failureRegex: /^Flash error/i }
  ),
  dir: createMultiLineCommand<string[]>(
    'dir',
    () => 'AI dir',
    /.+/, // Matches any non-empty line to ensure all directory entries are collected
    /^\d+ dirs, \d+ files\.$/,
    (lines) => lines,
    { timeoutMs: 10000 }
  ),
  /**
   * CRC16-CCITT and size of a file in the device's config directory.
   *
   * The same algorithm the file transfer uses, so a file already on the card
   * can be checked against `firmware.crc_checksum` without sending it again.
   * Device replies `CRC 0x1234 (487424 bytes)`.
   */
  crc: createSingleLineCommand<{ crc: string; sizeBytes: number }>(
    'crc',
    (filename: string) => `AI crc ${filename}`,
    /^CRC 0x([0-9A-F]{4}) \((\d+) bytes\)$/,
    (match) => ({
      crc: `0x${match[1].toUpperCase().padStart(4, '0')}`,
      sizeBytes: parseInt(match[2], 10),
    }),
    { timeoutMs: 30000, failureRegex: /^Error: / }
  ),
  inithm0360: createSingleLineCommand<boolean>(
    'inithm0360',
    () => 'AI inithm0360',
    /^OK$/i,
    () => true,
    { timeoutMs: 10000, retryPolicy: { maxRetries: 0 }, failureRegex: /^Error\.$/ }
  ),
};
