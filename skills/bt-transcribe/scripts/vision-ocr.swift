// bt-transcribe's optional on-screen text reader (macOS only): runs Apple's Vision text recognizer on each image given
// on the command line and prints one JSON object per image, with every recognized line, its confidence and its box as
// fractions of the image (origin at the top left). bt-transcribe compiles it once into its cache with swiftc.
//
//   vision-ocr <image> [<image> ...]
//
// Accurate on sharp text (code editors, Inspector panels at 1080p and up, titles); weak on small blurred text, where
// the agent's own reading of a zoomed crop is better.
import AppKit
import Foundation
import Vision

/// One recognized line of text.
struct RecognizedLine: Codable {
    let text: String
    let confidence: Float
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

/// Everything recognized in one image.
struct ImageResult: Codable {
    let file: String
    let lines: [RecognizedLine]
    let error: String?
}

/// Recognizes the text in one image file.
/// - Parameter path: The image path.
/// - Returns: The recognized lines, or an error message.
func recognizeText(in path: String) -> ImageResult {
    guard let image = NSImage(contentsOfFile: path),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ImageResult(file: path, lines: [], error: "cannot read image")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    // Language correction "fixes" identifiers and numbers into dictionary words, so it stays off for UI and code.
    request.usesLanguageCorrection = false
    do {
        try VNImageRequestHandler(cgImage: cgImage, options: [:]).perform([request])
    } catch {
        return ImageResult(file: path, lines: [], error: error.localizedDescription)
    }
    let lines = (request.results ?? []).compactMap { observation -> RecognizedLine? in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return RecognizedLine(
            text: candidate.string,
            confidence: candidate.confidence,
            x: Double(box.minX),
            y: Double(1 - box.maxY),
            width: Double(box.width),
            height: Double(box.height)
        )
    }
    return ImageResult(file: path, lines: lines, error: nil)
}

let encoder = JSONEncoder()
for path in CommandLine.arguments.dropFirst() {
    if let data = try? encoder.encode(recognizeText(in: path)), let json = String(data: data, encoding: .utf8) {
        print(json)
    }
}
