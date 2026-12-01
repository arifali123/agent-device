import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceStreamFormat } from '@agent-device/contracts/device-stream';
import {
  DeviceStreamCaptures,
  type DeviceStreamSource,
  type DeviceStreamViewer,
} from './device-stream-captures.ts';

// The `avcC` record a cabled iPhone 15 Pro streamed in portrait: High profile, 590x1280.
const PORTRAIT_AVCC = Buffer.from(
  '0164001fffe1000b2764001fac5680940a1eb401000428ee3cb0fdf8f800',
  'hex',
);
// An `avcC` with no parameter set this reader parses, so the helper's own report names its size.
const OPAQUE_AVCC = Buffer.from('01640020ffe00000', 'hex');

function record(tag: number, payload: Uint8Array | string): Uint8Array {
  const body = typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(payload);
  const bytes = Buffer.alloc(5 + body.length);
  bytes.writeUInt32BE(1 + body.length, 0);
  bytes[4] = tag;
  body.copy(bytes, 5);
  return new Uint8Array(bytes);
}

const description = (avcc: Uint8Array = PORTRAIT_AVCC) => record(1, avcc);
const keyframe = (name: string) => record(2, name);
const delta = (name: string) => record(3, name);
// The format record the wire defines: tag 8 and the format as UTF-8 JSON, keys in this order.
const formatRecord = (format: DeviceStreamFormat) =>
  record(
    8,
    JSON.stringify({ width: format.width, height: format.height, orientation: format.orientation }),
  );
const PORTRAIT: DeviceStreamFormat = { width: 590, height: 1280, orientation: 'portrait' };

/** A helper that the test feeds stdout chunks to, and that ends when the test says so. */
function fakeHelper(options: { reportedFormat?: DeviceStreamFormat } = {}) {
  const chunks: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const stop = vi.fn(async () => {
    ended = true;
    wake?.();
  });
  const source: DeviceStreamSource = {
    records: (async function* () {
      while (true) {
        const next = chunks.shift();
        if (next) {
          yield next;
        } else if (ended) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    })(),
    format: () => options.reportedFormat,
    stop,
  };
  return {
    source,
    stop,
    write(...records: Uint8Array[]) {
      chunks.push(...records);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
  };
}

/** Reads a viewer in the background, keeping what it received. */
function collect(viewer: DeviceStreamViewer) {
  const received: Uint8Array[] = [];
  const done = (async () => {
    for await (const bytes of viewer.records) received.push(bytes);
  })();
  return { received, done };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const options = { graceMs: 10_000, viewerQueueBytes: 1024 };

afterEach(() => {
  vi.useRealTimers();
});

describe('DeviceStreamCaptures', () => {
  it('sends a format record with the size its description declares before that description', async () => {
    const helper = fakeHelper();
    const captures = new DeviceStreamCaptures(options);
    const viewer = collect(await captures.join('phone', async () => helper.source));
    // A description split across two stdout chunks is still one record.
    const first = description();
    helper.write(first.subarray(0, 7), first.subarray(7), keyframe('k1'), delta('d1'));
    await settle();
    expect(viewer.received).toEqual([formatRecord(PORTRAIT), first, keyframe('k1'), delta('d1')]);
    expect(JSON.parse(Buffer.from(viewer.received[0]!.subarray(5)).toString('utf8'))).toEqual({
      width: 590,
      height: 1280,
      orientation: 'portrait',
    });
    await captures.stopAll();
  });

  it('takes the helper report for a description whose size it cannot read, as on rotation', async () => {
    const landscape: DeviceStreamFormat = { width: 1280, height: 590, orientation: 'landscape' };
    const helper = fakeHelper({ reportedFormat: landscape });
    const captures = new DeviceStreamCaptures(options);
    const viewer = collect(await captures.join('phone', async () => helper.source));
    helper.write(description(), keyframe('k1'), description(OPAQUE_AVCC), keyframe('k2'));
    await settle();
    expect(viewer.received).toEqual([
      formatRecord(PORTRAIT),
      description(),
      keyframe('k1'),
      formatRecord(landscape),
      description(OPAQUE_AVCC),
      keyframe('k2'),
    ]);
    await captures.stopAll();
  });

  it('starts one capture per device and gives a joining viewer the latest keyframe and the frames since', async () => {
    const helper = fakeHelper();
    const start = vi.fn(async () => helper.source);
    const captures = new DeviceStreamCaptures(options);
    const first = collect(await captures.join('phone', start));
    helper.write(description(), keyframe('k1'), delta('d1'), keyframe('k2'), delta('d2'));
    await settle();

    const second = collect(await captures.join('phone', start));
    await settle();
    expect(second.received).toEqual([
      formatRecord(PORTRAIT),
      description(),
      keyframe('k2'),
      delta('d2'),
    ]);

    helper.write(delta('d3'));
    await settle();
    expect(second.received.at(-1)).toEqual(delta('d3'));
    expect(first.received.at(-1)).toEqual(delta('d3'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(captures.viewerCount()).toBe(2);
    await captures.stopAll();
  });

  it('drops frames of a viewer that stops reading up to the next keyframe, and never the other viewer', async () => {
    const helper = fakeHelper();
    const captures = new DeviceStreamCaptures(options);
    const reader = collect(await captures.join('phone', async () => helper.source));
    const stalled = await captures.join('phone', async () => helper.source);
    const frame = (name: string) => delta(name.padEnd(300, '.'));
    helper.write(description(), keyframe('k1'));
    for (let i = 0; i < 8; i += 1) helper.write(frame(`d${i}`));
    await settle();
    // The reader got every record while the stalled viewer held past its bound.
    expect(reader.received).toHaveLength(2 + 1 + 8);

    helper.write(frame('after-overflow'), keyframe('k2'), delta('d9'));
    await settle();
    const late = collect(stalled);
    await settle();
    // What the stalled viewer kept ends at its bound; it resumes with the header and the keyframe.
    const tail = late.received.slice(-4);
    expect(tail).toEqual([formatRecord(PORTRAIT), description(), keyframe('k2'), delta('d9')]);
    expect(late.received).not.toContainEqual(frame('after-overflow'));
    expect(reader.received.at(-1)).toEqual(delta('d9'));
    await captures.stopAll();
  });

  it('keeps the capture through the grace period and stops it once that passes with no viewer', async () => {
    vi.useFakeTimers();
    const helper = fakeHelper();
    const start = vi.fn(async () => helper.source);
    const captures = new DeviceStreamCaptures(options);
    const first = await captures.join('phone', start);
    first.leave();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(helper.stop).not.toHaveBeenCalled();

    // A viewer that reconnects within the grace period finds the same capture.
    const again = await captures.join('phone', start);
    expect(start).toHaveBeenCalledTimes(1);
    again.leave();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(helper.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.stop).toHaveBeenCalledTimes(1);

    const next = fakeHelper();
    await captures.join('phone', async () => next.source);
    expect(captures.viewerCount()).toBe(1);
    await captures.stopAll();
    expect(next.stop).toHaveBeenCalledTimes(1);
  });

  it('ends every viewer when the helper exits, and starts a new capture for the next viewer', async () => {
    const helper = fakeHelper();
    const captures = new DeviceStreamCaptures(options);
    const first = await captures.join('phone', async () => helper.source);
    const second = await captures.join('phone', async () => helper.source);
    const firstRead = collect(first);
    const secondRead = collect(second);
    helper.write(description(), keyframe('k1'));
    await settle();
    helper.end();
    await Promise.all([firstRead.done, secondRead.done]);
    expect(first.ended.aborted).toBe(true);
    expect(second.ended.aborted).toBe(true);
    // The tag-7 end record is never sent: the response just ends.
    expect(firstRead.received.map((bytes) => bytes[4])).toEqual([8, 1, 2]);
    expect(helper.stop).toHaveBeenCalledTimes(1);
    expect(captures.viewerCount()).toBe(0);

    const restart = vi.fn(async () => fakeHelper().source);
    await captures.join('phone', restart);
    expect(restart).toHaveBeenCalledTimes(1);
    await captures.stopAll();
  });

  it('rejects every viewer waiting on a start that fails, and retries on the next viewer', async () => {
    const captures = new DeviceStreamCaptures(options);
    const failure = new Error('ios_usb_capture_no_frames');
    let fail: (error: Error) => void = () => {};
    const failing = vi.fn(
      () =>
        new Promise<DeviceStreamSource>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const waiting = [captures.join('phone', failing), captures.join('phone', failing)];
    fail(failure);
    await expect(Promise.all(waiting)).rejects.toBe(failure);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(captures.viewerCount()).toBe(0);

    const helper = fakeHelper();
    await expect(captures.join('phone', async () => helper.source)).resolves.toBeDefined();
    await captures.stopAll();
  });

  it('ends a capture whose stdout holds a record length out of range', async () => {
    const helper = fakeHelper();
    const captures = new DeviceStreamCaptures(options);
    const viewer = collect(await captures.join('phone', async () => helper.source));
    helper.write(Uint8Array.from([0, 0, 0, 0, 1]));
    await viewer.done;
    expect(helper.stop).toHaveBeenCalledTimes(1);
  });
});

describe('format record', () => {
  it('writes tag 8 and the format as UTF-8 JSON behind a length that counts the tag', async () => {
    const helper = fakeHelper();
    const captures = new DeviceStreamCaptures(options);
    const viewer = collect(await captures.join('phone', async () => helper.source));
    helper.write(description(), keyframe('k1'));
    await settle();
    const bytes = Buffer.from(viewer.received[0]!);
    const json = '{"width":590,"height":1280,"orientation":"portrait"}';
    expect(bytes.readUInt32BE(0)).toBe(1 + json.length);
    expect(bytes[4]).toBe(8);
    expect(bytes.subarray(5).toString('utf8')).toBe(json);
    await captures.stopAll();
  });
});
