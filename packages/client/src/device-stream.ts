import type { AgentDeviceStream, AgentDeviceStreamTarget } from '@agent-device/contracts/client';
import type { DaemonHttpRoute } from '@agent-device/daemon-client';
import { AppError, toAppErrorCode } from '@agent-device/kernel/errors';
import {
  asOptionalRecord,
  readRequiredPlatform,
  readRequiredString,
} from '@agent-device/kernel/record';

/** The stream target the daemon's `stream` command resolved, at the URL the client reaches it by. */
export function readDeviceStreamTarget(
  data: Record<string, unknown>,
  url: string,
): AgentDeviceStreamTarget {
  return {
    platform: readRequiredPlatform(data, 'platform'),
    device: readRequiredString(data, 'device'),
    id: readRequiredString(data, 'id'),
    url,
  };
}

/**
 * Opens the stream route. A refusal before the stream starts throws the daemon's typed error; once
 * open, the body ends when the capture ends or `close` detaches this viewer.
 */
export async function openDeviceStream(
  target: AgentDeviceStreamTarget,
  route: DaemonHttpRoute,
  signal?: AbortSignal,
): Promise<AgentDeviceStream> {
  const controller = new AbortController();
  const aborted = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const response = await fetch(route.url, { headers: route.headers, signal: aborted });
  if (!response.ok || !response.body) {
    throw await streamRefusal(response);
  }
  const body = response.body;
  return {
    ...target,
    body: (async function* () {
      try {
        for await (const chunk of body) yield chunk;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      }
    })(),
    close: () => controller.abort(),
  };
}

async function streamRefusal(response: Response): Promise<AppError> {
  let record: Record<string, unknown> | undefined;
  try {
    record = asOptionalRecord(await response.json());
  } catch {
    record = undefined;
  }
  const message =
    typeof record?.error === 'string'
      ? record.error
      : `Stream refused with HTTP ${response.status}`;
  return new AppError(
    toAppErrorCode(typeof record?.code === 'string' ? record.code : undefined),
    message,
    {
      ...(typeof record?.reason === 'string' ? { reason: record.reason } : {}),
      ...(typeof record?.hint === 'string' ? { hint: record.hint } : {}),
      httpStatus: response.status,
    },
  );
}
