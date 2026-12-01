import {
  buildDaemonHttpAuthHeaders,
  buildDaemonHttpTenantHeaders,
  buildDaemonHttpUrl,
} from '@agent-device/contracts/daemon-http';
import { AppError } from '@agent-device/kernel/errors';
import type { HostEnvironment } from '@agent-device/kernel/source-value';
import type { DaemonRequest, DaemonTransportOptions } from './daemon-client-request.ts';
import { DAEMON_TRANSPORT_REASONS } from './daemon-client-transport-reasons.ts';

/** A daemon HTTP route, and the headers that authorize the caller on it. */
export type DaemonHttpRoute = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
}>;

/**
 * The URL of `route` on the daemon that `req` reaches, and the credential and tenant headers it
 * takes. It connects to that daemon as a request does, so a managed client starts one. A local
 * daemon without an HTTP listener has no such URL.
 */
export async function resolveDaemonHttpRoute(
  req: Omit<DaemonRequest, 'token'>,
  route: string,
  options: DaemonTransportOptions,
  host: HostEnvironment,
): Promise<DaemonHttpRoute> {
  const { resolveClientSettings } = await import('./daemon-client-lifecycle.ts');
  const { connectToDaemon } = await import('./daemon-client-attach.ts');
  const settings = resolveClientSettings(
    req,
    options.authToken,
    host,
    options.daemonLifecycle,
    options.daemonBinding,
  );
  const { info } = await connectToDaemon(settings);
  const baseUrl =
    info.baseUrl ?? (info.httpPort ? `http://127.0.0.1:${info.httpPort}/` : undefined);
  if (!baseUrl) {
    throw new AppError(
      'COMMAND_FAILED',
      'The daemon has no HTTP listener, so it serves no HTTP route',
      {
        reason: DAEMON_TRANSPORT_REASONS.endpointUnavailable.reason,
        transport: 'http',
        hint: 'Restart the daemon with an HTTP listener: run agent-device daemon stop, then rerun with AGENT_DEVICE_DAEMON_SERVER_MODE=dual.',
      },
    );
  }
  return {
    url: buildDaemonHttpUrl(baseUrl, route),
    headers: {
      ...buildDaemonHttpAuthHeaders(info.token),
      ...buildDaemonHttpTenantHeaders(req.meta?.tenantId),
    },
  };
}
