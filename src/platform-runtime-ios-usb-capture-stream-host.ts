import type { IosUsbCaptureStreamHost } from '@agent-device/contracts/screen-recording-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { HostEnvironment } from '@agent-device/kernel/source-value';

/**
 * Root composition of the daemon's live USB capture stream. Only a macOS host has USB screen-capture
 * sources, so any other host composes none and the daemon serves no stream route.
 */
export function createIosUsbCaptureStreamHost(
  host: HostEnvironment,
): IosUsbCaptureStreamHost | undefined {
  if (process.platform !== 'darwin') return undefined;
  return Object.freeze({
    streamable: selectUsbStreamableDevices,
    start: async (device, signal) => {
      const { startAppleUsbCaptureStream } =
        await import('./platform-runtime-screen-recording-apple-usb-capture-host.ts');
      return await startAppleUsbCaptureStream(host, device, {}, signal);
    },
  });
}

/** The ids of the devices that can stream now. None on a host that is not macOS. */
export async function selectUsbStreamableDevices(
  devices: readonly DeviceInfo[],
): Promise<ReadonlySet<string>> {
  if (process.platform !== 'darwin') return new Set();
  const { selectUsbCaptureDevices } =
    await import('./platform-runtime-screen-recording-apple-usb-capture-host.ts');
  return await selectUsbCaptureDevices(devices);
}
