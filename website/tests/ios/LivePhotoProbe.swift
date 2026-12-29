// Simulator-only acceptance test. Use only the offline fixture created by
// verify-live-photo.mjs on a disposable device. Never link into a device app.
#if !targetEnvironment(simulator) || !os(iOS)
#error("This test requires an isolated iOS simulator.")
#endif
import UIKit
import Photos
import PhotosUI
import CryptoKit

@main final class LivePhotoProbe: UIResponder, UIApplicationDelegate, PHLivePhotoViewDelegate {
    var window: UIWindow?
    let report = UILabel()
    let player = PHLivePhotoView()
    var started: CFTimeInterval?
    var summary = ""

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let controller = UIViewController()
        window.rootViewController = controller
        let view = controller.view!
        view.backgroundColor = .systemBackground
        report.numberOfLines = 0
        report.font = .monospacedSystemFont(ofSize: 15, weight: .medium)
        report.text = "Checking synthetic pair"
        player.contentMode = .scaleAspectFit
        player.isMuted = true
        player.delegate = self
        for child in [player, report] {
            child.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(child)
        }
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            player.leadingAnchor.constraint(equalTo: area.leadingAnchor, constant: 12),
            player.trailingAnchor.constraint(equalTo: area.trailingAnchor, constant: -12),
            player.topAnchor.constraint(equalTo: area.topAnchor, constant: 12),
            player.heightAnchor.constraint(equalTo: area.heightAnchor, multiplier: 0.62),
            report.leadingAnchor.constraint(equalTo: player.leadingAnchor),
            report.trailingAnchor.constraint(equalTo: player.trailingAnchor),
            report.topAnchor.constraint(equalTo: player.bottomAnchor, constant: 16)
        ])
        self.window = window
        window.makeKeyAndVisible()
        Task {
            do { try await check() }
            catch { fail(String(describing: error)) }
        }
        return true
    }

    func fail(_ message: String) {
        report.text = "FAIL  " + message
        report.textColor = .systemRed
    }

    func check() async throws {
        guard let device = ProcessInfo.processInfo.environment["SIMULATOR_DEVICE_NAME"],
              device.hasPrefix("Caibao-LivePhoto-Check-"),
              let still = Bundle.main.url(forResource: "Live", withExtension: "jpg"),
              let motion = Bundle.main.url(forResource: "Live", withExtension: "mov")
        else { return fail("Use an isolated Caibao-LivePhoto-Check- simulator and synthetic fixtures") }
        guard await PHPhotoLibrary.requestAuthorization(for: .readWrite) == .authorized
        else { return fail("Test library unavailable") }

        // The only write is one new asset. Read back that identifier only.
        let library = PHPhotoLibrary.shared()
        var saved: String?
        try library.performChangesAndWait {
            let request = PHAssetCreationRequest.forAsset()
            request.addResource(with: .photo, fileURL: still, options: nil)
            request.addResource(with: .pairedVideo, fileURL: motion, options: nil)
            saved = request.placeholderForCreatedAsset?.localIdentifier
        }
        guard let saved, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [saved], options: nil).firstObject,
              asset.mediaType == .image, asset.mediaSubtypes.contains(.photoLive)
        else { return fail("Not returned as one photoLive asset") }
        let resources = PHAssetResource.assetResources(for: asset)
        for (role, original) in [(PHAssetResourceType.photo, still), (.pairedVideo, motion)] {
            guard let resource = resources.first(where: { $0.type == role }) else { return fail("Missing component") }
            let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: copy) }
            try await PHAssetResourceManager.default().writeData(for: resource, toFile: copy, options: nil)
            let before = try SHA256.hash(data: Data(contentsOf: original))
            let after = try SHA256.hash(data: Data(contentsOf: copy))
            guard before == after else { return fail("Original bytes differ after import") }
        }
        summary = "PhotoKit · iOS " + UIDevice.current.systemVersion +
            "\n1 photoLive asset · \(asset.pixelWidth) × \(asset.pixelHeight)\nJPEG + MOV · both SHA-256 verified"
        report.text = summary
        let options = PHLivePhotoRequestOptions()
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = false
        PHImageManager.default().requestLivePhoto(for: asset, targetSize: PHImageManagerMaximumSize,
                contentMode: .aspectFit, options: options) { live, info in
            if info?[PHImageResultIsDegradedKey] as? Bool == true { return }
            guard let live else { return self.fail("Cannot read live asset") }
            self.player.livePhoto = live
            self.player.startPlayback(with: .full)
        }
    }

    func livePhotoView(_ livePhotoView: PHLivePhotoView, willBeginPlaybackWith playbackStyle: PHLivePhotoViewPlaybackStyle) {
        if playbackStyle == .full { started = CACurrentMediaTime() }
    }
    func livePhotoView(_ livePhotoView: PHLivePhotoView, didEndPlaybackWith playbackStyle: PHLivePhotoViewPlaybackStyle) {
        guard let started, playbackStyle == .full else { return }
        let elapsed = CACurrentMediaTime() - started
        guard elapsed > 1.75 else { return fail("Playback ended early") }
        report.text = summary + String(format: "\nPASS · full playback %.2f s", elapsed)
        report.textColor = .systemGreen
    }
}
