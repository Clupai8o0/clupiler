import ImageIO
import MonoCore
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import MonoCode

nonisolated final class PhotoImportTests: XCTestCase {
    @MainActor private func pixels(width: Int, height: Int) throws -> CGImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: width, height: height)
        let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(origin: .zero, size: size))
        }
        return try XCTUnwrap(image.cgImage)
    }

    @MainActor func testSmallScreenshotStaysPNGAndIsResized() throws {
        let original = URL.temporaryDirectory.appending(path: UUID().uuidString + ".png")
        let saved = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer {
            try? FileManager.default.removeItem(at: original)
            try? FileManager.default.removeItem(at: saved)
        }
        let screen = try pixels(width: 1200, height: 2400)
        try UIImage(cgImage: screen).pngData()?.write(to: original)
        let result = try PhotoImport.save(original, to: saved, photo: true)
        XCTAssertEqual(result.1, "image/png")
        let image = try XCTUnwrap(UIImage(contentsOfFile: saved.path)?.cgImage)
        XCTAssertEqual(image.width, 1000)
        XCTAssertEqual(image.height, 2000)
    }

    @MainActor func testCameraAndImportedPhotosAreUprightAndDoNotCarryLocation() throws {
        let pixels = try pixels(width: 800, height: 400)
        for type in [UTType.jpeg, .heic] {
            let file = URL.temporaryDirectory.appending(path: UUID().uuidString + "." + type.preferredFilenameExtension!)
            let saved = URL.temporaryDirectory.appending(path: UUID().uuidString)
            defer {
                try? FileManager.default.removeItem(at: file)
                try? FileManager.default.removeItem(at: saved)
            }
            guard let destination = CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil)
            else { throw XCTSkip("This device cannot encode \(type.identifier) fixtures") }
            CGImageDestinationAddImage(destination, pixels, [
                kCGImagePropertyOrientation: 6,
                kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 20, kCGImagePropertyGPSLatitudeRef: "N"]
            ] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { throw XCTSkip("Fixture encoder unavailable") }
            let result = try PhotoImport.save(file, to: saved, photo: true)
            XCTAssertTrue(result.0.hasSuffix(".jpg"))
            XCTAssertEqual(result.1, "image/jpeg")
            let source = try XCTUnwrap(CGImageSourceCreateWithURL(saved as CFURL, nil))
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]
            XCTAssertNil(properties?[kCGImagePropertyGPSDictionary as String])
            let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            XCTAssertEqual(image.width, 400)
            XCTAssertEqual(image.height, 800)
            try FileManager.default.removeItem(at: saved)
            let camera = UIImage(cgImage: pixels, scale: 1, orientation: .right)
            _ = try PhotoImport.camera(camera, to: saved)
            XCTAssertEqual(UIImage(contentsOfFile: saved.path)?.cgImage?.height, 800)
        }
    }

    func testDocumentsAreCopiedExactlyAndTooLargeFilesAreRefused() throws {
        let file = URL.temporaryDirectory.appending(path: UUID().uuidString + ".txt")
        let saved = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer {
            try? FileManager.default.removeItem(at: file)
            try? FileManager.default.removeItem(at: saved)
        }
        let content = Data("test document".utf8)
        try content.write(to: file)
        let result = try PhotoImport.save(file, to: saved, photo: false)
        XCTAssertEqual(result.0, file.lastPathComponent)
        XCTAssertEqual(try Data(contentsOf: saved), content)
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: UInt64(PhotoImport.maximum + 1))
        try handle.close()
        XCTAssertThrowsError(try PhotoImport.save(file, to: saved, photo: false)) { error in
            guard case PhotoImport.Failure.tooLarge = error else { return XCTFail("Expected size warning") }
        }
    }

    @MainActor func testPictureWithoutTextEntersTheQueueAndRemovesDraftCopy() throws {
        let model = FakePhoneModel(initialScreen: ScreenChats.shared, initialLink: LinkOnline.shared)
        model.openChat(chat: try XCTUnwrap(model.feed.value.working.first))
        let chat = try XCTUnwrap(model.screen.value as? ScreenChat)
        let composer = ComposerState(model: model, chat: chat, feed: TranscriptFeed(tap: nil))
        XCTAssertTrue(composer.files.begin(count: 1))
        let path = try XCTUnwrap(composer.files.destination())
        try Data("png".utf8).write(to: URL(filePath: path))
        composer.files.added(name: "screen.png", mimeType: "image/png")
        composer.files.finishImport()
        composer.send()
        XCTAssertEqual(model.session.value?.meta.queuedMessages.last?.attachments.first?.name, "screen.png")
        XCTAssertFalse(FileManager.default.fileExists(atPath: path))
    }
}
