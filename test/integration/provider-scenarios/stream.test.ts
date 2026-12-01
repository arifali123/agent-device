import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { assertRpcError } from './assertions.ts';
import {
  PROVIDER_SCENARIO_ANDROID,
  PROVIDER_SCENARIO_IOS_DEVICE,
  PROVIDER_SCENARIO_IOS_SIMULATOR,
} from './fixtures.ts';
import { createProviderScenarioHarness, withProviderScenarioResource } from './harness.ts';

const devices = [
  PROVIDER_SCENARIO_ANDROID,
  PROVIDER_SCENARIO_IOS_SIMULATOR,
  PROVIDER_SCENARIO_IOS_DEVICE,
];

/** The `details` of the refusal the daemon answers `stream` with for `device`. */
async function streamRefusal(device: DeviceInfo): Promise<Record<string, unknown>> {
  return await withProviderScenarioResource(
    async () =>
      await createProviderScenarioHarness({ deviceInventoryProvider: async () => devices }),
    async (daemon) => {
      const response = await daemon.callCommand(
        'stream',
        [],
        device.platform === 'android'
          ? { platform: 'android', serial: device.id }
          : { platform: 'ios', udid: device.id },
      );
      return assertRpcError(response, 500, 'UNSUPPORTED_OPERATION', /stream|USB cable/)
        .details as Record<string, unknown>;
    },
  );
}

test('Provider-backed integration stream refuses a simulator and an Android emulator by their runtime facts', async () => {
  assert.equal(
    (await streamRefusal(PROVIDER_SCENARIO_IOS_SIMULATOR)).reason,
    'unsupported-device-kind',
  );
  assert.equal(
    (await streamRefusal(PROVIDER_SCENARIO_ANDROID)).reason,
    'unsupported-platform-leaf',
  );
}, 30_000);

test('Provider-backed integration stream refuses a physical iPhone that is not on a USB cable of this host', async () => {
  assert.equal(
    (await streamRefusal(PROVIDER_SCENARIO_IOS_DEVICE)).reason,
    'stream_device_not_on_usb_cable',
  );
}, 30_000);
