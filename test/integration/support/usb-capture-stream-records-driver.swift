import Foundation

/// Runs `UsbCaptureStreamRecords.swift` for a test. Reads one JSON operation per stdin line and prints
/// one JSON answer per line. Bytes travel as lowercase hex. One `StreamFormatGate` lives across lines.
///
/// - `{"op":"record","tag":n,"payload":hex}` answers `{"record":hex}`.
/// - `{"op":"size","width":n,"height":n,"maxLongEdge":n}` answers `{"width":n,"height":n}`.
/// - `{"op":"sample","description":hex|null,"keyframe":bool,"data":hex,"width":n,"height":n}` answers
///   `{"records":[hex],"status":line|null}`.
/// - `{"op":"dropped"}` answers `{}`.
/// - `{"op":"takeKeyframeRequest"}` answers `{"requested":bool}`.
/// - `{"op":"backlog","limit":n}` starts an empty `StreamBacklog` and answers `{}`.
/// - `{"op":"admit","bytes":n}` answers `{"admitted":bool,"pending":n}`.
/// - `{"op":"written","bytes":n}` answers `{"pending":n}`.
@main
enum UsbCaptureStreamRecordsDriver {
  static func main() {
    var gate = StreamFormatGate()
    var backlog = StreamBacklog(limit: 0)
    while let line = readLine() {
      let operation = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]
      let answer: [String: Any]
      switch operation["op"] as? String {
      case "record":
        let tag = StreamRecordTag(rawValue: UInt8(operation["tag"] as! Int))!
        answer = ["record": hex(streamRecord(tag, bytes(operation["payload"])!))]
      case "size":
        let size = streamEncodedSize(
          width: operation["width"] as! Int, height: operation["height"] as! Int,
          maxLongEdge: operation["maxLongEdge"] as! Int)
        answer = ["width": size.width, "height": size.height]
      case "sample":
        let output = gate.accept(
          EncodedSample(
            description: bytes(operation["description"]), isKeyframe: operation["keyframe"] as! Bool,
            data: bytes(operation["data"])!,
            format: StreamFormat(width: operation["width"] as! Int, height: operation["height"] as! Int)))
        answer = [
          "records": output.records.map(hex),
          "status": output.newFormat.map { $0.statusLine as Any } ?? NSNull(),
        ]
      case "dropped":
        gate.dropped()
        answer = [:]
      case "takeKeyframeRequest":
        answer = ["requested": gate.takeKeyframeRequest()]
      case "backlog":
        backlog = StreamBacklog(limit: operation["limit"] as! Int)
        answer = [:]
      case "admit":
        let admitted = backlog.admit(operation["bytes"] as! Int)
        answer = ["admitted": admitted, "pending": backlog.pending]
      case "written":
        backlog.written(operation["bytes"] as! Int)
        answer = ["pending": backlog.pending]
      default:
        fputs("unknown operation: \(line)\n", stderr)
        exit(2)
      }
      let encoded = try! JSONSerialization.data(withJSONObject: answer, options: [.sortedKeys])
      print(String(decoding: encoded, as: UTF8.self))
    }
  }
}

func hex(_ data: Data) -> String {
  data.map { String(format: "%02x", $0) }.joined()
}

func bytes(_ value: Any?) -> Data? {
  guard let text = value as? String else { return nil }
  var data = Data()
  var index = text.startIndex
  while index < text.endIndex {
    let next = text.index(index, offsetBy: 2)
    data.append(UInt8(text[index..<next], radix: 16)!)
    index = next
  }
  return data
}
