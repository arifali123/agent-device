import { execFailureDetails } from '@agent-device/host-kit/command';
import { AppError, type ReasonTable } from '@agent-device/kernel/errors';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { ScreenRecordingBackgroundProcess } from '@agent-device/contracts/screen-recording-runtime-host';
import {
  startAppleHostRecorder,
  type AppleHostRecorderExit,
} from './platform-runtime-screen-recording-apple-simulator-host.ts';

const LABEL = 'iOS USB screen capture';
const DEVICE_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 10_000;
// A helper holds the host-wide start lock for at most its own device and first-frame timeouts.
const START_LOCK_TIMEOUT_MS = DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
// The helper reports its own lock, device and first-frame timeouts; this only bounds a helper that hangs.
const READY_TIMEOUT_MS = START_LOCK_TIMEOUT_MS + DEVICE_TIMEOUT_MS + FIRST_FRAME_TIMEOUT_MS + 5_000;
const COMPILE_TIMEOUT_MS = 180_000;

/** Why the USB screen-capture recorder of a physical iOS device refuses to start. */
const IOS_USB_CAPTURE_REASONS = {
  // No USB screen-capture source with the device name appeared on the host.
  deviceNotFound: { reason: 'ios_usb_capture_device_not_found' },
  // Two connected devices expose a USB screen-capture source with the same name.
  deviceAmbiguous: { reason: 'ios_usb_capture_device_ambiguous' },
  // The capture source opened but sent no frame before the first-frame timeout.
  noFrames: { reason: 'ios_usb_capture_no_frames' },
  // macOS camera access is denied for the app that launched the daemon.
  permissionDenied: { reason: 'ios_usb_capture_permission_denied' },
  // Another recording on this host held the USB capture start lock for the whole lock timeout.
  startBusy: { reason: 'ios_usb_capture_start_busy' },
} as const satisfies ReasonTable<'record'>;

const EXIT_REASONS: Readonly<
  Record<number, Readonly<{ reason: string; message: string; hint: string; retriable: boolean }>>
> = {
  3: {
    reason: IOS_USB_CAPTURE_REASONS.deviceNotFound.reason,
    message: 'No USB screen-capture source for this device appeared on the host',
    hint: 'Connect the device to this Mac with a USB cable, unlock it, and trust this computer. Right after pairing, the capture source can take up to a minute to appear; then retry record start.',
    retriable: true,
  },
  4: {
    reason: IOS_USB_CAPTURE_REASONS.deviceAmbiguous.reason,
    message: 'More than one connected device exposes a USB screen-capture source with this name',
    hint: 'Give each connected device a unique name in Settings > General > About > Name, then retry record start.',
    retriable: false,
  },
  5: {
    reason: IOS_USB_CAPTURE_REASONS.noFrames.reason,
    message: 'The USB screen-capture source sent no frame',
    hint: 'Wake and unlock the device; it sends no frames while its screen is off. Set Auto-Lock to Never on a device that stays connected.',
    retriable: true,
  },
  6: {
    reason: IOS_USB_CAPTURE_REASONS.permissionDenied.reason,
    message: 'macOS camera access is denied, so the USB screen-capture source cannot be opened',
    hint: 'Allow camera access for the app that runs agent-device in System Settings > Privacy & Security > Camera, restart the daemon, and retry.',
    retriable: false,
  },
  9: {
    reason: IOS_USB_CAPTURE_REASONS.startBusy.reason,
    message:
      'Another recording on this host did not finish starting its USB screen capture in time',
    hint: 'USB screen-capture recordings on one Mac start one at a time. Retry record start after the other recording has started or failed.',
    retriable: true,
  },
};

export async function startAppleUsbCaptureRecording(
  host: HostEnvironment,
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
): Promise<ScreenRecordingBackgroundProcess> {
  const executablePath = await compileUsbCaptureHelper(host, signal);
  const { startSwiftHelper } = await import('@agent-device/host-swift/swift-cache');
  return await startAppleHostRecorder(
    {
      label: LABEL,
      readyTimeoutMs: READY_TIMEOUT_MS,
      start: () =>
        startSwiftHelper(
          host,
          executablePath,
          [
            '--device-name',
            device.name,
            '--output',
            outputPath,
            '--device-timeout-ms',
            String(DEVICE_TIMEOUT_MS),
            '--first-frame-timeout-ms',
            String(FIRST_FRAME_TIMEOUT_MS),
            '--start-lock-timeout-ms',
            String(START_LOCK_TIMEOUT_MS),
          ],
          { allowFailure: true },
        ),
      startError: usbCaptureStartError,
    },
    outputPath,
    signal,
  );
}

async function compileUsbCaptureHelper(
  host: HostEnvironment,
  signal?: AbortSignal,
): Promise<string> {
  const [{ compileSwiftSources }, { IOS_USB_CAPTURE_SOURCES }] = await Promise.all([
    import('@agent-device/host-swift/swift-cache'),
    import('@agent-device/host-swift/recording-swift-sources'),
  ]);
  return await compileSwiftSources({
    host,
    cacheName: 'ios-usb-capture',
    sources: IOS_USB_CAPTURE_SOURCES,
    timeoutMs: COMPILE_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
}

function usbCaptureStartError(outcome: AppleHostRecorderExit): Error {
  if (outcome.kind === 'failed') {
    return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  const { result } = outcome;
  const known = result.exitCode === null ? undefined : EXIT_REASONS[result.exitCode];
  if (known) {
    return new AppError(
      'COMMAND_FAILED',
      known.message,
      execFailureDetails(result, {
        reason: known.reason,
        retriable: known.retriable,
        hint: known.hint,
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
