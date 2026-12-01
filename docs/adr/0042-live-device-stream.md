# ADR 0042: Live Device Stream — One Passive Capture per Device on a Plain HTTP Route

## Status

Accepted (2026-11-30).
Only a physical iPhone or iPad on a USB cable of the daemon's Mac streams today.
No lane covers a cabled device; rotation and cable removal were checked by hand.

## Rules at a glance

1. **Route.** `GET /streams/<deviceId>.avcc` on the daemon HTTP listener serves one device live.
   The body is `application/octet-stream` and carries the stream records unchanged.
   The route takes the same gate as the downloadable-artifact routes: `authorizeAuxiliaryHttpRequest` with the auth hook.
   A tenant may stream only a device that one of its active leases names (`stream_device_not_leased`).
   No WebSocket server exists for it.
2. **One capture per device.** The daemon owns at most one capture per device, shared by every viewer.
   The first viewer starts it.
   It stops 10 s after the last viewer leaves, so a viewer that reconnects skips the reopen delay of a closed capture.
3. **Join state.** The capture keeps the latest format, the latest description, the latest keyframe, and the frames since that keyframe.
   A viewer that joins receives them before the live records.
   No viewer waits for a keyframe, and no viewer forces one.
4. **Bounded viewers.** Each viewer has its own bounded queue.
   A viewer past its bound drops frames up to the next keyframe, and resumes with the current format and description.
   The capture never waits for a viewer.
5. **Format record in band.** Tag 8 carries `{"width","height","orientation"}` as UTF-8 JSON before every description.
   The size comes from the SPS of that description, so a size can never arrive out of order with its description.
   Tags 4 and 7 stay free, because other stream clients use them.
6. **Endings.** A helper exit ends every viewer's response. No end record is sent.
   A start that fails before the first frame answers the typed `ios_usb_capture_*` reason of the helper.
7. **Passive.** Watching takes no device claim and no lease. Agent commands keep the device.
8. **Separate from recording.** `record` and the stream run separate helpers. One device can run both at once.
9. **Process records.** Stream helpers have their own owned-process scope, `device-streams`, with the purpose `ios-usb-capture-stream`.
   The startup reaper stops a helper that a crashed daemon left.
   Daemon shutdown stops every capture first.
10. **Command.** `stream` is an `observe` device-runtime command. Its runtime operation `prepareScreenStream` admits the target and checks the cable.
    The command answers the route path. The client builds the URL against the daemon it reaches.

## Reason

The Device panel of T3 Code needs live frames of a cabled iPhone from the daemon it already runs.
The USB capture helper already encodes the stream and bounds its own reader.
The daemon has to share that output, because a capture source admits a new capture only about 5 s after the previous one closed.
One capture per device lets a second panel, or a reconnect, start at once.

The measurement on 2026-11-30 decided rule 8.
On an iPhone 13 Pro and two iPhone 15 Pro devices, a stream helper and an MP4 helper on the same device both ran at full rate.
Either one could start first or stop first without a gap in the other.
One helper per device with a recording control channel would add a protocol to the helper and gain nothing.

The stream helper reports its format on stderr, a different pipe from the records.
Node.js does not order reads across two pipes, so a format taken from stderr can arrive after its description.
The SPS gives the same size in band.

A viewer is passive like `devices`.
A claim or lease would block the agent that drives the device while a person watches it.

## Rejected alternatives

- **WebSocket or server-sent events.** They add a server and a framing layer. A chunked HTTP body already carries the records, and every client can read it.
- **Size in a header or a second route.** A size outside the body can arrive out of order with its description.
  A second route doubles the connections and the authorization.
- **One helper per device with `record-start` and `record-stop` on its stdin.** The measurement shows two helpers on one device work. The control channel would be a new helper protocol with no benefit.
- **Size from the `stream-format` status line.** stderr has no ordering with stdout. The status line is kept for the helper's own logs.
- **Waiting for the next keyframe on join, or forcing one.** Waiting costs up to 2 s. Forcing one costs every other viewer bitrate.
- **A stream device claim.** It would stop agent commands on a device that a person only watches.
- **Records in the daemon-scope owned-process file.** The web browser fleet replaces that file whole, and the stream records would be lost.

## Consequences

- The default local daemon is socket only. A client must start the daemon with `AGENT_DEVICE_DAEMON_SERVER_MODE=dual` or `http` to stream. Otherwise `stream` answers `daemon_endpoint_unavailable`.
- `devices --json` reports `usbStreamAvailable` for every Apple device from one IORegistry read.
- The route gives a refused stream a JSON error with the shared REST status mapping. `UNSUPPORTED_OPERATION` and `DEVICE_NOT_FOUND` answer 500 there.
- A tenant whose lease ends keeps a stream that is already open, until the viewer leaves or the capture ends.
- `/health` does not advertise the route. A client finds it through `stream` or `usbStreamAvailable`.
- `agent-device proxy` does not forward the route yet.
