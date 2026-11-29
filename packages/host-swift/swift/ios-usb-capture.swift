import AVFoundation
import CoreMediaIO
import Foundation

/// Records the screen of an iPhone or iPad connected by USB cable to an H.264 MP4, through the
/// CoreMediaIO screen-capture device macOS exposes for it (the source QuickTime Player records).
///
/// Usage: `ios-usb-capture --device-name <name> --output <path> [--device-timeout-ms <n>]
/// [--first-frame-timeout-ms <n>] [--start-lock-timeout-ms <n>]`.
///
/// The output file exists only once the first frame was written, so its appearance is the readiness
/// signal. SIGINT or SIGTERM finishes the file and exits 0. A capture device names only the device
/// name, never its UDID, so the caller passes the name it resolved and a name two connected
/// devices share is refused rather than guessed.
///
/// Two helpers that discover and open capture devices at the same time can each receive the other
/// device's frames. With two iPhones connected, 4 of 6 simultaneous starts recorded the wrong phone
/// and 0 of 6 serialized starts did. Every helper of this user therefore holds one start lock from
/// discovery until its first frame is written. The lock file is in HOME, which the caller sets to
/// the Swift cache's private home that every daemon of this user shares.
///
/// Exit codes:
/// - 2: invalid arguments.
/// - 3: no capture device with that name appeared within the device timeout.
/// - 4: more than one capture device has that name.
/// - 5: the capture device sent no frame within the first-frame timeout.
/// - 6: macOS camera access is denied for the process that launched the recorder.
/// - 7: the capture device disconnected or the session failed after recording began; the file is finished.
/// - 8: the capture session or the writer could not start.
/// - 9: another helper held the start lock for the whole start-lock timeout.

enum CaptureExit: Int32 {
  case invalidArguments = 2
  case deviceNotFound = 3
  case deviceAmbiguous = 4
  case noFrames = 5
  case permissionDenied = 6
  case interrupted = 7
  case startFailed = 8
  case startBusy = 9
}

struct CaptureOptions {
  let deviceName: String
  let outputURL: URL
  let deviceTimeout: TimeInterval
  let firstFrameTimeout: TimeInterval
  let startLockTimeout: TimeInterval
}

func report(_ message: String) {
  FileHandle.standardError.write(Data((message + "\n").utf8))
}

func fail(_ code: CaptureExit, _ message: String) -> Never {
  report(message)
  exit(code.rawValue)
}

func parseOptions(_ arguments: [String]) -> CaptureOptions {
  var values: [String: String] = [:]
  var index = 1
  while index < arguments.count {
    let key = arguments[index]
    guard key.hasPrefix("--"), index + 1 < arguments.count else {
      fail(.invalidArguments, "invalid argument: \(key)")
    }
    values[key] = arguments[index + 1]
    index += 2
  }
  guard let name = values["--device-name"], !name.isEmpty,
    let output = values["--output"], !output.isEmpty
  else {
    fail(.invalidArguments, "--device-name and --output are required")
  }
  func milliseconds(_ key: String, _ fallback: Double) -> TimeInterval {
    guard let text = values[key] else { return fallback / 1000 }
    guard let value = Double(text), value > 0 else { fail(.invalidArguments, "invalid \(key)") }
    return value / 1000
  }
  return CaptureOptions(
    deviceName: name,
    outputURL: URL(fileURLWithPath: output),
    deviceTimeout: milliseconds("--device-timeout-ms", 10_000),
    firstFrameTimeout: milliseconds("--first-frame-timeout-ms", 10_000),
    startLockTimeout: milliseconds("--start-lock-timeout-ms", 25_000)
  )
}

/// The host-wide start lock. Exit releases it, so a helper that fails during start never strands it.
final class StartLock {
  private var descriptor: Int32 = -1

  func acquire(within timeout: TimeInterval) {
    guard let home = ProcessInfo.processInfo.environment["HOME"], !home.isEmpty else {
      fail(.startFailed, "HOME is not set, so the start lock has no location")
    }
    let path = (home as NSString).appendingPathComponent("ios-usb-capture-start.lock")
    let opened = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard opened >= 0 else {
      fail(.startFailed, "could not open the start lock \(path): \(String(cString: strerror(errno)))")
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
  CMIOObjectSetPropertyData(
    CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
    UInt32(MemoryLayout<UInt32>.size), &allow)
}

func ensureCameraAccess() {
  switch AVCaptureDevice.authorizationStatus(for: .video) {
  case .authorized:
    return
  case .notDetermined:
    let decided = DispatchSemaphore(value: 0)
    var granted = false
    AVCaptureDevice.requestAccess(for: .video) { answer in
      granted = answer
      decided.signal()
    }
    decided.wait()
    if !granted { fail(.permissionDenied, "macOS camera access was not granted") }
  default:
    fail(.permissionDenied, "macOS camera access is denied")
  }
}

func findCaptureDevice(named name: String, within timeout: TimeInterval) -> AVCaptureDevice {
  let deadline = Date().addingTimeInterval(timeout)
  while true {
    let matches = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.external], mediaType: .muxed, position: .unspecified
    ).devices.filter { $0.localizedName == name }
    if matches.count > 1 {
      fail(.deviceAmbiguous, "\(matches.count) USB capture devices are named \(name)")
    }
    if let device = matches.first { return device }
    if Date() >= deadline {
      fail(.deviceNotFound, "no USB capture device named \(name) appeared")
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.25))
  }
}

/// Owns the writer. Every member is touched only on `queue`.
final class CaptureWriter: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  let queue = DispatchQueue(label: "agent-device.ios-usb-capture")
  private let outputURL: URL
  private let startLock: StartLock
  private var writer: AVAssetWriter?
  private var input: AVAssetWriterInput?
  private var dimensions = CMVideoDimensions(width: 0, height: 0)
  private var framesWritten = 0
  private var framesResized = 0
  private var framesLate = 0
  private var finished = false

  init(outputURL: URL, startLock: StartLock) {
    self.outputURL = outputURL
    self.startLock = startLock
  }

  var hasStarted: Bool { writer != nil }

  func captureOutput(
    _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    if finished { return }
    guard let format = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
    let frameDimensions = CMVideoFormatDescriptionGetDimensions(format)
    if writer == nil { startWriting(dimensions: frameDimensions, at: sampleBuffer) }
    guard let input else { return }
    // An encoder session has one size; a rotated screen keeps the first size and its frames are dropped.
    guard frameDimensions.width == dimensions.width, frameDimensions.height == dimensions.height
    else {
      framesResized += 1
      return
    }
    if input.isReadyForMoreMediaData, input.append(sampleBuffer) {
      framesWritten += 1
      if framesWritten == 1 { startLock.release() }
    } else {
      framesLate += 1
    }
  }

  private func startWriting(dimensions frameDimensions: CMVideoDimensions, at sampleBuffer: CMSampleBuffer) {
    let created: AVAssetWriter
    do {
      created = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
    } catch {
      fail(.startFailed, "could not create the MP4 writer: \(error.localizedDescription)")
    }
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: Int(frameDimensions.width),
      AVVideoHeightKey: Int(frameDimensions.height),
    ]
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    videoInput.expectsMediaDataInRealTime = true
    guard created.canAdd(videoInput) else { fail(.startFailed, "the MP4 writer refused H.264 video") }
    created.add(videoInput)
    guard created.startWriting() else {
      fail(.startFailed, "the MP4 writer did not start: \(created.error?.localizedDescription ?? "unknown")")
    }
    created.startSession(atSourceTime: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    writer = created
    input = videoInput
    dimensions = frameDimensions
  }

  /// Finishes the file. Answers false when no frame was ever written or the writer failed.
  func finish() -> Bool {
    if finished { return writer != nil }
    finished = true
    guard let writer, let input else { return false }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    guard writer.status == .completed else {
      report("the MP4 writer failed: \(writer.error?.localizedDescription ?? "unknown")")
      return false
    }
    report(
      "recorded \(framesWritten) frames at \(dimensions.width)x\(dimensions.height); "
        + "dropped \(framesLate) the encoder was not ready for and \(framesResized) of another size")
    return true
  }
}

let options = parseOptions(CommandLine.arguments)
setvbuf(stdout, nil, _IOLBF, 0)
ensureCameraAccess()
let startLock = StartLock()
startLock.acquire(within: options.startLockTimeout)
allowScreenCaptureDevices()
let device = findCaptureDevice(named: options.deviceName, within: options.deviceTimeout)

let session = AVCaptureSession()
let deviceInput: AVCaptureDeviceInput
do {
  deviceInput = try AVCaptureDeviceInput(device: device)
} catch {
  fail(.startFailed, "could not open the USB capture device: \(error.localizedDescription)")
}
guard session.canAddInput(deviceInput) else { fail(.startFailed, "the capture session refused the device") }
session.addInput(deviceInput)

let captureWriter = CaptureWriter(outputURL: options.outputURL, startLock: startLock)
let videoOutput = AVCaptureVideoDataOutput()
videoOutput.alwaysDiscardsLateVideoFrames = false
videoOutput.videoSettings = [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
]
videoOutput.setSampleBufferDelegate(captureWriter, queue: captureWriter.queue)
guard session.canAddOutput(videoOutput) else { fail(.startFailed, "the capture session refused video output") }
session.addOutput(videoOutput)

func stopAndExit(_ code: Int32) -> Never {
  session.stopRunning()
  let wrote = captureWriter.queue.sync { captureWriter.finish() }
  exit(wrote ? code : CaptureExit.startFailed.rawValue)
}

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
    stopAndExit(CaptureExit.interrupted.rawValue)
  }
}

session.startRunning()
DispatchQueue.main.asyncAfter(deadline: .now() + options.firstFrameTimeout) {
  if !captureWriter.queue.sync(execute: { captureWriter.hasStarted }) {
    session.stopRunning()
    fail(.noFrames, "the USB capture device sent no frame; wake and unlock the device")
  }
}
print("capturing \(options.deviceName)")
withExtendedLifetime((stopSources, interruptions)) { dispatchMain() }
