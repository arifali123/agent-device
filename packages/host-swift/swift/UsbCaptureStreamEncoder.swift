import AVFoundation
import Foundation
import VideoToolbox

/// The limits of the live stream. The daemon sends the stream over a remote link, so it is smaller than
/// the native screen.
struct StreamSettings {
  let maxLongEdge: Int
  let maxFps: Int
  let bitsPerSecond: Int
}

/// Writes records to stdout on a thread of its own, so a reader that falls behind never holds the encoder,
/// the capture queue or another sink. At most `StreamBacklog.limit` bytes, plus one sample, wait for the
/// reader; the sink drops what does not fit.
final class StreamOutput {
  private let queue = DispatchQueue(label: "agent-device.ios-usb-capture.stream-output")
  private let lock = NSLock()
  private var backlog: StreamBacklog
  private var closed = false

  init(limit: Int) {
    backlog = StreamBacklog(limit: limit)
  }

  /// Whether the backlog refuses another sample.
  var isFull: Bool {
    lock.lock()
    defer { lock.unlock() }
    return closed || backlog.isFull
  }

  /// Queues the records of one sample, which the caller checked `isFull` for. `written` runs on the
  /// output thread with true once every record reached stdout, or false when the reader closed stdout.
  func enqueue(_ records: [Data], written: @escaping (Bool) -> Void) {
    let bytes = records.reduce(0) { $0 + $1.count }
    lock.lock()
    _ = backlog.admit(bytes)
    lock.unlock()
    queue.async { [self] in
      lock.lock()
      let skip = closed
      lock.unlock()
      let delivered = !skip && records.allSatisfy(Self.write)
      lock.lock()
      backlog.written(bytes)
      if !delivered { closed = true }
      lock.unlock()
      written(delivered)
    }
  }

  /// Waits up to `timeout` for the reader to take every queued record. Answers the bytes still queued.
  func drain(within timeout: TimeInterval) -> Int {
    let done = DispatchSemaphore(value: 0)
    queue.async { done.signal() }
    _ = done.wait(timeout: .now() + timeout)
    lock.lock()
    defer { lock.unlock() }
    return backlog.pending
  }

  /// Writes `data` whole and answers true, or answers false when the reader closed stdout.
  private static func write(_ data: Data) -> Bool {
    data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) -> Bool in
      guard var cursor = buffer.baseAddress else { return true }
      var remaining = buffer.count
      while remaining > 0 {
        let written = Darwin.write(STDOUT_FILENO, cursor, remaining)
        if written < 0 {
          if errno == EINTR { continue }
          return false
        }
        cursor += written
        remaining -= written
      }
      return true
    }
  }
}

/// Encodes the captured frames to H.264 and writes them to stdout as stream records.
///
/// Frames are scaled to `StreamSettings.maxLongEdge` and dropped above `StreamSettings.maxFps`. A source
/// frame of another size, as on rotation, ends the encoder session and starts one at the new size, whose
/// first frame is an IDR after a new description. The screen-capture source can stop sending frames
/// while the screen does not change, so the last frame is encoded again after `repeatAfter` without a
/// new one: a client that sees no bytes for a while closes the stream.
///
/// While the reader is behind by `backlogSeconds` of stream, frames are not encoded, and encoded ones are
/// dropped. The first frame after the reader catches up is a keyframe, so the client sees the stream jump
/// ahead and never decodes a frame whose reference it lost.
///
/// Members are touched only on the capture queue, except `gate`, `started`, `ended` and
/// `framesBacklogged`, which the encoder output and stream output threads also touch under `lock`.
final class H264StreamSink: CaptureSink {
  private static let repeatAfter: TimeInterval = 1
  private static let repeatCheckInterval: DispatchTimeInterval = .milliseconds(100)
  private static let keyframeInterval: TimeInterval = 2
  private static let backlogSeconds = 0.5
  private static let minimumBacklogBytes = 256 * 1024
  /// How long a stopping helper waits for the reader to take the last records.
  private static let drainTimeout: TimeInterval = 1

  private let settings: StreamSettings
  private let queue: DispatchQueue
  private let stop: SinkStop
  private let output: StreamOutput
  private let lock = NSLock()
  private var gate = StreamFormatGate()
  private var started = false
  private var ended = false
  private var framesBacklogged = 0

  private var session: VTCompressionSession?
  private var transfer: VTPixelTransferSession?
  private var sourceSize = (width: 0, height: 0)
  private var lastFrame: CVPixelBuffer?
  private var lastEncodedAt: TimeInterval = 0
  private var lastKeyframeAt: TimeInterval = 0
  private var lastTimestamp = CMTime.invalid
  private var repeatTimer: DispatchSourceTimer?
  private var framesEncoded = 0
  private var framesRepeated = 0
  private var framesOverRate = 0
  private var formatChanges = 0

  init(settings: StreamSettings, queue: DispatchQueue, stop: @escaping SinkStop) {
    self.settings = settings
    self.queue = queue
    self.stop = stop
    output = StreamOutput(
      limit: max(Int(Double(settings.bitsPerSecond / 8) * Self.backlogSeconds), Self.minimumBacklogBytes))
  }

  var hasStarted: Bool { locked { started } }

  func consume(_ sampleBuffer: CMSampleBuffer) {
    if locked({ ended }) { return }
    guard let source = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let now = ProcessInfo.processInfo.systemUptime
    // A frame up to a tenth of the interval early still counts, so a 60 fps source capped at 30 keeps
    // every second frame.
    if lastFrame != nil, now - lastEncodedAt < 0.9 / Double(settings.maxFps) {
      framesOverRate += 1
      return
    }
    let width = CVPixelBufferGetWidth(source)
    let height = CVPixelBufferGetHeight(source)
    if session == nil || width != sourceSize.width || height != sourceSize.height {
      if session != nil { formatChanges += 1 }
      guard startSession(sourceWidth: width, sourceHeight: height) else { return }
    }
    guard let session, let transfer, let pool = VTCompressionSessionGetPixelBufferPool(session) else {
      return failed("the stream encoder has no pixel buffer pool")
    }
    var scaled: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &scaled) == kCVReturnSuccess, let scaled else {
      return failed("the stream encoder could not allocate a frame")
    }
    let status = VTPixelTransferSessionTransferImage(transfer, from: source, to: scaled)
    guard status == noErr else { return failed("the stream encoder could not scale a frame (OSStatus \(status))") }
    lastFrame = scaled
    encode(scaled, at: now)
  }

  /// Ends the encoder after it delivered every frame it holds. Answers `noOutput` when no keyframe
  /// reached stdout.
  func finish() -> SinkFinish {
    repeatTimer?.cancel()
    repeatTimer = nil
    endSession()
    let unread = output.drain(within: Self.drainTimeout)
    if unread > 0 { report("the stream reader left \(unread) bytes unread") }
    let (outcome, backlogged): (SinkFinish, Int) = locked {
      ended = true
      return (started ? .finished : .noOutput, framesBacklogged)
    }
    report(
      "streamed \(framesEncoded) frames, \(framesRepeated) of them repeated; "
        + "dropped \(framesOverRate) over the frame rate and \(backlogged) while the reader was behind; "
        + "\(formatChanges) format changes")
    return outcome
  }

  /// Starts an encoder session for source frames of this size. The old session first delivers every
  /// frame it holds, so its frames reach stdout before the new description.
  private func startSession(sourceWidth: Int, sourceHeight: Int) -> Bool {
    endSession()
    let size = streamEncodedSize(width: sourceWidth, height: sourceHeight, maxLongEdge: settings.maxLongEdge)
    let imageAttributes: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
      kCVPixelBufferWidthKey as String: size.width,
      kCVPixelBufferHeightKey as String: size.height,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    var created: VTCompressionSession?
    let status = VTCompressionSessionCreate(
      allocator: nil, width: Int32(size.width), height: Int32(size.height),
      codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
      imageBufferAttributes: imageAttributes as CFDictionary, compressedDataAllocator: nil,
      outputCallback: nil, refcon: nil, compressionSessionOut: &created)
    guard status == noErr, let created else {
      failed("the stream encoder could not start at \(size.width)x\(size.height) (OSStatus \(status))")
      return false
    }
    let properties: [CFString: Any] = [
      kVTCompressionPropertyKey_RealTime: kCFBooleanTrue!,
      kVTCompressionPropertyKey_AllowFrameReordering: kCFBooleanFalse!,
      kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_High_AutoLevel,
      kVTCompressionPropertyKey_AverageBitRate: settings.bitsPerSecond,
      // Bytes per one second: the average rate with half of it again as headroom for a keyframe.
      kVTCompressionPropertyKey_DataRateLimits: [settings.bitsPerSecond / 8 * 3 / 2, 1] as CFArray,
      kVTCompressionPropertyKey_ExpectedFrameRate: settings.maxFps,
    ]
    for (key, value) in properties {
      let set = VTSessionSetProperty(created, key: key, value: value as CFTypeRef)
      guard set == noErr else {
        VTCompressionSessionInvalidate(created)
        failed("the stream encoder refused \(key) (OSStatus \(set))")
        return false
      }
    }
    VTCompressionSessionPrepareToEncodeFrames(created)
    if transfer == nil {
      var createdTransfer: VTPixelTransferSession?
      let transferStatus = VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &createdTransfer)
      guard transferStatus == noErr, let createdTransfer else {
        VTCompressionSessionInvalidate(created)
        failed("the stream encoder could not create a scaler (OSStatus \(transferStatus))")
        return false
      }
      transfer = createdTransfer
    }
    session = created
    sourceSize = (sourceWidth, sourceHeight)
    lastFrame = nil
    // The first frame of a session is a keyframe.
    lastKeyframeAt = ProcessInfo.processInfo.systemUptime
    startRepeating()
    return true
  }

  private func endSession() {
    guard let session else { return }
    VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
    VTCompressionSessionInvalidate(session)
    self.session = nil
  }

  private func startRepeating() {
    guard repeatTimer == nil else { return }
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.repeatCheckInterval, repeating: Self.repeatCheckInterval)
    timer.setEventHandler { [weak self] in self?.repeatIfIdle() }
    timer.resume()
    repeatTimer = timer
  }

  private func repeatIfIdle() {
    let now = ProcessInfo.processInfo.systemUptime
    guard let lastFrame, now - lastEncodedAt >= Self.repeatAfter, !locked({ ended }) else { return }
    if encode(lastFrame, at: now) { framesRepeated += 1 }
  }

  /// Encodes `frame`, or drops it while the reader is behind. Either way the frame takes its slot under
  /// the frame-rate cap and the repeat interval. Answers whether the frame was encoded.
  @discardableResult
  private func encode(_ frame: CVPixelBuffer, at now: TimeInterval) -> Bool {
    guard let session else { return false }
    if output.isFull {
      lastEncodedAt = now
      // The keyframe request makes the first frame encoded after the reader catches up a keyframe.
      locked {
        gate.dropped()
        framesBacklogged += 1
      }
      return false
    }
    // The stream carries no timestamps; the encoder's rate control needs them to rise.
    var timestamp = CMClockGetTime(CMClockGetHostTimeClock())
    if lastTimestamp.isValid, timestamp <= lastTimestamp {
      timestamp = lastTimestamp + CMTime(value: 1, timescale: 1_000_000)
    }
    lastTimestamp = timestamp
    // The helper forces every periodic keyframe itself, so a repeated frame counts toward the interval
    // and the encoder adds no keyframe of its own next to a forced one.
    let forceKeyframe = locked { gate.takeKeyframeRequest() } || now - lastKeyframeAt >= Self.keyframeInterval
    if forceKeyframe { lastKeyframeAt = now }
    let frameProperties = forceKeyframe ? [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue!] as CFDictionary : nil
    let status = VTCompressionSessionEncodeFrame(
      session, imageBuffer: frame, presentationTimeStamp: timestamp, duration: .invalid,
      frameProperties: frameProperties, infoFlagsOut: nil
    ) { [weak self] status, flags, sample in
      self?.encoded(status: status, flags: flags, sample: sample)
    }
    guard status == noErr else {
      failed("the stream encoder refused a frame (OSStatus \(status))")
      return false
    }
    lastEncodedAt = now
    framesEncoded += 1
    return true
  }

  /// Runs on the encoder's output thread.
  private func encoded(status: OSStatus, flags: VTEncodeInfoFlags, sample: CMSampleBuffer?) {
    guard status == noErr else { return failed("the stream encoder failed a frame (OSStatus \(status))") }
    guard !flags.contains(.frameDropped), let sample, let encoded = encodedSample(sample) else {
      locked { gate.dropped() }
      return
    }
    lock.lock()
    defer { lock.unlock() }
    if ended { return }
    // Only this thread adds to the backlog, so it cannot fill between this check and the enqueue.
    if output.isFull {
      gate.dropped()
      framesBacklogged += 1
      return
    }
    let accepted = gate.accept(encoded)
    if accepted.records.isEmpty { return }
    if let format = accepted.newFormat { report(format.statusLine) }
    let startsStream = encoded.isKeyframe
    output.enqueue(accepted.records) { [weak self] delivered in
      self?.written(delivered: delivered, startsStream: startsStream)
    }
  }

  /// Runs on the stream output thread.
  private func written(delivered: Bool, startsStream: Bool) {
    let closedNow: Bool = locked {
      if delivered {
        if startsStream { started = true }
        return false
      }
      if ended { return false }
      ended = true
      return true
    }
    guard closedNow else { return }
    report("the stream reader closed stdout")
    stop(nil)
  }

  private func encodedSample(_ sample: CMSampleBuffer) -> EncodedSample? {
    guard let format = CMSampleBufferGetFormatDescription(sample),
      let dataBuffer = CMSampleBufferGetDataBuffer(sample)
    else { return nil }
    let length = CMBlockBufferGetDataLength(dataBuffer)
    var data = Data(count: length)
    let copied = data.withUnsafeMutableBytes { bytes in
      CMBlockBufferCopyDataBytes(dataBuffer, atOffset: 0, dataLength: length, destination: bytes.baseAddress!)
    }
    guard copied == kCMBlockBufferNoErr else { return nil }
    let atoms = CMFormatDescriptionGetExtension(
      format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any]
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let notSync = attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false
    let dimensions = CMVideoFormatDescriptionGetDimensions(format)
    return EncodedSample(
      description: atoms?["avcC"] as? Data, isKeyframe: !notSync, data: data,
      format: StreamFormat(width: Int(dimensions.width), height: Int(dimensions.height)))
  }

  /// Fails the helper: with `startFailed` before the first keyframe reached stdout, and with
  /// `streamFailed` after.
  private func failed(_ message: String) {
    let wasStarted: Bool? = locked {
      if ended { return nil }
      ended = true
      return started
    }
    guard let wasStarted else { return }
    stop(SinkFailure(code: wasStarted ? .streamFailed : .startFailed, message: message))
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
