// `GET /streams/<deviceId>.avcc`: one viewer of a device's live capture.
import type http from 'node:http';
import { once } from 'node:events';
import { readDeviceStreamHttpPath } from '@agent-device/contracts/device-stream';
import { AppError, normalizeError } from '@agent-device/kernel/errors';
import type { DaemonRequest } from '../core/daemon-request.ts';
import type { DeviceStreamService } from '../resources/device-stream/device-stream-service.ts';
import { sendRestJsonError } from './http-errors.ts';
import { responseDisconnectSignal } from './http/response-disconnect-signal.ts';

type DeviceStreamHttpAuthorizer = (params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  daemonRequest: Pick<DaemonRequest, 'command' | 'positionals'>;
  signal: AbortSignal;
}) => Promise<{ tenantId?: string } | null>;

export function tryHandleDeviceStreamHttpRoute(params: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  authorize: DeviceStreamHttpAuthorizer;
  streams: DeviceStreamService;
}): boolean {
  const { req, res } = params;
  const deviceId = readDeviceStreamHttpPath(readRequestPathname(req.url));
  if (deviceId === undefined) return false;
  void handleDeviceStreamHttpRoute(deviceId, params).catch((error: unknown) => {
    if (res.headersSent) res.destroy();
    else sendRestJsonError(res, normalizeError(error));
  });
  return true;
}

async function handleDeviceStreamHttpRoute(
  deviceId: string,
  params: Parameters<typeof tryHandleDeviceStreamHttpRoute>[0],
): Promise<void> {
  const { req, res, authorize, streams } = params;
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('allow', 'GET');
    sendRestJsonError(res, normalizeError(new AppError('INVALID_ARGS', 'Use GET to stream.')));
    return;
  }
  if (!deviceId) throw new AppError('INVALID_ARGS', 'The stream path names no device.');
  const disconnected = responseDisconnectSignal(req, res);
  const auth = await authorize({
    req,
    res,
    daemonRequest: { command: 'stream', positionals: [deviceId] },
    signal: disconnected,
  });
  if (!auth) return;
  const viewer = await streams.open({
    deviceId,
    ...(auth.tenantId === undefined ? {} : { tenantId: auth.tenantId }),
  });
  if (disconnected.aborted) {
    viewer.leave();
    return;
  }
  disconnected.addEventListener('abort', () => viewer.leave(), { once: true });
  res.statusCode = 200;
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('cache-control', 'no-store');
  res.flushHeaders();
  const stop = AbortSignal.any([disconnected, viewer.ended]);
  try {
    for await (const record of viewer.records) {
      if (res.write(record)) continue;
      // The viewer's own queue absorbs what the socket refuses; it drops frames, never the capture.
      await once(res, 'drain', { signal: stop }).catch(() => undefined);
      if (stop.aborted && !viewer.ended.aborted) break;
    }
  } finally {
    viewer.leave();
  }
  if (res.writableNeedDrain) {
    // A reader that stopped reading gets no clean end: it would hold the socket open.
    res.destroy();
    return;
  }
  res.end();
}

function readRequestPathname(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return '';
  }
}
