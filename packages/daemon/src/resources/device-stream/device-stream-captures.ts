// The live captures of this daemon: one per device, shared by every viewer of that device.
import {
  DEVICE_STREAM_RECORD_TAGS,
  type DeviceStreamFormat,
} from '@agent-device/contracts/device-stream';
import { avccDisplaySize } from './avcc-display-size.ts';

/** One running capture helper, as the shared capture reads it. */
export type DeviceStreamSource = Readonly<{
  /** The helper's records as its stdout delivers them, in chunks that need not end on a record. */
  records: AsyncIterable<Uint8Array>;
  /** The helper's own format report. Used only for a description whose size this reader cannot parse. */
  format(): DeviceStreamFormat | undefined;
  /** Stops the helper and settles once it exited. Called exactly once per source. */
  stop(): Promise<void>;
}>;

export type DeviceStreamCaptureOptions = Readonly<{
  /** How long a capture outlives its last viewer, so a viewer that reconnects finds it running. */
  graceMs: number;
  /** The bytes one viewer may hold queued. A viewer past it loses frames up to the next keyframe. */
  viewerQueueBytes: number;
}>;

export type DeviceStreamViewer = Readonly<{
  /**
   * Whole records in order. A viewer that joins a running capture first receives the current format
   * and description, the latest keyframe and the frames since it. Ends when the capture ends or the
   * viewer leaves.
   */
  records: AsyncIterable<Uint8Array>;
  /** Aborts when the capture ends, so a writer that waits for its consumer stops waiting. */
  ended: AbortSignal;
  /** Detaches this viewer only. */
  leave(): void;
}>;

// A record larger than this is not a stream record, so the capture ends rather than buffer it.
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
// The frames since the latest keyframe that a joining viewer receives. Past this the join state
// waits for the next keyframe, and a viewer that joins meanwhile starts there.
const MAX_JOIN_FRAMES_BYTES = 16 * 1024 * 1024;

/**
 * At most one capture per device key. The first viewer starts it; it stops `graceMs` after its last
 * viewer leaves, and ends every viewer when its helper exits. A capture never waits for a viewer.
 */
export class DeviceStreamCaptures {
  private readonly captures = new Map<string, SharedCapture>();
  private readonly options: DeviceStreamCaptureOptions;

  constructor(options: DeviceStreamCaptureOptions) {
    this.options = options;
  }

  /**
   * Adds a viewer of `key`, and starts its capture through `start` when none runs. A start that
   * fails rejects every viewer that waits for it with the start's error.
   */
  async join(key: string, start: () => Promise<DeviceStreamSource>): Promise<DeviceStreamViewer> {
    let capture = this.captures.get(key);
    if (!capture) {
      const created = new SharedCapture(this.options, start, () => {
        if (this.captures.get(key) === created) this.captures.delete(key);
      });
      this.captures.set(key, created);
      capture = created;
    }
    return await capture.join();
  }

  /** The viewers of every capture, including those that wait for a start. */
  viewerCount(): number {
    let count = 0;
    for (const capture of this.captures.values()) count += capture.viewerCount();
    return count;
  }

  /** Stops every capture and ends every viewer. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.captures.values()].map(async (capture) => await capture.stop()));
  }
}

type StreamRecord = Readonly<{ tag: number; bytes: Uint8Array }>;

class SharedCapture {
  private readonly viewers = new Set<ViewerQueue>();
  private readonly options: DeviceStreamCaptureOptions;
  private readonly onClosed: () => void;
  private readonly started: Promise<DeviceStreamSource>;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private stopped: Promise<void> | undefined;
  // What a joining viewer receives: the latest format and description, and the frames since the
  // latest keyframe. `frames` is undefined until a keyframe follows the latest description.
  private formatRecord: Uint8Array | undefined;
  private descriptionRecord: Uint8Array | undefined;
  private frames: Uint8Array[] | undefined;
  private framesBytes = 0;

  constructor(
    options: DeviceStreamCaptureOptions,
    start: () => Promise<DeviceStreamSource>,
    onClosed: () => void,
  ) {
    this.options = options;
    this.onClosed = onClosed;
    this.started = start();
    this.started.then(
      (source) => {
        if (this.closed) void this.stopSource(source);
        else void this.pump(source);
      },
      () => this.close(),
    );
  }

  viewerCount(): number {
    return this.viewers.size;
  }

  async join(): Promise<DeviceStreamViewer> {
    this.cancelGrace();
    const viewer = new ViewerQueue(this.options.viewerQueueBytes, (left) => this.leave(left));
    this.viewers.add(viewer);
    try {
      await this.started;
    } catch (error) {
      this.viewers.delete(viewer);
      throw error;
    }
    if (this.closed) viewer.end();
    else if (this.formatRecord && this.descriptionRecord && this.frames) {
      viewer.join([this.formatRecord, this.descriptionRecord, ...this.frames]);
    }
    return viewer.handle();
  }

  async stop(): Promise<void> {
    this.close();
    await this.started.then(
      async (source) => await this.stopSource(source),
      () => undefined,
    );
  }

  private stopSource(source: DeviceStreamSource): Promise<void> {
    this.stopped ??= source.stop();
    return this.stopped;
  }

  private leave(viewer: ViewerQueue): void {
    if (!this.viewers.delete(viewer) || this.viewers.size > 0 || this.closed) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.viewers.size === 0) void this.stop();
    }, this.options.graceMs);
    this.graceTimer.unref?.();
  }

  private cancelGrace(): void {
    if (this.graceTimer === undefined) return;
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
  }

  /** Ends every viewer and frees the device key, so the next viewer starts a new capture. */
  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelGrace();
    this.onClosed();
    for (const viewer of this.viewers) viewer.end();
    this.viewers.clear();
  }

  private async pump(source: DeviceStreamSource): Promise<void> {
    try {
      for await (const record of splitStreamRecords(source.records)) {
        if (this.closed) break;
        this.distribute(record, source);
      }
    } catch {
      // A broken record stream ends the capture as a helper exit does.
    } finally {
      this.close();
      await this.stopSource(source);
    }
  }

  private distribute(record: StreamRecord, source: DeviceStreamSource): void {
    switch (record.tag) {
      case DEVICE_STREAM_RECORD_TAGS.description: {
        const format = describedFormat(record.bytes.subarray(5)) ?? source.format();
        this.formatRecord = format ? encodeDeviceStreamFormatRecord(format) : undefined;
        this.descriptionRecord = record.bytes;
        this.setFrames(undefined);
        if (this.formatRecord) this.broadcast(DEVICE_STREAM_RECORD_TAGS.format, this.formatRecord);
        break;
      }
      case DEVICE_STREAM_RECORD_TAGS.keyframe:
        this.setFrames([record.bytes]);
        break;
      case DEVICE_STREAM_RECORD_TAGS.deltaFrame:
        if (this.frames) {
          if (this.framesBytes + record.bytes.length > MAX_JOIN_FRAMES_BYTES) {
            this.setFrames(undefined);
          } else {
            this.frames.push(record.bytes);
            this.framesBytes += record.bytes.length;
          }
        }
        break;
    }
    this.broadcast(record.tag, record.bytes);
  }

  private setFrames(frames: Uint8Array[] | undefined): void {
    this.frames = frames;
    this.framesBytes = frames?.reduce((sum, bytes) => sum + bytes.length, 0) ?? 0;
  }

  private broadcast(tag: number, bytes: Uint8Array): void {
    for (const viewer of this.viewers) {
      viewer.offer(tag, bytes, () =>
        this.formatRecord && this.descriptionRecord
          ? [this.formatRecord, this.descriptionRecord]
          : undefined,
      );
    }
  }
}

/**
 * One viewer's bounded queue. It starts out of step and takes nothing until a keyframe, unless it
 * is primed with the join state. A viewer that goes past its bound drops what it holds and every
 * later record until a keyframe, and resumes with the current format and description before it, so
 * its decoder never sees a frame without the description it was encoded in.
 */
class ViewerQueue {
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private inStep = false;
  private done = false;
  private left = false;
  private wake: (() => void) | undefined;
  private readonly endedController = new AbortController();
  private readonly limit: number;
  private readonly onLeave: (viewer: ViewerQueue) => void;

  constructor(limit: number, onLeave: (viewer: ViewerQueue) => void) {
    this.limit = limit;
    this.onLeave = onLeave;
  }

  /** Starts a viewer at the join state, unless records it received since it was added did. */
  join(records: readonly Uint8Array[]): void {
    if (!this.inStep) this.prime(records);
  }

  private prime(records: readonly Uint8Array[]): void {
    this.inStep = true;
    for (const bytes of records) this.push(bytes);
  }

  offer(tag: number, bytes: Uint8Array, header: () => readonly Uint8Array[] | undefined): void {
    if (this.done) return;
    if (this.inStep && this.queuedBytes > 0 && this.queuedBytes + bytes.length > this.limit) {
      this.queue = [];
      this.queuedBytes = 0;
      this.inStep = false;
    }
    if (!this.inStep) {
      const resume = tag === DEVICE_STREAM_RECORD_TAGS.keyframe ? header() : undefined;
      if (!resume) return;
      this.prime(resume);
    }
    this.push(bytes);
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.endedController.abort();
    this.notify();
  }

  handle(): DeviceStreamViewer {
    return {
      records: this.iterate(),
      ended: this.endedController.signal,
      leave: () => this.leave(),
    };
  }

  private leave(): void {
    if (this.left) return;
    this.left = true;
    this.done = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.notify();
    this.onLeave(this);
  }

  private push(bytes: Uint8Array): void {
    this.queue.push(bytes);
    this.queuedBytes += bytes.length;
    this.notify();
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private async *iterate(): AsyncGenerator<Uint8Array> {
    try {
      while (true) {
        const next = this.queue.shift();
        if (next) {
          this.queuedBytes -= next.length;
          yield next;
        } else if (this.done) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
        }
      }
    } finally {
      this.leave();
    }
  }
}

/** Splits a chunked record stream into whole records. A record length out of range throws. */
async function* splitStreamRecords(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<StreamRecord> {
  let pending: Uint8Array = new Uint8Array(0);
  for await (const chunk of chunks) {
    pending = pending.length === 0 ? chunk : concatBytes(pending, chunk);
    let offset = 0;
    while (pending.length - offset >= 5) {
      const length = new DataView(pending.buffer, pending.byteOffset + offset, 4).getUint32(0);
      if (length < 1 || length > MAX_RECORD_BYTES) {
        throw new RangeError(`stream record length ${length} is out of range`);
      }
      if (pending.length - offset < 4 + length) break;
      const bytes = pending.slice(offset, offset + 4 + length);
      yield { tag: bytes[4]!, bytes };
      offset += 4 + length;
    }
    if (offset > 0) pending = pending.slice(offset);
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a, 0);
  joined.set(b, a.length);
  return joined;
}

/** The format an `avcC` record declares. Orientation follows the size, as the helper's report does. */
function describedFormat(avcc: Uint8Array): DeviceStreamFormat | undefined {
  const size = avccDisplaySize(avcc);
  if (!size) return undefined;
  return { ...size, orientation: size.height >= size.width ? 'portrait' : 'landscape' };
}

/** A format record: tag 8 and the format as UTF-8 JSON. */
function encodeDeviceStreamFormatRecord(format: DeviceStreamFormat): Uint8Array {
  const payload = new TextEncoder().encode(
    JSON.stringify({ width: format.width, height: format.height, orientation: format.orientation }),
  );
  const record = new Uint8Array(5 + payload.length);
  new DataView(record.buffer).setUint32(0, 1 + payload.length);
  record[4] = DEVICE_STREAM_RECORD_TAGS.format;
  record.set(payload, 5);
  return record;
}
