import { describe, expect, it } from 'vitest';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  deviceStreamHttpPath,
  readDeviceStreamHttpPath,
  screenStreamFact,
} from './device-stream.ts';

type Target = Pick<DeviceInfo, 'platform' | 'appleOs' | 'kind'>;

describe('screenStreamFact', () => {
  it.each([
    ['an iPhone', { platform: 'apple', appleOs: 'ios', kind: 'device' }],
    ['an iPad', { platform: 'apple', appleOs: 'ipados', kind: 'device' }],
  ] satisfies [string, Target][])('admits %s', (_name, target) => {
    expect(screenStreamFact(target)).toEqual({ available: true });
  });

  it.each([
    ['an iOS simulator', { platform: 'apple', appleOs: 'ios', kind: 'simulator' }],
    ['a tvOS simulator', { platform: 'apple', appleOs: 'tvos', kind: 'simulator' }],
    ['the macOS host', { platform: 'apple', appleOs: 'macos', kind: 'device' }],
    ['an Android emulator', { platform: 'android', kind: 'emulator' }],
    ['a web target', { platform: 'web', kind: 'device' }],
    ['a Linux desktop', { platform: 'linux', kind: 'device' }],
  ] satisfies [string, Target][])('refuses %s with a typed unsupported reason', (_name, target) => {
    const fact = screenStreamFact(target);
    expect(fact.available).toBe(false);
    expect(fact.available ? undefined : fact.reason).toBe(
      target.kind === 'simulator' && target.appleOs === 'ios'
        ? 'unsupported-device-kind'
        : 'unsupported-platform-leaf',
    );
  });
});

describe('device stream route path', () => {
  it('reads back the device id it encodes', () => {
    const id = '00008130-001824261190001C';
    expect(deviceStreamHttpPath(id)).toBe(`/streams/${id}.avcc`);
    expect(readDeviceStreamHttpPath(deviceStreamHttpPath('a b/c'))).toBe('a b/c');
  });

  it('names no device for a path inside the route without one, and ignores other paths', () => {
    expect(readDeviceStreamHttpPath('/streams/x')).toBe('');
    expect(readDeviceStreamHttpPath('/streams/a/b.avcc')).toBe('');
    expect(readDeviceStreamHttpPath('/artifacts/x')).toBeUndefined();
  });
});
