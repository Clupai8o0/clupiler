import ImageIO
import MonoCore
import UIKit
import UniformTypeIdentifiers

nonisolated enum PhotoImport {
    static let maximum = 20 * 1024 * 1024
    static let pngLimit = 4 * 1024 * 1024

    enum Failure: Error {
        case unreadable, tooLarge
    }

    static func thumbnail(_ url: URL, side: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: side,
            kCGImageSourceShouldCacheImmediately: true
        ] as CFDictionary)
    }

    static func encode(_ image: CGImage, png: Bool, to output: URL, name: String) throws -> (String, String) {
        func write(_ type: UTType) throws {
            guard let destination = CGImageDestinationCreateWithURL(output as CFURL, type.identifier as CFString, 1, nil)
            else { throw Failure.unreadable }
            // Only the oriented pixels go into a new image. Don't copy EXIF, GPS or thumbnails.
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.89] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw Failure.unreadable }
        }
        let stem = (name as NSString).deletingPathExtension
        if png {
            try write(.png)
            if let size = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= pngLimit {
                return (stem + ".png", "image/png")
            }
            try FileManager.default.removeItem(at: output)
        }
        try write(.jpeg)
        return (stem + ".jpg", "image/jpeg")
    }

    static func save(_ url: URL, to output: URL, photo: Bool, name: String? = nil) throws -> (String, String) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        // A URL remembers the size it saw first, and the file may have grown since.
        var fresh = url
        fresh.removeAllCachedResourceValues()
        let info = try fresh.resourceValues(forKeys: [.fileSizeKey, .isDirectoryKey, .contentTypeKey])
        guard info.isDirectory != true, let size = info.fileSize else { throw Failure.unreadable }
        guard size <= maximum else { throw Failure.tooLarge }
        let name = name ?? url.lastPathComponent
        let type = info.contentType ?? UTType(filenameExtension: url.pathExtension)
        if photo || type == .png || type == .jpeg || type?.conforms(to: .heif) == true || type == .heic {
            guard let image = thumbnail(url, side: 2000) else { throw Failure.unreadable }
            let isPNG = type == .png || CGImageSourceCreateWithURL(url as CFURL, nil)
                .flatMap(CGImageSourceGetType).map { $0 as String == UTType.png.identifier } == true
            return try encode(image, png: isPNG && size <= pngLimit, to: output, name: name)
        }
        try FileManager.default.copyItem(at: url, to: output)
        return (name, type?.preferredMIMEType ?? "application/octet-stream")
    }

    static func camera(_ image: UIImage, to output: URL) throws -> (String, String) {
        let scale = min(1, 2000 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let upright = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let pixels = upright.cgImage else { throw Failure.unreadable }
        return try encode(pixels, png: false, to: output, name: "Photo")
    }
}

extension AttachmentDraft {
    func importDocuments(_ urls: [URL]) {
        receive(urls.count) { index, output in
            try await Task.detached { try PhotoImport.save(urls[index], to: output, photo: false) }.value
        }
    }

    func importCamera(_ image: UIImage) {
        receive(1) { _, output in
            try await Task.detached { try PhotoImport.camera(image, to: output) }.value
        }
    }

    func importPictures(_ providers: [NSItemProvider]) {
        receive(providers.count) { index, output in
            let provider = providers[index]
            let name = provider.suggestedName
            // The picker removes its temporary URL as soon as this callback returns.
            return try await withCheckedThrowingContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                    continuation.resume(with: Result {
                        guard let url else { throw PhotoImport.Failure.unreadable }
                        return try PhotoImport.save(url, to: output, photo: true, name: name)
                    })
                }
            }
        }
    }

    private func receive(_ count: Int, load: @escaping @MainActor (Int, URL) async throws -> (String, String)) {
        guard begin(count: Int32(count)) else { return }
        Task {
            defer { finishImport() }
            do {
                for index in 0..<count {
                    guard let path = destination() else { throw PhotoImport.Failure.unreadable }
                    let (name, mime) = try await load(index, URL(filePath: path))
                    added(name: name, mimeType: mime)
                    if state.value.error != nil { break }
                }
            } catch PhotoImport.Failure.tooLarge {
                problem(message: "Choose a file of 20 MB or less.")
            } catch {
                problem(message: "Couldn't read this file. Try choosing it again.")
            }
        }
    }
}
