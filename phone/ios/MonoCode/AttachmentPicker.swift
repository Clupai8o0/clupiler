import AVFoundation
import MonoCore
import PhotosUI
import SwiftUI

struct AttachmentPicker: View {
    let draft: AttachmentDraft
    @State private var photos = false
    @State private var camera = false
    @State private var files = false

    var body: some View {
        Menu {
            Button("Photos", systemImage: "photo.on.rectangle") { photos = true }
            Button("Take photo", systemImage: "camera") {
                guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
                    draft.problem(message: "The camera is unavailable. Choose a photo instead.")
                    return
                }
                Task {
                    if await AVCaptureDevice.requestAccess(for: .video) {
                        camera = true
                    } else {
                        draft.problem(message: "Allow camera access in Settings to take a photo.")
                    }
                }
            }
            Button("Files", systemImage: "folder") { files = true }
        } label: {
            Image(systemName: "plus")
                .font(.title2)
                .foregroundStyle(Mono.text)
                .frame(width: 44, height: 46)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Add attachment")
        .accessibilityIdentifier("attach")
        .sheet(isPresented: $photos) { PhotoPicker(draft: draft).ignoresSafeArea() }
        .fullScreenCover(isPresented: $camera) { CameraPicker(draft: draft).ignoresSafeArea() }
        .fileImporter(isPresented: $files, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): draft.importDocuments(urls)
            case .failure: draft.problem(message: "Couldn't open those files. Try again.")
            }
        }
    }
}

private struct PhotoPicker: UIViewControllerRepresentable {
    let draft: AttachmentDraft
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> PHPickerViewController {
        var options = PHPickerConfiguration()
        options.filter = .images
        options.selectionLimit = 20
        options.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: options)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let parent: PhotoPicker
        init(_ parent: PhotoPicker) { self.parent = parent }
        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            parent.dismiss()
            parent.draft.importPictures(results.map(\.itemProvider))
        }
    }
}

private struct CameraPicker: UIViewControllerRepresentable {
    let draft: AttachmentDraft
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = context.coordinator
        return camera
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            parent.dismiss()
            if let image = info[.originalImage] as? UIImage { parent.draft.importCamera(image) }
        }
    }
}

struct AttachmentStrip: View {
    let draft: AttachmentDraft
    let state: AttachmentState

    var body: some View {
        if !state.files.isEmpty || state.busy || state.error != nil {
            VStack(alignment: .leading, spacing: 6) {
                if !state.files.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(state.files, id: \.id) { file in
                                HStack(spacing: 2) {
                                    Text(verbatim: file.name).lineLimit(1).truncationMode(.middle)
                                        .frame(maxWidth: 170).padding(.leading, 12)
                                    Button { draft.remove(id: file.id) } label: {
                                        Image(systemName: "xmark").frame(width: 44, height: 44)
                                    }
                                    .accessibilityLabel("Remove \(file.name)")
                                    .accessibilityIdentifier("remove-file")
                                    .disabled(state.busy)
                                }
                                .background(Mono.surfaceRaised, in: .mono(16))
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("attachment-chip")
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                }
                if state.importing {
                    Text("Preparing files…")
                } else if state.uploading {
                    HStack {
                        Text("Uploading \(state.percent)%").monospacedDigit()
                        Button("Cancel", action: draft.cancel).accessibilityIdentifier("cancel-upload")
                    }
                } else if state.dispatching {
                    Text("Sending…")
                }
                if let error = state.error {
                    Text(verbatim: error).foregroundStyle(Mono.needsYou)
                }
            }
            .font(.subheadline)
            .foregroundStyle(Mono.text)
        }
    }
}
