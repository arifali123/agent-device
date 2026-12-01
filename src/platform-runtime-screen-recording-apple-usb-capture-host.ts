import fs from 'node:fs';
import type { Readable } from 'node:stream';
import {
  execFailureDetails,
  type ExecBackgroundResult,
  type ExecResult,
} from '@agent-device/host-kit/command';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import {
  IOS_USB_CAPTURE_FALLBACK_REASONS,
  type ApplePhysicalDeviceRecorder,
  type IosUsbCaptureFallbackReason,
  type IosUsbCaptureStart,
  type IosUsbCaptureStreamFormat,
  type IosUsbCaptureStreamLimits,
  type IosUsbCaptureStreamStart,
} from '@agent-device/contracts/screen-recording-runtime-host';
import {
  startAppleHostRecorder,
  type AppleHostRecorderExit,
} from './platform-runtime-screen-recording-apple-host-recorder.ts';
import {
  captureSourceDeviceKey,
  isCaptureSourceUid,
  recallCaptureSourceUid,
  recallOtherDeviceSources,
  rememberCaptureSourceUid,
} from './platform-runtime-screen-recording-apple-usb-capture-sources.ts';

const LABEL = 'iOS USB screen capture';
const DEVICE_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 10_000;
// One fixed path for every user of the Mac, not os.tmpdir(), which macOS gives each user apart. The
// directory is root-owned and sticky, so no other user can replace a lock file this user created.
const START_LOCK_PATH = '/private/tmp/agent-device-ios-usb-capture-start.lock';
// A helper holds the start lock for at most its own device and first-frame timeouts plus the time to
// open the device.
const START_LOCK_TIMEOUT_MS = DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
// The helper reports its own lock, device and first-frame timeouts; this only bounds a helper that hangs.
const READY_TIMEOUT_MS = START_LOCK_TIMEOUT_MS + DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
const COMPILE_TIMEOUT_MS = 180_000;
const IOREG_TIMEOUT_MS = 5_000;
// The helper prints the source it opened before its capture session starts, so the line is on stderr
// long before the first frame makes the capture ready. This only bounds a line that never comes.
const SOURCE_UID_REPORT_TIMEOUT_MS = 1_000;
const SOURCE_UID_LINE = /^capture-source-uid (.+)$/;
const MAX_STDERR_SCAN_CHARS = 4_096;
// A stream helper's stderr is kept for its exit details. Only its end is kept: a long stream prints a
// status line on every rotation.
const MAX_STREAM_STDERR_CHARS = 16_384;
// A helper that does not stop on SIGTERM within this is killed.
const STREAM_STOP_GRACE_MS = 5_000;
// After a capture session closes, the device leaves screen-capture mode. A helper that starts within
// about 4 s of the close never sees the capture source come back in its own process, and exits 3
// after its device timeout. One that starts 5 s or more after the close finds it. In either case the
// first frame arrives about 10 s after the close, so this wait costs a back-to-back start nothing.
const SETTLE_AFTER_CLOSE_MS = 5_000;
// When the last USB capture recording of each device in this daemon ended.
const captureClosedAt = new Map<string, number>();

/** Why the USB screen-capture recorder of a physical iOS device fails to start without a runner fallback. */
const IOS_USB_CAPTURE_REASONS = {
  // This user cannot use the file at the start lock path, which every user on this Mac shares.
  startLockUnusable: { reason: 'ios_usb_capture_start_lock_unusable', commands: ['stream'] },
} as const satisfies ReasonTable<'record'>;

type ExitMeaning = Readonly<{ message: string }> &
  (
    | Readonly<{ fallbackReason: IosUsbCaptureFallbackReason }>
    | Readonly<{ reason: string; hint: string; retriable: boolean }>
  );

const EXIT_MEANINGS: Readonly<Record<number, ExitMeaning>> = {
  3: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNotFound.reason,
    message: 'No USB screen-capture source for this device appeared on the host',
  },
  4: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNameShared.reason,
    message: 'More than one USB screen-capture source on the host has the device name',
  },
  5: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.noFrames.reason,
    message: 'The USB screen-capture source sent no frame',
  },
  6: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.cameraAccessNotAuthorized.reason,
    message:
      'macOS camera access is not authorized, so the USB screen-capture source cannot be opened',
  },
  9: {
    fallbackReason: IOS_USB_CAPTURE_FALLBACK_REASONS.startBusy.reason,
    message: 'Another USB screen-capture recording did not finish starting in time',
  },
  11: {
    reason: IOS_USB_CAPTURE_REASONS.startLockUnusable.reason,
    message: 'This user cannot use the USB screen-capture start lock file',
    hint: `Every user on this Mac shares the start lock ${START_LOCK_PATH}, and the file there is a link or not a regular file, or another account owns it and does not let this user read it. Ask that account or an administrator to remove the file, then retry record start.`,
    retriable: false,
  },
};

/**
 * Starts the helper and answers once it wrote its first frame. A helper that ends before its first frame
 * for a reason the runner recorder does not share answers `unavailable`, so the runner can record instead.
 * The capture source is chosen as {@link startUsbCapture} describes.
 */
export async function startAppleUsbCaptureRecording(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<IosUsbCaptureStart> {
  return await startUsbCapture(host, device, recordingMode(outputPath), signal);
}

/**
 * Starts the helper in stream mode and answers once its first record is on stdout. The capture source
 * is chosen and learned exactly as for a recording, and the same exits answer `unavailable`.
 */
export async function startAppleUsbCaptureStream(
  host: HostEnvironment,
  device: DeviceInfo,
  limits: IosUsbCaptureStreamLimits = {},
  signal?: AbortSignal,
): Promise<IosUsbCaptureStreamStart> {
  return await startUsbCapture(host, device, streamingMode(limits), signal);
}

type UsbCaptureUnavailableStart = Extract<IosUsbCaptureStart, { status: 'unavailable' }>;

/**
 * What a capture start produces and how it becomes ready: an MP4 recording or a live stream. The
 * source selection, the start lock and the learned sources are the same for both.
 */
type UsbCaptureMode<Started> = Readonly<{
  /** The helper arguments that choose its sink. */
  sinkArgs: readonly string[];
  /** Whether the helper's stdout and stderr are collected into its exit result. */
  captureOutput: boolean;
  /**
   * Launches the helper through `launch` and answers once its first output exists. A helper that exits
   * first throws {@link usbCaptureStartError} of its exit.
   */
  begin(launch: () => Promise<ExecBackgroundResult>, signal?: AbortSignal): Promise<Started>;
  /** Ends a capture that the start does not keep, and removes what it produced. */
  discard(started: Started): Promise<void>;
  /** Settles when the helper exits. */
  exited(started: Started): Promise<unknown>;
}>;

/**
 * Starts the helper in `mode`. Every `unavailable` answer leaves the capture to the runner: for a
 * recording, the runner records instead.
 *
 * A capture source carries only the device name and a `uniqueID` that macOS assigns once per device
 * per Mac. A device whose source was learned before opens that source while it has the device name,
 * and the inventory is not read. When the learned source does not appear, or has another name, the
 * helper matches by name instead, and the record stays until a newer exact match replaces it.
 *
 * A name match looks only at the sources not learned for another device. It is exact when every other
 * Apple device in the daemon's inventory, cabled or wireless, with that name has a learned source:
 * the one unlearned source with the name is then this device's. Only an exact match keeps the
 * capture and learns its `uniqueID`, unless another device learned that source meanwhile. Otherwise
 * the capture is discarded, and the start answers `unavailable`. The inventory read takes about 2 s,
 * so a device with no learned source runs it while the helper starts.
 */
async function startUsbCapture<Started>(
  host: HostEnvironment,
  device: DeviceInfo,
  mode: UsbCaptureMode<Started>,
  signal?: AbortSignal,
): Promise<Started | UsbCaptureUnavailableStart> {
  const [learnedUid, otherSources] = await Promise.all([
    recallCaptureSourceUid(device),
    recallOtherDeviceSources(device),
  ]);
  let exactness: Promise<boolean> | undefined;
  const nameMatchIsExact = () => (exactness ??= namesakesAllLearned(device, otherSources));
  if (learnedUid === undefined) void nameMatchIsExact();
  const helperReport: { reader?: SourceUidReport } = {};
  // A helper that failed or could not capture answers at once: only a capture needs the name check.
  const started = await startUsbCaptureHelper(
    host,
    device,
    mode,
    { learnedUid, excludedUids: [...new Set(otherSources.values())] },
    signal,
    (helper) => {
      helperReport.reader = readReportedSourceUid(helper.child.stderr);
    },
  );
  // The reader holds listeners on the helper's stderr until it is stopped.
  const reader = helperReport.reader;
  if (isUnavailable(started)) {
    reader?.stop();
    if (
      learnedUid === undefined ||
      started.reason !== IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNotFound.reason
    ) {
      return started;
    }
    return {
      ...started,
      message:
        'Neither the USB screen-capture source learned for this device nor another source with the device name appeared; the learned source is kept for the next start',
    };
  }
  const report = await settleWithin(
    () => reader?.uid ?? Promise.resolve(undefined),
    SOURCE_UID_REPORT_TIMEOUT_MS,
  );
  reader?.stop();
  const uid = report.kind === 'settled' ? report.value : undefined;
  // The helper opened the learned source only while it had the device name.
  if (learnedUid !== undefined && uid === learnedUid) return started;
  if (!(await nameMatchIsExact())) {
    return await discardCapture(mode, started, {
      reason: IOS_USB_CAPTURE_FALLBACK_REASONS.deviceNameShared.reason,
      message: `Another Apple device of this daemon with no learned USB screen-capture source is also named ${device.name}, or the device inventory could not be read`,
    });
  }
  // A helper that reported no source keeps its exact match and teaches nothing.
  if (uid === undefined) return started;
  const learnedElsewhere = await recallOtherDeviceSources(device);
  if ([...learnedElsewhere.values()].includes(uid)) {
    return await discardCapture(mode, started, {
      reason: IOS_USB_CAPTURE_FALLBACK_REASONS.sourceOfAnotherDevice.reason,
      message: `The USB screen-capture source named ${device.name} is learned for another Apple device`,
    });
  }
  await rememberCaptureSourceUid(device, uid);
  return started;
}

/** Whether every other Apple device in the inventory with the name of `device` has a learned source. */
async function namesakesAllLearned(
  device: DeviceInfo,
  otherSources: ReadonlyMap<string, string>,
): Promise<boolean> {
  try {
    const namesakes = await inventoryNamesakes(device);
    if (namesakes === undefined) return false;
    const keys = await Promise.all(namesakes.map(captureSourceDeviceKey));
    return keys.every((key) => otherSources.has(key));
  } catch {
    // An inventory that cannot be read proves no match exact.
    return false;
  }
}

function isUnavailable<Started>(
  start: Started | UsbCaptureUnavailableStart,
): start is UsbCaptureUnavailableStart {
  return (start as { status?: unknown }).status === 'unavailable';
}

async function discardCapture<Started>(
  mode: UsbCaptureMode<Started>,
  started: Started,
  fallback: Readonly<{ reason: IosUsbCaptureFallbackReason; message: string }>,
): Promise<UsbCaptureUnavailableStart> {
  await mode.discard(started);
  return { status: 'unavailable', ...fallback };
}

/** Records to `outputPath`. The file the helper creates at its first frame is the readiness signal. */
function recordingMode(
  outputPath: string,
): UsbCaptureMode<Extract<IosUsbCaptureStart, { status: 'recording' }>> {
  return {
    sinkArgs: ['--output', outputPath],
    captureOutput: true,
    begin: async (launch, signal) => ({
      status: 'recording',
      process: await startAppleHostRecorder(
        {
          label: LABEL,
          readyTimeoutMs: READY_TIMEOUT_MS,
          start: launch,
          startError: usbCaptureStartError,
        },
        outputPath,
        signal,
      ),
    }),
    discard: async ({ process }) => {
      await process.terminate();
      await process.wait.catch(() => undefined);
      fs.rmSync(outputPath, { force: true });
    },
    exited: ({ process }) => process.wait,
  };
}

/**
 * Streams on the helper's stdout, which is binary, so neither stream is decoded. The first byte on
 * stdout is the readiness signal: the helper writes nothing there before its first description.
 */
function streamingMode(
  limits: IosUsbCaptureStreamLimits,
): UsbCaptureMode<Extract<IosUsbCaptureStreamStart, { status: 'streaming' }>> {
  const limitArgs = [
    ['--stream-max-long-edge', limits.maxLongEdge],
    ['--stream-max-fps', limits.maxFps],
    ['--stream-bitrate', limits.bitsPerSecond],
  ] as const;
  return {
    sinkArgs: [
      '--stream',
      ...limitArgs.flatMap(([flag, value]) => (value === undefined ? [] : [flag, String(value)])),
    ],
    captureOutput: false,
    begin: async (launch, signal) => {
      const helper = await launch();
      const { wait, formats } = watchStreamStderr(helper);
      try {
        await waitForFirstRecord(helper, wait, signal);
      } catch (error) {
        await stopStreamHelper(helper, wait);
        throw error;
      }
      const { resolveManagedProcessIdentity } =
        await import('./platform-runtime-screen-recording-process-host.ts');
      const marker = await resolveManagedProcessIdentity(helper.child.pid);
      return {
        status: 'streaming',
        stream: {
          records: helper.child.stdout!,
          markers: marker ? [marker] : [],
          format: () => formats.current,
          onFormat: (listener) => {
            formats.listeners.add(listener);
            return () => formats.listeners.delete(listener);
          },
          wait,
          stop: async () => await stopStreamHelper(helper, wait),
        },
      };
    },
    discard: async ({ stream }) => await stream.stop(),
    exited: ({ stream }) => stream.wait,
  };
}

const STREAM_FORMAT_LINE = /^stream-format (\d+)x(\d+) (portrait|landscape)$/;

type StreamFormats = {
  current: IosUsbCaptureStreamFormat | undefined;
  readonly listeners: Set<(format: IosUsbCaptureStreamFormat) => void>;
};

/**
 * Reads the stream helper's stderr, which the helper launch does not collect in stream mode: the
 * `stream-format` lines, and the end of it for the exit result.
 */
function watchStreamStderr(helper: ExecBackgroundResult): {
  wait: Promise<ExecResult>;
  formats: StreamFormats;
} {
  const formats: StreamFormats = { current: undefined, listeners: new Set() };
  let stderr = '';
  let pending = '';
  helper.child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = String(chunk);
    stderr = (stderr + text).slice(-MAX_STREAM_STDERR_CHARS);
    const lines = (pending + text).split('\n');
    pending = (lines.pop() ?? '').slice(-MAX_STDERR_SCAN_CHARS);
    for (const line of lines) {
      const match = STREAM_FORMAT_LINE.exec(line);
      if (!match) continue;
      const format: IosUsbCaptureStreamFormat = {
        width: Number(match[1]),
        height: Number(match[2]),
        orientation: match[3] === 'portrait' ? 'portrait' : 'landscape',
      };
      formats.current = format;
      for (const listener of formats.listeners) listener(format);
    }
  });
  return { wait: helper.wait.then((result) => ({ ...result, stderr })), formats };
}

/**
 * Settles once stdout holds a byte, without reading it, so the caller receives every record. Throws
 * the start error of a helper that exits first.
 */
async function waitForFirstRecord(
  helper: ExecBackgroundResult,
  wait: Promise<ExecResult>,
  signal?: AbortSignal,
): Promise<void> {
  const stdout = helper.child.stdout;
  if (!stdout) throw new Error(`${LABEL} has no stdout to stream on`);
  let cleanup = () => {};
  try {
    await new Promise<void>((resolve, reject) => {
      const onReadable = () => {
        if (stdout.readableLength > 0) resolve();
      };
      const onAbort = () => reject(signal?.reason);
      const timer = setTimeout(
        () => reject(new Error(`${LABEL} streamed nothing within ${READY_TIMEOUT_MS}ms`)),
        READY_TIMEOUT_MS,
      );
      cleanup = () => {
        clearTimeout(timer);
        stdout.off('readable', onReadable);
        signal?.removeEventListener('abort', onAbort);
      };
      stdout.on('readable', onReadable);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      wait.then(
        (result) => reject(usbCaptureStartError({ kind: 'exited', result })),
        (error: unknown) => reject(usbCaptureStartError({ kind: 'failed', error })),
      );
    });
  } finally {
    cleanup();
  }
}

async function stopStreamHelper(
  helper: ExecBackgroundResult,
  wait: Promise<ExecResult>,
): Promise<void> {
  helper.child.kill('SIGTERM');
  const outcome = await settleWithin(() => wait.catch(() => undefined), STREAM_STOP_GRACE_MS);
  if (outcome.kind === 'deadline') {
    helper.child.kill('SIGKILL');
    await wait.catch(() => undefined);
  }
}

/** A reader of the helper's `capture-source-uid` line. `stop` removes its stderr listeners. */
type SourceUidReport = Readonly<{ uid: Promise<string | undefined>; stop(): void }>;

/**
 * The `uniqueID` in the helper's `capture-source-uid` line, or `undefined` when its stderr ends first,
 * names no valid ID, or the reader is stopped. Only the start of stderr is scanned.
 */
function readReportedSourceUid(stderr: Readable | null): SourceUidReport {
  if (!stderr) return { uid: Promise.resolve(undefined), stop: () => {} };
  let stop = () => {};
  const uid = new Promise<string | undefined>((resolve) => {
    let pending = '';
    let scanned = 0;
    const finish = (found: string | undefined) => {
      stderr.off('data', onData);
      stderr.off('end', onEnd);
      stderr.off('close', onEnd);
      resolve(found);
    };
    stop = () => finish(undefined);
    const onEnd = () => finish(undefined);
    const onData = (chunk: string | Buffer) => {
      const text = String(chunk);
      scanned += text.length;
      const lines = (pending + text).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const reported = SOURCE_UID_LINE.exec(line)?.[1];
        if (reported !== undefined) {
          return finish(isCaptureSourceUid(reported) ? reported : undefined);
        }
      }
      if (scanned > MAX_STDERR_SCAN_CHARS) finish(undefined);
    };
    stderr.on('data', onData);
    stderr.once('end', onEnd);
    stderr.once('close', onEnd);
  });
  return { uid, stop };
}

/**
 * The other Apple devices in the daemon's inventory, cabled or wireless, with the name of `device`, or
 * `undefined` when the inventory does not hold `device` under that name.
 */
export async function inventoryNamesakes(
  device: DeviceInfo,
): Promise<readonly DeviceInfo[] | undefined> {
  const { listLocalDeviceInventory } =
    await import('@agent-device/device-selection/device-inventory-context');
  const named = (await listLocalDeviceInventory({ platform: 'apple', kind: 'device' })).filter(
    (candidate) => candidate.appleOs !== 'macos' && candidate.name === device.name,
  );
  if (!named.some((candidate) => candidate.id === device.id)) return undefined;
  return named.filter((candidate) => candidate.id !== device.id);
}

/**
 * How the helper picks the capture source: the learned `uniqueID` while it has the device name, and
 * otherwise the device name among the sources not excluded.
 */
type SourceMatch = Readonly<{ learnedUid: string | undefined; excludedUids: readonly string[] }>;

async function startUsbCaptureHelper<Started>(
  host: HostEnvironment,
  device: DeviceInfo,
  mode: UsbCaptureMode<Started>,
  match: SourceMatch,
  signal?: AbortSignal,
  onHelperStarted?: (helper: ExecBackgroundResult) => void,
): Promise<Started | UsbCaptureUnavailableStart> {
  const [{ compileSwiftSources, startSwiftHelper }, { IOS_USB_CAPTURE_SOURCES }] =
    await Promise.all([
      import('@agent-device/host-swift/swift-cache'),
      import('@agent-device/host-swift/recording-swift-sources'),
    ]);
  const executablePath = await compileSwiftSources({
    host,
    cacheName: 'ios-usb-capture',
    sources: IOS_USB_CAPTURE_SOURCES,
    timeoutMs: COMPILE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  await waitForCaptureToSettle(device, signal);
  const launch = async () => {
    const helper = await startSwiftHelper(
      host,
      executablePath,
      [
        '--device-name',
        device.name,
        ...(match.learnedUid === undefined ? [] : ['--device-uid', match.learnedUid]),
        ...match.excludedUids.flatMap((uid) => ['--exclude-device-uid', uid]),
        ...mode.sinkArgs,
        '--start-lock-path',
        START_LOCK_PATH,
        '--device-timeout-ms',
        String(DEVICE_TIMEOUT_MS),
        '--first-frame-timeout-ms',
        String(FIRST_FRAME_TIMEOUT_MS),
        '--start-lock-timeout-ms',
        String(START_LOCK_TIMEOUT_MS),
      ],
      { allowFailure: true, captureOutput: mode.captureOutput },
    );
    onHelperStarted?.(helper);
    return helper;
  };
  try {
    const started = await mode.begin(launch, signal);
    const closed = () => captureClosedAt.set(device.id, Date.now());
    mode.exited(started).then(closed, closed);
    return started;
  } catch (error) {
    if (error instanceof UsbCaptureUnavailable) {
      return { status: 'unavailable', reason: error.reason, message: error.message };
    }
    throw error;
  }
}

async function waitForCaptureToSettle(device: DeviceInfo, signal?: AbortSignal): Promise<void> {
  const closedAt = captureClosedAt.get(device.id);
  if (closedAt === undefined) return;
  const remainingMs = closedAt + SETTLE_AFTER_CLOSE_MS - Date.now();
  if (remainingMs <= 0) return;
  const { setTimeout: delay } = await import('node:timers/promises');
  await delay(remainingMs, undefined, signal === undefined ? {} : { signal });
}

/** A helper exit before the first frame that the runner recorder can record past. */
export class UsbCaptureUnavailable extends Error {
  readonly reason: IosUsbCaptureFallbackReason;

  constructor(reason: IosUsbCaptureFallbackReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Selects USB capture for a physical iPhone or iPad only when this host owns both recording
 * transports and the device is on a USB cable of this host. No check opens CoreMediaIO, so a device
 * on Wi-Fi keeps the runner recorder without waiting for a capture source.
 */
export async function selectApplePhysicalDeviceRecorder(
  device: DeviceInfo,
): Promise<ApplePhysicalDeviceRecorder> {
  return (await selectUsbCaptureDevices([device])).has(device.id) ? 'usb-capture' : 'runner';
}

/**
 * The ids of the devices that USB capture can record or stream now: physical iPhones and iPads on a
 * USB cable of this host, when this host owns both recording transports. One IORegistry read
 * answers every device.
 */
export async function selectUsbCaptureDevices(
  devices: readonly DeviceInfo[],
): Promise<ReadonlySet<string>> {
  const candidates = devices.filter(
    (device) =>
      device.kind === 'device' && (device.appleOs === 'ios' || device.appleOs === 'ipados'),
  );
  if (candidates.length === 0 || !(await recordingTransportsAreLocal())) return new Set();
  const serials = await readUsbSerialNumbers();
  return new Set(
    candidates
      .filter((device) => serials.has(device.id.replaceAll('-', '').toUpperCase()))
      .map((device) => device.id),
  );
}

const USB_SERIAL_NUMBER_LINE = /"USB Serial Number" = "([^"]*)"/g;

/**
 * The USB serial numbers in the IORegistry, upper case. An iPhone or iPad gives its UDID without
 * dashes as its USB serial number. A registry that cannot be read shows no cable. The CoreDevice
 * transport type is not used: it names the transport of the CoreDevice tunnel, which moves to the
 * network for about two seconds each time a USB capture session closes.
 */
async function readUsbSerialNumbers(): Promise<ReadonlySet<string>> {
  const { runCmd } = await import('@agent-device/host-kit/command');
  let result;
  try {
    result = await runCmd(
      '/usr/sbin/ioreg',
      ['-p', 'IOUSB', '-l', '-w0', '-r', '-c', 'IOUSBHostDevice'],
      {
        allowFailure: true,
        timeoutMs: IOREG_TIMEOUT_MS,
      },
    );
  } catch {
    return new Set();
  }
  if (result.exitCode !== 0) return new Set();
  return new Set(
    [...result.stdout.matchAll(USB_SERIAL_NUMBER_LINE)].map((match) => match[1]!.toUpperCase()),
  );
}

/** USB capture replaces the runner recorder, so both recording transports must be this host's own. */
async function recordingTransportsAreLocal(): Promise<boolean> {
  const [
    { resolveAppleSimulatorScreenRecordingTransport },
    { resolveAppleRunnerScreenRecordingTransport },
  ] = await Promise.all([
    import('./platform-runtime-screen-recording-apple-transport.ts'),
    import('./platform-runtime-screen-recording-apple-runner-transport.ts'),
  ]);
  return (
    resolveAppleSimulatorScreenRecordingTransport().mode === 'local' &&
    resolveAppleRunnerScreenRecordingTransport().authority === 'local-lease'
  );
}

/** Maps a helper that exited before its first frame to what its exit code means. */
export function usbCaptureStartError(outcome: AppleHostRecorderExit): Error {
  if (outcome.kind === 'failed') {
    return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  const { result } = outcome;
  const meaning = result.exitCode === null ? undefined : EXIT_MEANINGS[result.exitCode];
  if (meaning && 'fallbackReason' in meaning) {
    return new UsbCaptureUnavailable(meaning.fallbackReason, meaning.message);
  }
  if (meaning) {
    return new AppError(
      'COMMAND_FAILED',
      meaning.message,
      execFailureDetails(result, {
        reason: meaning.reason,
        retriable: meaning.retriable,
        hint: meaning.hint,
      }),
    );
  }
  const stderr = result.stderr.trim();
  return new AppError(
    'COMMAND_FAILED',
    `${LABEL} exited with code ${result.exitCode}${stderr ? `: ${stderr}` : ''}`,
    execFailureDetails(result),
  );
}
