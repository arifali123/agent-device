import { isApplePlatform, type DeviceInfo } from '@agent-device/kernel/device';
import type { ReasonTable } from '@agent-device/kernel/errors';
import {
  PLATFORM_RUNTIME_REASONS,
  unavailableFact,
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
} from './platform-runtime.ts';

/**
 * The daemon route that streams one device live: `GET /streams/<deviceId>.avcc`. The body is the
 * stream's records, unchanged, as `application/octet-stream`.
 */
const DEVICE_STREAM_HTTP_PREFIX = '/streams/';
const DEVICE_STREAM_HTTP_SUFFIX = '.avcc';

export function deviceStreamHttpPath(deviceId: string): string {
  return `${DEVICE_STREAM_HTTP_PREFIX}${encodeURIComponent(deviceId)}${DEVICE_STREAM_HTTP_SUFFIX}`;
}

/**
 * The device id a stream route path names. `undefined` for a path outside the route, and `''` for a
 * path inside it that names no device.
 */
export function readDeviceStreamHttpPath(pathname: string): string | undefined {
  if (!pathname.startsWith(DEVICE_STREAM_HTTP_PREFIX)) return undefined;
  const rest = pathname.slice(DEVICE_STREAM_HTTP_PREFIX.length);
  if (!rest.endsWith(DEVICE_STREAM_HTTP_SUFFIX) || rest.includes('/')) return '';
  try {
    return decodeURIComponent(rest.slice(0, -DEVICE_STREAM_HTTP_SUFFIX.length));
  } catch {
    return '';
  }
}

/**
 * The record tags of a device stream. Each record is a big-endian u32 length that counts the tag and
 * the payload, a u8 tag, and the payload. A reader skips a tag it does not know. Tags 4 and 7 are
 * left free because other stream clients already use them.
 */
export const DEVICE_STREAM_RECORD_TAGS = {
  /** The raw `avcC` record of the format description that the frames after it use. */
  description: 1,
  /** An IDR frame: length-prefixed NAL units, not Annex B. */
  keyframe: 2,
  /** A frame that depends on the frames before it, in the same encoding. */
  deltaFrame: 3,
  /** The size and orientation of the frames after the next description, as UTF-8 JSON. */
  format: 8,
} as const;

/** The payload of a format record. */
export type DeviceStreamFormat = Readonly<{
  width: number;
  height: number;
  orientation: 'portrait' | 'landscape';
}>;

/** The runtime operation that admits a live stream of the bound device. */
export type ScreenStreamRuntimeOperations = Readonly<{
  /**
   * Proves the bound device can stream now: a physical iPhone or iPad on a USB cable of the
   * daemon's Mac. Opens no capture source. Refuses with
   * {@link DEVICE_STREAM_REASONS.notOnUsbCable} otherwise.
   */
  prepareScreenStream(): Promise<void>;
}>;

/** Why the daemon refuses to stream a device. */
export const DEVICE_STREAM_REASONS = {
  // The physical iPhone or iPad is not on a USB cable of the daemon's Mac, or its recording transports are not the daemon host's own.
  notOnUsbCable: { reason: 'stream_device_not_on_usb_cable' },
  // The caller's tenant holds no active lease on the device.
  deviceNotLeased: { reason: 'stream_device_not_leased' },
} as const satisfies ReasonTable<'stream'>;

/**
 * The `prepareScreenStream` fact of an owner that admits streaming for every device it can stream:
 * available for a physical iPhone or iPad, refused for any other target.
 */
export function screenStreamFact(
  device: Pick<DeviceInfo, 'platform' | 'appleOs' | 'kind'>,
): RuntimeOperationFact {
  return deviceStreamTargetRefusal(device) ?? Object.freeze({ available: true } as const);
}

const STREAM_TARGET_HINT =
  "Only a physical iPhone or iPad on a USB cable of the daemon's Mac can stream.";

/**
 * Why `device` can never stream, or `undefined` for a physical iPhone or iPad. Whether it is on a USB
 * cable now is a separate, live check.
 */
export function deviceStreamTargetRefusal(
  device: Pick<DeviceInfo, 'platform' | 'appleOs' | 'kind'>,
): RuntimeOperationUnavailability | undefined {
  if (
    !isApplePlatform(device.platform) ||
    (device.appleOs !== 'ios' && device.appleOs !== 'ipados')
  ) {
    return unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedPlatformLeaf.reason,
      STREAM_TARGET_HINT,
    );
  }
  if (device.kind !== 'device') {
    return unavailableFact(
      PLATFORM_RUNTIME_REASONS.unsupportedDeviceKind.reason,
      STREAM_TARGET_HINT,
    );
  }
  return undefined;
}
