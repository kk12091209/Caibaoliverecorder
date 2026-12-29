// Read-only macOS acceptance check. Never opens the user's photo library.
import Foundation
import AppKit
import AVFoundation
import ImageIO
import Photos

struct InvalidPair: Error, CustomStringConvertible {
    let description: String
    init(_ text: String) { description = text }
}

@main struct VerifyPair {
    @MainActor static func verify(_ photo: URL, _ movie: URL) async throws {
        // PhotoKit on macOS also needs AppKit linked to report the live photo size.
        guard let decoded = NSImage(contentsOf: photo), decoded.isValid,
              let source = CGImageSourceCreateWithURL(photo as CFURL, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
              let maker = properties[kCGImagePropertyMakerAppleDictionary as String] as? [String: Any],
              let id = maker["17"] as? String, UUID(uuidString: id) != nil,
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { throw InvalidPair("Missing Apple image identifier or invalid JPEG") }

        let asset = AVURLAsset(url: movie)
        let metadata = try await asset.load(.metadata)
        let contents = AVMetadataItem.metadataItems(from: metadata, filteredByIdentifier: .quickTimeMetadataContentIdentifier)
        guard contents.count == 1, try await contents[0].load(.stringValue) == id
        else { throw InvalidPair("The image and movie identifiers do not match") }
        let duration = try await asset.load(.duration).seconds
        let tracks = try await asset.loadTracks(withMediaType: .metadata)
        guard tracks.count == 1, try await asset.loadTracks(withMediaType: .video).count == 1
        else { throw InvalidPair("Expected one video and one metadata track") }

        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: tracks[0], outputSettings: nil)
        guard reader.canAdd(output) else { throw InvalidPair("Unsupported metadata track") }
        reader.add(output)
        let adaptor = AVAssetReaderOutputMetadataAdaptor(assetReaderTrackOutput: output)
        guard reader.startReading(), let group = adaptor.nextTimedMetadataGroup(),
              group.items.count == 1,
              group.items[0].identifier?.rawValue == "mdta/com.apple.quicktime.still-image-time",
              try await group.items[0].load(.numberValue)?.intValue == 0,
              group.timeRange.start.seconds >= 0, group.timeRange.start.seconds < duration,
              group.timeRange.duration.seconds > 0,
              adaptor.nextTimedMetadataGroup() == nil, reader.status == .completed
        else { throw InvalidPair("Missing or invalid still image marker") }
        let audio = try await asset.loadTracks(withMediaType: .audio).count
        let live: PHLivePhoto = try await withCheckedThrowingContinuation { continuation in
            PHLivePhoto.request(withResourceFileURLs: [photo, movie], placeholderImage: nil,
                                targetSize: CGSize(width: image.width, height: image.height), contentMode: .aspectFit) { result, info in
                if info[PHLivePhotoInfoIsDegradedKey] as? Bool == true { return }
                if let error = info[PHLivePhotoInfoErrorKey] as? Error {
                    continuation.resume(throwing: error)
                } else if let result {
                    continuation.resume(returning: result)
                } else {
                    continuation.resume(throwing: InvalidPair("PhotoKit did not return a complete Live Photo"))
                }
            }
        }
        let resources = PHAssetResource.assetResources(for: live)
        guard resources.contains(where: { $0.type == .photo }),
              resources.contains(where: { $0.type == .pairedVideo }),
              Int(live.size.width) == image.width, Int(live.size.height) == image.height
        else { throw InvalidPair("Unexpected PhotoKit resource types or image dimensions") }
        print("PHLivePhoto OK  \(image.width) × \(image.height)  video=\(duration)s  audioTracks=\(audio)  still=\(group.timeRange.start.seconds)s")
    }

    static func main() async {
        guard CommandLine.arguments.count == 3 else {
            print("Usage: verify-live-photo photo.jpg movie.mov")
            exit(2)
        }
        do {
            try await verify(URL(fileURLWithPath: CommandLine.arguments[1]), URL(fileURLWithPath: CommandLine.arguments[2]))
        } catch {
            print("Live Photo validation failed: \(error)")
            exit(1)
        }
    }
}
