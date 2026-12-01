import Foundation

/// The records of the live stream, and the rules that decide which encoded samples reach it. This file
/// imports only Foundation, so a test compiles it without a capture device or an encoder.
///
/// Each record is a big-endian `u32` length that counts the tag and the payload, a `u8` tag, and the
/// payload. A client skips a tag it does not know, so the tag numbers are fixed.

enum StreamRecordTag: UInt8 {
  /// The raw `avcC` record of the format description that the frames after it use.
  case description = 1
  /// An IDR frame as VideoToolbox gives it: length-prefixed NAL units, not Annex B.
  case keyframe = 2
  /// A frame that depends on the frames before it, in the same encoding.
  case deltaFrame = 3
}

func streamRecord(_ tag: StreamRecordTag, _ payload: Data) -> Data {
  let length = UInt32(1 + payload.count)
  var record = Data(capacity: 5 + payload.count)
  record.append(contentsOf: [
    UInt8(truncatingIfNeeded: length >> 24), UInt8(truncatingIfNeeded: length >> 16),
    UInt8(truncatingIfNeeded: length >> 8), UInt8(truncatingIfNeeded: length),
  ])
  record.append(tag.rawValue)
  record.append(payload)
  return record
}

/// The size the stream encodes a source frame at: the source size scaled down, aspect kept, until its
/// long edge is at most `maxLongEdge`, and each side rounded down to an even number for 4:2:0 chroma.
/// A source that already fits is not scaled up.
func streamEncodedSize(width: Int, height: Int, maxLongEdge: Int) -> (width: Int, height: Int) {
  let longEdge = max(width, height)
  let scale = longEdge > maxLongEdge ? Double(maxLongEdge) / Double(longEdge) : 1
  func side(_ length: Int) -> Int { max(2, Int((Double(length) * scale).rounded()) & ~1) }
  return (side(width), side(height))
}

/// The bytes queued for stdout that the reader has not taken yet. A sample is admitted only while the
/// backlog is under its limit, so a reader that falls behind loses whole samples, never part of one, and
/// the backlog never exceeds the limit by more than one sample. A sample larger than the limit is still
/// admitted into an empty backlog.
struct StreamBacklog {
  let limit: Int
  private(set) var pending = 0

  var isFull: Bool { pending >= limit }

  mutating func admit(_ bytes: Int) -> Bool {
    if isFull { return false }
    pending += bytes
    return true
  }

  mutating func written(_ bytes: Int) {
    pending -= bytes
  }
}

/// The encoded size and orientation of the frames after a description. The orientation comes from the
/// size: the capture source rotates its frames with the screen, and names no rotation of its own.
struct StreamFormat: Equatable {
  let width: Int
  let height: Int

  var orientation: String { height >= width ? "portrait" : "landscape" }

  /// The status line that the helper prints on stderr when the format starts and on every change.
  var statusLine: String { "stream-format \(width)x\(height) \(orientation)" }
}

/// One sample that the encoder produced, with the format description it was encoded in.
struct EncodedSample {
  /// The `avcC` record of the sample's format description, or nil when it has none.
  let description: Data?
  let isKeyframe: Bool
  let data: Data
  let format: StreamFormat
}

/// What reaches the stream for one encoded sample: the records to write, in order, and the new format
/// when its records start one.
struct StreamGateOutput: Equatable {
  let records: [Data]
  let newFormat: StreamFormat?
}

/// Decides which encoded samples reach the stream, so a client that resets its decoder on each
/// description can decode every frame it receives:
/// - A description precedes the first frame, and precedes every keyframe whose `avcC` differs from the
///   last description sent. A keyframe is an IDR, so the decoder can start there.
/// - No frame is written before its description: a delta frame whose `avcC` differs from the last
///   description sent is dropped.
/// - After a dropped sample, delta frames are dropped until the next keyframe, because they refer to
///   the frame that is missing. Each dropped sample requests a keyframe from the encoder.
struct StreamFormatGate {
  private(set) var sentDescription: Data?
  private(set) var sentFormat: StreamFormat?
  private var awaitingKeyframe = true
  private var keyframeRequested = false

  mutating func accept(_ sample: EncodedSample) -> StreamGateOutput {
    guard let description = sample.description else { return drop() }
    let describes = description != sentDescription
    if !sample.isKeyframe && (describes || awaitingKeyframe) { return drop() }
    var records: [Data] = []
    var newFormat: StreamFormat?
    if describes {
      records.append(streamRecord(.description, description))
      sentDescription = description
      if sample.format != sentFormat {
        newFormat = sample.format
        sentFormat = sample.format
      }
    }
    records.append(streamRecord(sample.isKeyframe ? .keyframe : .deltaFrame, sample.data))
    if sample.isKeyframe { awaitingKeyframe = false }
    return StreamGateOutput(records: records, newFormat: newFormat)
  }

  /// Records a sample that the encoder dropped, or that never reached the stream.
  mutating func dropped() {
    awaitingKeyframe = true
    keyframeRequested = true
  }

  /// Whether the next frame must be a keyframe. Answers true once per request.
  mutating func takeKeyframeRequest() -> Bool {
    defer { keyframeRequested = false }
    return keyframeRequested
  }

  private mutating func drop() -> StreamGateOutput {
    dropped()
    return StreamGateOutput(records: [], newFormat: nil)
  }
}
