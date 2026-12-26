import AVFoundation
import SwiftUI
import UIKit

/// Apple's camera over the whole screen, for one photo. "Use Photo" hands it on as a JPEG.
struct ComposerCamera: UIViewControllerRepresentable {
    let taken: (Data) -> Void
    @Environment(\.dismiss) private var dismiss

    /// This iPhone has one. A simulator doesn't, and asked for it there, Apple's camera crashes.
    static var isThere: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {
        context.coordinator.camera = self
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        fileprivate var camera: ComposerCamera

        init(_ camera: ComposerCamera) { self.camera = camera }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            let photo = info[.originalImage] as? UIImage
            if let jpeg = photo?.jpegData(compressionQuality: 0.9) { camera.taken(jpeg) }
            camera.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { camera.dismiss() }
    }
}

extension ComposerCamera {
    /// Call it before showing the camera. After a no, now or once before, the line above the field leads to Settings.
    static func mayOpen() async -> Bool {
        let access: ComposerCameraAccess = switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: .granted
        case .notDetermined: .unasked
        default: .refused
        }
        return await access.opens { await AVCaptureDevice.requestAccess(for: .video) }
    }
}

/// What you answered when iOS asked whether Zeros may use the camera. It asks the first time and never again.
nonisolated enum ComposerCameraAccess {
    case unasked, granted, refused

    func opens(ask: () async -> Bool) async -> Bool {
        switch self {
        case .granted: true
        case .refused: false
        case .unasked: await ask()
        }
    }
}

/// The line when `mayOpen` says no.
struct ComposerCameraOffLine: View {
    var body: some View { ComposerSettingsLine(text: String(localized: "The camera is off for Zeros")) }
}
