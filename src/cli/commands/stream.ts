import { once } from 'node:events';
import { readInputFromCli } from '@agent-device/command-surface';
import type { AgentDeviceClient } from '@agent-device/command-surface';
import type { ClientCommandHandler } from './router-types.ts';

/**
 * `stream` writes the device's stream records to stdout until it is interrupted or the device goes
 * away. `stream --url` declines, so the generic route prints the URL.
 */
export const streamCommand: ClientCommandHandler = async ({ positionals, flags, client }) => {
  if (flags.url) return false;
  const input = readInputFromCli('stream', positionals, flags) as Parameters<
    AgentDeviceClient['devices']['stream']
  >[0];
  const stream = await client.devices.stream(input);
  const stop = () => stream.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // A reader that closes the pipe, as `| head` does, ends the stream.
  process.stdout.once('error', stop);
  try {
    for await (const chunk of stream.body) {
      if (process.stdout.write(chunk)) continue;
      await Promise.race([once(process.stdout, 'drain'), once(process.stdout, 'close')]);
    }
  } finally {
    stream.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.stdout.off('error', stop);
  }
  return true;
};
