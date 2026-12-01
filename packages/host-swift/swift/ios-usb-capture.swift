import AVFoundation
import CoreMediaIO
import Foundation

/// Records the screen of an iPhone or iPad connected by USB cable to an H.264 MP4, or streams it live
/// as H.264 on stdout, or both from one capture, through the CoreMediaIO screen-capture device macOS
/// exposes for it (the source QuickTime Player records).
///
/// Usage:
/// ```
/// ios-usb-capture --device-name <name> [--device-uid <uniqueID>] [--exclude-device-uid <uniqueID>]...
///   --start-lock-path <path> (--output <path> | --stream | --output <path> --stream)
///   [--stream-max-long-edge <pixels>] [--stream-max-fps <n>] [--stream-bitrate <bits per second>]
///   [--device-timeout-ms <n>] [--first-frame-timeout-ms <n>] [--start-lock-timeout-ms <n>]
/// ```
///
/// `--output` records an MP4 at the native screen size. The writer creates the output file when the
/// first frame arrives and appends that frame at once. A writer that refuses the first frame exits 8, so
/// a file and a live helper are the readiness signal.
///
/// `--stream` writes stream records to stdout (see `UsbCaptureStreamRecords.swift`): a description, then
/// a keyframe, then frames; a new description and an IDR keyframe whenever the format changes, as on
/// rotation. The first record is the readiness signal. The stream is scaled to a long edge of at most
/// `--stream-max-long-edge` (default 1280), capped at `--stream-max-fps` (default 30) and at
/// `--stream-bitrate` (default 2500000). While the screen does not change, the last frame is encoded
/// again each second, so the stream never goes silent while the capture is alive. The capture never waits
/// for the stdout reader: while it is about half a second of stream behind, frames are dropped, and the
/// stream resumes at a keyframe, so a slow reader costs neither the MP4 nor the other frames. A reader
/// that closes stdout stops the helper as SIGTERM does.
///
/// stdout carries only stream records. Every status line goes to stderr: `capture-source-uid <uniqueID>`,
/// `stream-format <width>x<height> <portrait|landscape>` when the stream format starts and on each
/// change, and the error messages.
///
/// A capture device names only the device name, never its UDID. A name match opens the one capture
/// device with the device name that no `--exclude-device-uid` names, and refuses a name that two such
/// devices share rather than guess. The caller excludes the sources it knows belong to other devices.
/// With `--device-uid`, the helper waits for the capture device with that `uniqueID` and opens it
/// only while it has the device name. When that device has another name, or does not appear within
/// the device timeout, the helper tries a name match instead. Before the capture session starts, so
/// before the first frame, the helper prints `capture-source-uid <uniqueID>` on stderr for the
/// capture device that it opened.
///
/// Two helpers that discover and open capture devices at the same time can each receive the other
/// device's frames. With two iPhones connected, 4 of 6 simultaneous starts recorded the wrong phone
/// and 0 of 6 serialized starts did. Every helper therefore holds one start lock from discovery
/// until its first frame arrives. The caller passes one fixed lock path in a root-owned sticky
/// directory, so the lock serializes every helper on the Mac, whatever its user or HOME.
///
/// Recording begins when the writer appends the first frame, and streaming when the first keyframe
/// reaches stdout. Until the capture session is set up, SIGINT or SIGTERM ends the helper by that
/// signal. Exit codes:
/// - 0: SIGINT or SIGTERM arrived after recording or streaming began; the file is finished.
/// - 2: invalid arguments.
/// - 3: no capture device with that `uniqueID` and name, and none that a name match finds, appeared
///   within the device timeout.
/// - 4: a name match found more than one capture device that is not excluded with that name.
/// - 5: no frame was written, or no keyframe streamed, within the first-frame timeout or before SIGINT
///   or SIGTERM; no file is usable.
/// - 6: macOS camera access is not authorized for the process that launched the recorder. The helper
///   checks before anything else and never asks for access.
/// - 7: the capture device disconnected or the session failed after recording began; the file is finished.
/// - 8: macOS refused to expose capture devices, or the capture session, the writer or the stream
///   encoder could not start, or the writer refused the first frame, or the stream encoder failed
///   before its first keyframe.
/// - 9: another helper held the start lock for the whole start-lock timeout.
/// - 10: the writer failed after recording began; the file is not usable.
/// - 11: this user cannot use the file at the start-lock path: another account owns a lock file this
///   user cannot open, or the path is a link or not a regular file with one link.
/// - 12: the stream encoder failed after streaming began; a file that was also recorded is finished.

enum CaptureExit: Int32 {
  case invalidArguments = 2
  case deviceNotFound = 3
  case deviceAmbiguous = 4
  case noFrames = 5
  case permissionDenied = 6
  case interrupted = 7
  case startFailed = 8
  case startBusy = 9
  case writeFailed = 10
  case startLockUnusable = 11
  case streamFailed = 12
}

struct CaptureOptions {
  let deviceName: String
  let deviceUid: String?
  let excludedUids: Set<String>
  let outputURL: URL?
  let stream: StreamSettings?
  let startLockPath: String
  let deviceTimeout: TimeInterval
  let firstFrameTimeout: TimeInterval
  let startLockTimeout: TimeInterval
}

/// A daemon that died leaves stderr with no reader; SIGPIPE is ignored, so a report never kills the
/// helper before it finishes the file.
func report(_ message: String) {
  fputs(message + "\n", stderr)
}

func fail(_ code: CaptureExit, _ message: String) -> Never {
  report(message)
  exit(code.rawValue)
}

func parseOptions(_ arguments: [String]) -> CaptureOptions {
  var values: [String: String] = [:]
  var excludedUids: Set<String> = []
  var streams = false
  var index = 1
  while index < arguments.count {
    let key = arguments[index]
    if key == "--stream" {
      streams = true
      index += 1
      continue
    }
    guard key.hasPrefix("--"), index + 1 < arguments.count else {
      fail(.invalidArguments, "invalid argument: \(key)")
    }
    if key == "--exclude-device-uid" {
      excludedUids.insert(arguments[index + 1])
    } else {
      values[key] = arguments[index + 1]
    }
    index += 2
  }
  let output = values["--output"]
  guard let name = values["--device-name"], !name.isEmpty,
    output.map({ !$0.isEmpty }) ?? streams,
    let lockPath = values["--start-lock-path"], lockPath.hasPrefix("/")
  else {
    fail(
      .invalidArguments,
      "--device-name, --output or --stream, and an absolute --start-lock-path are required")
  }
  let uid = values["--device-uid"]
  if let uid, uid.isEmpty { fail(.invalidArguments, "invalid --device-uid") }
  func milliseconds(_ key: String, _ fallback: Double) -> TimeInterval {
    guard let text = values[key] else { return fallback / 1000 }
    guard let value = Double(text), value > 0 else { fail(.invalidArguments, "invalid \(key)") }
    return value / 1000
  }
  func positive(_ key: String, _ fallback: Int) -> Int {
    guard let text = values[key] else { return fallback }
    guard let value = Int(text), value > 0 else { fail(.invalidArguments, "invalid \(key)") }
    if !streams { fail(.invalidArguments, "\(key) needs --stream") }
    return value
  }
  let stream = StreamSettings(
    maxLongEdge: positive("--stream-max-long-edge", 1280),
    maxFps: positive("--stream-max-fps", 30),
    bitsPerSecond: positive("--stream-bitrate", 2_500_000))
  return CaptureOptions(
    deviceName: name,
    deviceUid: uid,
    excludedUids: excludedUids,
    outputURL: output.map { URL(fileURLWithPath: $0) },
    stream: streams ? stream : nil,
    startLockPath: lockPath,
    deviceTimeout: milliseconds("--device-timeout-ms", 10_000),
    firstFrameTimeout: milliseconds("--first-frame-timeout-ms", 10_000),
    startLockTimeout: milliseconds("--start-lock-timeout-ms", 25_000)
  )
}

/// The host-wide start lock. Every user on the Mac shares it: another user's recording holds it until
/// its first frame, and a lock file that another account owns and does not let this user open fails
/// the start with `startLockUnusable`. Exit releases the lock, so a helper that fails during start
/// never strands it.
final class StartLock {
  private var descriptor: Int32 = -1

  func acquire(at path: String, within timeout: TimeInterval) {
    let directory = (path as NSString).deletingLastPathComponent
    var directoryStatus = stat()
    guard lstat(directory, &directoryStatus) == 0,
      directoryStatus.st_mode & S_IFMT == S_IFDIR,
      directoryStatus.st_uid == 0,
      directoryStatus.st_mode & S_ISVTX != 0
    else {
      fail(.startFailed, "the start lock directory \(directory) is not a root-owned sticky directory")
    }
    let opened = openLockFile(path)
    var fileStatus = stat()
    // A hard link that another user made to a file of this user has more than one link.
    guard fstat(opened, &fileStatus) == 0, fileStatus.st_mode & S_IFMT == S_IFREG,
      fileStatus.st_nlink == 1
    else {
      fail(.startLockUnusable, "the start lock \(path) is not a regular file with one link")
    }
    let deadline = Date().addingTimeInterval(timeout)
    while flock(opened, LOCK_EX | LOCK_NB) != 0 {
      if Date() >= deadline {
        fail(.startBusy, "another USB capture held the start lock for \(Int(timeout * 1000))ms")
      }
      usleep(50_000)
    }
    descriptor = opened
  }

  /// Opens the lock read-only, which is enough for flock and for a file another user created. Only the
  /// helper that creates the file sets its mode, so it never changes the mode of a file it did not create.
  private func openLockFile(_ path: String) -> Int32 {
    let flags = O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK
    while true {
      let created = open(path, flags | O_CREAT | O_EXCL, 0o644)
      if created >= 0 {
        // The umask can strip the open mode, and every user must be able to open the lock.
        guard fchmod(created, 0o644) == 0 else { failToOpen(path, errno) }
        return created
      }
      guard errno == EEXIST else { failToOpen(path, errno) }
      let existing = open(path, flags)
      if existing >= 0 { return existing }
      guard errno == ENOENT else { failToOpen(path, errno) }
    }
  }

  private func failToOpen(_ path: String, _ code: Int32) -> Never {
    let message = "could not open the start lock \(path): \(String(cString: strerror(code)))"
    switch code {
    case EACCES, EPERM, ELOOP: fail(.startLockUnusable, message)
    default: fail(.startFailed, message)
    }
  }

  func release() {
    guard descriptor >= 0 else { return }
    flock(descriptor, LOCK_UN)
    close(descriptor)
    descriptor = -1
  }
}

/// macOS hides iOS screen-capture devices from every process until that process opts in.
func allowScreenCaptureDevices() {
  var address = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain)
  )
  var allow: UInt32 = 1
  let status = CMIOObjectSetPropertyData(
    CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
    UInt32(MemoryLayout<UInt32>.size), &allow)
  guard status == noErr else {
    fail(.startFailed, "macOS refused to expose USB screen-capture devices (OSStatus \(status))")
  }
}

/// Never asks for access: a prompt would stop a recording that the caller started unattended.
func ensureCameraAccess() {
  guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
    fail(.permissionDenied, "macOS camera access is not authorized")
  }
}

func findCaptureDevice(_ options: CaptureOptions) -> AVCaptureDevice {
  let deadline = Date().addingTimeInterval(options.deviceTimeout)
  var learnedUid = options.deviceUid
  while true {
    let devices = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.external], mediaType: .muxed, position: .unspecified
    ).devices
    if let uid = learnedUid, let learned = devices.first(where: { $0.uniqueID == uid }) {
      if learned.localizedName == options.deviceName { return learned }
      report("the USB capture device \(uid) is named \(learned.localizedName); matching by name")
      learnedUid = nil
    }
    let timedOut = Date() >= deadline
    if learnedUid == nil || timedOut {
      let matches = devices.filter {
        $0.localizedName == options.deviceName && !options.excludedUids.contains($0.uniqueID)
      }
      if matches.count > 1 {
        fail(.deviceAmbiguous, "\(matches.count) USB capture devices are named \(options.deviceName)")
      }
      if let device = matches.first { return device }
    }
    if timedOut {
      fail(.deviceNotFound, "no USB capture device for \(options.deviceName) appeared")
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
  }
}

/// How a sink stops the helper from any thread: nil stops it as SIGTERM does, a failure with its code.
typealias SinkStop = (SinkFailure?) -> Void

struct SinkFailure {
  let code: CaptureExit
  let message: String
}

enum SinkFinish {
  case finished
  /// The sink produced nothing usable: no frame in the file, or no keyframe on stdout.
  case noOutput
  case failed(CaptureExit)
}

/// A destination of the captured frames: the MP4 writer or the stream encoder. Every method runs on
/// the capture queue. A sink that cannot go on calls its `SinkStop` and ignores later frames.
protocol CaptureSink: AnyObject {
  /// Whether the sink produced its first output, which is what the caller waits for.
  var hasStarted: Bool { get }
  func consume(_ sampleBuffer: CMSampleBuffer)
  /// Ends the sink. It is called once, and never for a sink that stopped the helper with a failure.
  func finish() -> SinkFinish
}

/// Hands every captured frame to each sink, and releases the start lock when the first frame arrives.
/// Every member is touched only on `queue`.
final class CaptureFanout: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  let queue = DispatchQueue(label: "agent-device.ios-usb-capture")
  private let startLock: StartLock
  private var sinks: [CaptureSink] = []
  private var receivedFrame = false
  private var failed: [ObjectIdentifier: CaptureExit] = [:]
  private var finished = false

  init(startLock: StartLock) {
    self.startLock = startLock
  }

  func add(_ sink: CaptureSink) {
    sinks.append(sink)
  }

  /// Whether every sink produced its first output.
  var hasStarted: Bool { sinks.allSatisfy { $0.hasStarted } }

  func captureOutput(
    _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    if finished || !failed.isEmpty { return }
    for sink in sinks { sink.consume(sampleBuffer) }
    if !receivedFrame {
      receivedFrame = true
      startLock.release()
    }
  }

  /// Records that `sink` stopped the helper with `code`, so `finish` leaves it as it is.
  func markFailed(_ sink: CaptureSink, _ code: CaptureExit) {
    failed[ObjectIdentifier(sink)] = code
  }

  /// Finishes every sink that did not fail. The exit code is the first failure, or `noFrames` when a
  /// sink produced nothing usable, or `finishedCode`.
  func finish(_ finishedCode: Int32) -> Int32 {
    finished = true
    var failure = sinks.lazy.compactMap { self.failed[ObjectIdentifier($0)] }.first
    var producedNothing = false
    for sink in sinks where failed[ObjectIdentifier(sink)] == nil {
      switch sink.finish() {
      case .finished: break
      case .noOutput: producedNothing = true
      case .failed(let code): failure = failure ?? code
      }
    }
    if let failure { return failure.rawValue }
    if producedNothing {
      report("the capture stopped before a frame was written")
      return CaptureExit.noFrames.rawValue
    }
    return finishedCode
  }
}

/// Records the captured frames to an MP4 at their native size. Every member is touched only on the
/// capture queue.
final class Mp4FileSink: CaptureSink {
  private let outputURL: URL
  private let stop: SinkStop
  private var writer: AVAssetWriter?
  private var input: AVAssetWriterInput?
  private var dimensions = CMVideoDimensions(width: 0, height: 0)
  private var framesWritten = 0
  private var framesResized = 0
  private var framesLate = 0
  private var stopped = false

  init(outputURL: URL, stop: @escaping SinkStop) {
    self.outputURL = outputURL
    self.stop = stop
  }

  var hasStarted: Bool { framesWritten > 0 }

  func consume(_ sampleBuffer: CMSampleBuffer) {
    if stopped { return }
    guard let format = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
    let frameDimensions = CMVideoFormatDescriptionGetDimensions(format)
    if writer == nil {
      guard startWriting(dimensions: frameDimensions, at: sampleBuffer) else { return }
    }
    guard let input else { return }
    // An encoder session has one size; a rotated screen keeps the first size and its frames are dropped.
    guard frameDimensions.width == dimensions.width, frameDimensions.height == dimensions.height
    else {
      framesResized += 1
      return
    }
    guard input.isReadyForMoreMediaData else {
      framesLate += 1
      return
    }
    guard input.append(sampleBuffer) else {
      let cause = writer?.error?.localizedDescription ?? "unknown"
      if framesWritten == 0 { return failed(.startFailed, "the MP4 writer refused the first frame: \(cause)") }
      return failed(.writeFailed, "the MP4 writer failed after \(framesWritten) frames: \(cause)")
    }
    framesWritten += 1
  }

  private func startWriting(dimensions frameDimensions: CMVideoDimensions, at sampleBuffer: CMSampleBuffer) -> Bool {
    let created: AVAssetWriter
    do {
      created = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
    } catch {
      failed(.startFailed, "could not create the MP4 writer: \(error.localizedDescription)")
      return false
    }
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: Int(frameDimensions.width),
      AVVideoHeightKey: Int(frameDimensions.height),
    ]
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    videoInput.expectsMediaDataInRealTime = true
    guard created.canAdd(videoInput) else {
      failed(.startFailed, "the MP4 writer refused H.264 video")
      return false
    }
    created.add(videoInput)
    guard created.startWriting() else {
      failed(.startFailed, "the MP4 writer did not start: \(created.error?.localizedDescription ?? "unknown")")
      return false
    }
    created.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    writer = created
    input = videoInput
    dimensions = frameDimensions
    return true
  }

  private func failed(_ code: CaptureExit, _ message: String) {
    stopped = true
    stop(SinkFailure(code: code, message: message))
  }

  /// Finishes the file. A writer that holds no frame is cancelled, not finished.
  func finish() -> SinkFinish {
    stopped = true
    guard let writer, let input, framesWritten > 0 else {
      writer?.cancelWriting()
      return .noOutput
    }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    guard writer.status == .completed else {
      report("the MP4 writer failed: \(writer.error?.localizedDescription ?? "unknown")")
      return .failed(.writeFailed)
    }
    report(
      "recorded \(framesWritten) frames at \(dimensions.width)x\(dimensions.height); "
        + "dropped \(framesLate) the encoder was not ready for and \(framesResized) of another size")
    return .finished
  }
}

/// Entry point: `@main` because multi-file swiftc compilation reserves top-level statements for
/// `main.swift`.
@main
enum IosUsbCapture {
  static func main() {
    signal(SIGPIPE, SIG_IGN)
    let options = parseOptions(CommandLine.arguments)
    ensureCameraAccess()
    let startLock = StartLock()
    startLock.acquire(at: options.startLockPath, within: options.startLockTimeout)
    allowScreenCaptureDevices()
    let device = findCaptureDevice(options)

    let session = AVCaptureSession()
    let deviceInput: AVCaptureDeviceInput
    do {
      deviceInput = try AVCaptureDeviceInput(device: device)
    } catch {
      fail(.startFailed, "could not open the USB capture device: \(error.localizedDescription)")
    }
    guard session.canAddInput(deviceInput) else { fail(.startFailed, "the capture session refused the device") }
    session.addInput(deviceInput)

    let fanout = CaptureFanout(startLock: startLock)
    /// Stops the session and finishes every sink. `finishedCode` is the exit code when each finished.
    func stopAndExit(_ finishedCode: Int32) -> Never {
      session.stopRunning()
      exit(fanout.queue.sync { fanout.finish(finishedCode) })
    }
    func stopper(for sink: @escaping () -> CaptureSink?) -> SinkStop {
      return { failure in
        DispatchQueue.main.async {
          guard let failure else { stopAndExit(0) }
          report(failure.message)
          if let sink = sink() { fanout.queue.sync { fanout.markFailed(sink, failure.code) } }
          stopAndExit(failure.code.rawValue)
        }
      }
    }
    if let outputURL = options.outputURL {
      weak var sink: Mp4FileSink?
      let created = Mp4FileSink(outputURL: outputURL, stop: stopper { sink })
      sink = created
      fanout.add(created)
    }
    if let stream = options.stream {
      weak var sink: H264StreamSink?
      let created = H264StreamSink(settings: stream, queue: fanout.queue, stop: stopper { sink })
      sink = created
      fanout.add(created)
    }

    let videoOutput = AVCaptureVideoDataOutput()
    videoOutput.alwaysDiscardsLateVideoFrames = false
    videoOutput.videoSettings = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    ]
    videoOutput.setSampleBufferDelegate(fanout, queue: fanout.queue)
    guard session.canAddOutput(videoOutput) else { fail(.startFailed, "the capture session refused video output") }
    session.addOutput(videoOutput)

    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let stopSources = [SIGINT, SIGTERM].map { number -> DispatchSourceSignal in
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      source.setEventHandler { stopAndExit(0) }
      source.resume()
      return source
    }

    let interruptions = [
      AVCaptureSession.runtimeErrorNotification, AVCaptureDevice.wasDisconnectedNotification,
    ].map { name in
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { notification in
        if name == AVCaptureDevice.wasDisconnectedNotification, notification.object as? AVCaptureDevice != device { return }
        report("USB capture ended: \(name.rawValue)")
        MainActor.assumeIsolated { stopAndExit(CaptureExit.interrupted.rawValue) }
      }
    }

    report("capture-source-uid \(device.uniqueID)")
    session.startRunning()
    DispatchQueue.main.asyncAfter(deadline: .now() + options.firstFrameTimeout) {
      if !fanout.queue.sync(execute: { fanout.hasStarted }) {
        session.stopRunning()
        fail(.noFrames, "no frame from the USB capture device was written; wake and unlock the device")
      }
    }
    // AVFoundation posts its notifications, the disconnect among them, from the main run loop, which
    // dispatchMain never runs. The main run loop also drains the main queue.
    withExtendedLifetime((stopSources, interruptions, fanout)) {
      while true { CFRunLoopRun() }
    }
  }
}
