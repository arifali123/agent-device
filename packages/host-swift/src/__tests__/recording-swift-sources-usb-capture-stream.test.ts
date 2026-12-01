import { beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCmd } from '@agent-device/host-kit/command';
import { IOS_USB_CAPTURE_SOURCES } from '../recording-swift-sources.ts';
import { mkdtempForTest } from '../tmp-dir.fixtures.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_SOURCE = path.resolve(
  here,
  '../../../../test/integration/support/usb-capture-stream-records-driver.swift',
);
const COMPILE_TIMEOUT_MS = 120_000;

type Operation =
  | Readonly<{ op: 'record'; tag: number; payload: string }>
  | Readonly<{ op: 'size'; width: number; height: number; maxLongEdge: number }>
  | Readonly<{
      op: 'sample';
      description: string | null;
      keyframe: boolean;
      data: string;
      width: number;
      height: number;
    }>
  | Readonly<{ op: 'dropped' }>
  | Readonly<{ op: 'takeKeyframeRequest' }>
  | Readonly<{ op: 'backlog'; limit: number }>
  | Readonly<{ op: 'admit' | 'written'; bytes: number }>;

const PORTRAIT = 'aa01';
const LANDSCAPE = 'bb02';

function keyframe(description: string | null, data: string, width = 590, height = 1280) {
  return { op: 'sample', description, keyframe: true, data, width, height } as const;
}

function delta(description: string | null, data: string, width = 590, height = 1280) {
  return { op: 'sample', description, keyframe: false, data, width, height } as const;
}

/** A framed record as hex: the big-endian length of tag and payload, the tag, the payload. */
function framed(tag: number, payload: string): string {
  const length = (1 + payload.length / 2).toString(16).padStart(8, '0');
  return `${length}${tag.toString(16).padStart(2, '0')}${payload}`;
}

const takeKeyframeRequest = { op: 'takeKeyframeRequest' } as const;

// The driver compiles with the embedded records source, the bytes the helper is built from. It compiles
// in beforeAll, not in a test body: one `swiftc` launch exceeds the unit slow-test budget for a
// `packages/**` case. Each case then runs the compiled driver with one gate.
describe.skipIf(process.platform !== 'darwin')('USB capture stream records', () => {
  let driver = '';

  beforeAll(async () => {
    const [compiler, sdk] = await Promise.all([
      runCmd('xcrun', ['--find', 'swiftc']),
      runCmd('xcrun', ['--show-sdk-path', '--sdk', 'macosx']),
    ]);
    const directory = await mkdtempForTest('usb-capture-stream-records-');
    const records = IOS_USB_CAPTURE_SOURCES.find(
      (source) => source.fileName === 'UsbCaptureStreamRecords.swift',
    )!;
    const recordsSource = path.join(directory, records.fileName);
    fs.writeFileSync(recordsSource, records.text);
    driver = path.join(directory, 'driver');
    await runCmd(
      compiler.stdout.trim(),
      ['-sdk', sdk.stdout.trim(), DRIVER_SOURCE, recordsSource, '-o', driver],
      { timeoutMs: COMPILE_TIMEOUT_MS },
    );
  }, COMPILE_TIMEOUT_MS + 30_000);

  async function run(operations: readonly Operation[]): Promise<unknown[]> {
    const result = await runCmd(driver, [], {
      stdin: operations.map((operation) => JSON.stringify(operation)).join('\n') + '\n',
      timeoutMs: 10_000,
    });
    return result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
  }

  test('a record is the big-endian length of tag and payload, the tag, then the payload', async () => {
    const large = '00'.repeat(0x1_0000);
    expect(
      await run([
        { op: 'record', tag: 1, payload: '0102' },
        { op: 'record', tag: 3, payload: '' },
        { op: 'record', tag: 2, payload: large },
      ]),
    ).toEqual([
      { record: '000000030101' + '02' },
      { record: '0000000103' },
      { record: `0001000102${large}` },
    ]);
  });

  test('the encoded size fits the long edge, keeps the aspect, rounds to even, and never scales up', async () => {
    expect(
      await run([
        { op: 'size', width: 1179, height: 2556, maxLongEdge: 1280 },
        { op: 'size', width: 2556, height: 1179, maxLongEdge: 1280 },
        { op: 'size', width: 641, height: 481, maxLongEdge: 1280 },
        { op: 'size', width: 1280, height: 720, maxLongEdge: 1280 },
      ]),
    ).toEqual([
      { width: 590, height: 1280 },
      { width: 1280, height: 590 },
      { width: 640, height: 480 },
      { width: 1280, height: 720 },
    ]);
  });

  test('the first keyframe follows its description and starts the format; later frames do not repeat it', async () => {
    expect(
      await run([keyframe(PORTRAIT, '01'), delta(PORTRAIT, '02'), keyframe(PORTRAIT, '03')]),
    ).toEqual([
      {
        records: [framed(1, PORTRAIT), framed(2, '01')],
        status: 'stream-format 590x1280 portrait',
      },
      { records: [framed(3, '02')], status: null },
      { records: [framed(2, '03')], status: null },
    ]);
  });

  test('a delta frame before the first keyframe is dropped and requests a keyframe', async () => {
    expect(
      await run([
        takeKeyframeRequest,
        delta(PORTRAIT, '01'),
        takeKeyframeRequest,
        takeKeyframeRequest,
        keyframe(PORTRAIT, '02'),
      ]),
    ).toEqual([
      { requested: false },
      { records: [], status: null },
      { requested: true },
      { requested: false },
      {
        records: [framed(1, PORTRAIT), framed(2, '02')],
        status: 'stream-format 590x1280 portrait',
      },
    ]);
  });

  test('a rotation sends the new description before its keyframe, and rotating back sends the first again', async () => {
    expect(
      await run([
        keyframe(PORTRAIT, '01'),
        keyframe(LANDSCAPE, '02', 1280, 590),
        delta(LANDSCAPE, '03', 1280, 590),
        keyframe(PORTRAIT, '04'),
      ]),
    ).toEqual([
      {
        records: [framed(1, PORTRAIT), framed(2, '01')],
        status: 'stream-format 590x1280 portrait',
      },
      {
        records: [framed(1, LANDSCAPE), framed(2, '02')],
        status: 'stream-format 1280x590 landscape',
      },
      { records: [framed(3, '03')], status: null },
      {
        records: [framed(1, PORTRAIT), framed(2, '04')],
        status: 'stream-format 590x1280 portrait',
      },
    ]);
  });

  test('a delta frame of a new description is dropped until a keyframe carries the description', async () => {
    expect(
      await run([
        keyframe(PORTRAIT, '01'),
        delta(LANDSCAPE, '02', 1280, 590),
        takeKeyframeRequest,
        delta(PORTRAIT, '03'),
        keyframe(LANDSCAPE, '04', 1280, 590),
      ]),
    ).toEqual([
      {
        records: [framed(1, PORTRAIT), framed(2, '01')],
        status: 'stream-format 590x1280 portrait',
      },
      { records: [], status: null },
      { requested: true },
      { records: [], status: null },
      {
        records: [framed(1, LANDSCAPE), framed(2, '04')],
        status: 'stream-format 1280x590 landscape',
      },
    ]);
  });

  test('after a dropped sample, delta frames wait for a keyframe, which needs no new description', async () => {
    expect(
      await run([
        keyframe(PORTRAIT, '01'),
        { op: 'dropped' },
        delta(PORTRAIT, '02'),
        takeKeyframeRequest,
        keyframe(PORTRAIT, '03'),
        delta(PORTRAIT, '04'),
      ]),
    ).toEqual([
      {
        records: [framed(1, PORTRAIT), framed(2, '01')],
        status: 'stream-format 590x1280 portrait',
      },
      {},
      { records: [], status: null },
      { requested: true },
      { records: [framed(2, '03')], status: null },
      { records: [framed(3, '04')], status: null },
    ]);
  });

  test('a sample without a description is dropped; a new description of the same size starts no format', async () => {
    expect(
      await run([
        keyframe(null, '01'),
        takeKeyframeRequest,
        keyframe(PORTRAIT, '02'),
        keyframe('aa03', '03'),
      ]),
    ).toEqual([
      { records: [], status: null },
      { requested: true },
      {
        records: [framed(1, PORTRAIT), framed(2, '02')],
        status: 'stream-format 590x1280 portrait',
      },
      { records: [framed(1, 'aa03'), framed(2, '03')], status: null },
    ]);
  });

  test('the backlog admits whole samples while under its limit and refuses them until the reader catches up', async () => {
    expect(
      await run([
        { op: 'backlog', limit: 100 },
        { op: 'admit', bytes: 60 },
        { op: 'admit', bytes: 60 },
        { op: 'admit', bytes: 1 },
        { op: 'written', bytes: 60 },
        { op: 'admit', bytes: 1 },
        { op: 'backlog', limit: 100 },
        { op: 'admit', bytes: 500 },
      ]),
    ).toEqual([
      {},
      { admitted: true, pending: 60 },
      { admitted: true, pending: 120 },
      { admitted: false, pending: 120 },
      { pending: 60 },
      { admitted: true, pending: 61 },
      {},
      { admitted: true, pending: 500 },
    ]);
  });
});
