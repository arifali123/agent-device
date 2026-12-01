import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import { commonInputFromFlags, direct } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

const streamCommandMetadata = defineFieldCommandMetadata(
  'stream',
  'Resolve the live screen stream of the selected physical iPhone or iPad on a USB cable of the daemon Mac. Answers the stream URL on the daemon, which serves length-prefixed H.264 records. Watching takes no device claim.',
  {},
);

const streamCliSchema = {
  allowedFlags: ['url'],
} as const satisfies CommandSchemaOverride;

const streamCliReader: CliReader = (_positionals, flags) => commonInputFromFlags(flags);

const streamDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.stream);

export const streamCommandFacet = defineCommandFacet({
  name: 'stream',
  effect: 'read',
  text: {
    summary: 'Stream a cabled iPhone or iPad screen live as H.264',
    searchHint: 'live video mirror screen usb',
    cliDetail:
      'Writes length-prefixed H.264 records to stdout until interrupted or the device goes away; --url prints the stream URL instead.',
  },
  metadata: streamCommandMetadata,
  run: (client, input) => client.devices.streamUrl(input),
  cliSchema: streamCliSchema,
  cliReader: streamCliReader,
  daemonWriter: streamDaemonWriter,
});
