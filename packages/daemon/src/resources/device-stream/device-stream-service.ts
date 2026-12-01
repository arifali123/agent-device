// Which device a stream viewer may watch, and the one capture each streamed device runs.
import {
  DEVICE_STREAM_REASONS,
  deviceStreamTargetRefusal,
} from '@agent-device/contracts/device-stream';
import { leaseDeviceKey } from '@agent-device/contracts/lease-scope';
import type { ComposedDeviceInventoryGateways } from '@agent-device/contracts/platform-module';
import type {
  OwnedProcessRecord,
  OwnedProcessRecordWriter,
  PlatformRequestScope,
} from '@agent-device/contracts/platform-runtime-host';
import type { IosUsbCaptureStreamHost } from '@agent-device/contracts/screen-recording-runtime-host';
import {
  listLocalDeviceInventory,
  withDeviceInventoryContext,
} from '@agent-device/device-selection/device-inventory-context';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import { publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError, errorMessage } from '@agent-device/kernel/errors';
import type { LeaseRegistry } from '../lease-registry.ts';
import {
  DeviceStreamCaptures,
  type DeviceStreamCaptureOptions,
  type DeviceStreamSource,
  type DeviceStreamViewer,
} from './device-stream-captures.ts';

/** The purpose of a stream helper's process record, which the startup reaper stops. */
export const DEVICE_STREAM_PROCESS_PURPOSE = 'ios-usb-capture-stream';

const DEFAULT_CAPTURE_OPTIONS: DeviceStreamCaptureOptions = {
  // Long enough that a viewer that reconnects skips the ~5 s reopen delay after a capture closes.
  graceMs: 10_000,
  // About 3 s of stream at the helper's default 2.5 Mbps.
  viewerQueueBytes: 1024 * 1024,
};

export type DeviceStreamService = Readonly<{
  /**
   * Adds a viewer of the device `deviceId`, starting its capture when none runs. Watching takes no
   * device claim or lease. A tenant may watch only a device in one of its active leases.
   */
  open(params: Readonly<{ deviceId: string; tenantId?: string }>): Promise<DeviceStreamViewer>;
  /** The viewers of every capture, including those that wait for a start. */
  viewerCount(): number;
  /** Stops every capture and ends every viewer. */
  stopAll(): Promise<void>;
}>;

export function createDeviceStreamService(params: {
  host: IosUsbCaptureStreamHost;
  /** The inventory the daemon policy allows. */
  deviceInventoryGateways: ComposedDeviceInventoryGateways;
  leaseRegistry?: LeaseRegistry;
  ownedProcessRecords: OwnedProcessRecordWriter;
  captureOptions?: DeviceStreamCaptureOptions;
}): DeviceStreamService {
  const { host, leaseRegistry } = params;
  const captures = new DeviceStreamCaptures(params.captureOptions ?? DEFAULT_CAPTURE_OPTIONS);
  // The device of each running capture, so a viewer that joins skips the inventory read.
  const streamedDevices = new Map<string, DeviceInfo>();
  const processes = createStreamProcessRecords(params.ownedProcessRecords);
  const lifetime = new AbortController();
  const requestScope: PlatformRequestScope = Object.freeze({
    signal: lifetime.signal,
    diagnostics: Object.freeze({ emit: emitDiagnostic }),
    progress: Object.freeze({ report: () => {} }),
  });

  const startSource = async (device: DeviceInfo): Promise<DeviceStreamSource> => {
    const started = await host.start(device, lifetime.signal);
    if (started.status === 'unavailable') {
      throw new AppError('COMMAND_FAILED', started.message, { reason: started.reason });
    }
    const { stream } = started;
    const records = processes.add(stream.markers);
    streamedDevices.set(device.id, device);
    return {
      records: stream.records,
      format: () => stream.format(),
      stop: async () => {
        try {
          await stream.stop();
        } finally {
          if (streamedDevices.get(device.id) === device) streamedDevices.delete(device.id);
          processes.remove(records);
        }
      },
    };
  };

  const open: DeviceStreamService['open'] = async ({ deviceId, tenantId }) =>
    await withDeviceInventoryContext(
      { ...params.deviceInventoryGateways, requestScope },
      async () => {
        const running = streamedDevices.get(deviceId);
        const device = running ?? (await resolveLocalDevice(deviceId));
        assertTenantLeasesDevice(leaseRegistry, tenantId, device);
        if (!running) await assertStreamable(host, device);
        // The start reads the inventory too, so it runs inside this context.
        return await captures.join(device.id, async () => await startSource(device));
      },
    );

  return Object.freeze({
    open,
    viewerCount: () => captures.viewerCount(),
    stopAll: async () => {
      lifetime.abort();
      await captures.stopAll();
    },
  });
}

async function resolveLocalDevice(deviceId: string): Promise<DeviceInfo> {
  const device = (await listLocalDeviceInventory({ udid: deviceId })).find(
    (candidate) => candidate.id === deviceId,
  );
  if (!device) {
    throw new AppError('DEVICE_NOT_FOUND', `No device of this daemon has the id ${deviceId}`);
  }
  return device;
}

function assertTenantLeasesDevice(
  leaseRegistry: LeaseRegistry | undefined,
  tenantId: string | undefined,
  device: DeviceInfo,
): void {
  if (tenantId === undefined) return;
  const deviceKey = leaseDeviceKey({
    platform: publicPlatformString(device),
    target: device.target,
    id: device.id,
  });
  const leased = leaseRegistry
    ?.listActiveLeases()
    .some((lease) => lease.tenantId === tenantId && lease.deviceKey === deviceKey);
  if (leased) return;
  throw new AppError('UNAUTHORIZED', 'The tenant holds no active lease on this device', {
    reason: DEVICE_STREAM_REASONS.deviceNotLeased.reason,
    hint: 'Stream a device of an active lease of this tenant, or allocate a lease on this device first.',
  });
}

async function assertStreamable(host: IosUsbCaptureStreamHost, device: DeviceInfo): Promise<void> {
  const refusal = deviceStreamTargetRefusal(device);
  if (refusal) {
    throw new AppError('UNSUPPORTED_OPERATION', `${device.name} cannot stream`, {
      reason: refusal.reason,
      hint: refusal.hint,
    });
  }
  if ((await host.streamable([device])).has(device.id)) return;
  throw new AppError(
    'UNSUPPORTED_OPERATION',
    `${device.name} is not on a USB cable of this Mac, or its recording transports are not this host's own`,
    {
      reason: DEVICE_STREAM_REASONS.notOnUsbCable.reason,
      hint: 'Connect the device to the Mac that runs the daemon with a USB cable, then retry.',
    },
  );
}

/**
 * The process records of every live stream helper, in their own scope so another daemon-scope
 * writer never drops them. A failed write costs only the crash recovery of that helper.
 */
function createStreamProcessRecords(writer: OwnedProcessRecordWriter) {
  const live = new Set<OwnedProcessRecord>();
  const publish = () => {
    try {
      writer.replace({ kind: 'device-streams' }, [...live]);
    } catch (error) {
      emitDiagnostic({
        level: 'warn',
        phase: 'device_stream_process_record_failed',
        data: { error: errorMessage(error) },
      });
    }
  };
  return {
    add(markers: readonly Readonly<Omit<OwnedProcessRecord, 'purpose'>>[]) {
      const records = markers.map((marker): OwnedProcessRecord => ({
        ...marker,
        purpose: DEVICE_STREAM_PROCESS_PURPOSE,
      }));
      for (const record of records) live.add(record);
      if (records.length > 0) publish();
      return records;
    },
    remove(records: readonly OwnedProcessRecord[]) {
      for (const record of records) live.delete(record);
      if (records.length > 0) publish();
    },
  };
}
