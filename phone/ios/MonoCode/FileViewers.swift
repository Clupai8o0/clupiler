import AVKit
import MonoCore
import PDFKit
import SwiftUI

struct FileViewer: View
{
    let asset: FileAsset
    let model: FilesModel
    let path: String

    var body: some View {
        let url = URL(filePath: asset.path)
        switch asset.kind {
        case .image:
            FileImage(url: url)
        case .pdf:
            FilePDF(url: url)
        case .video, .audio:
            FileMedia(url: url)
        case .html:
            FileWeb(asset: asset, model: model, path: path)
        case .other:
            VStack(spacing: 0) {
                PageNote(text: "This kind of file opens in another app")
                ShareLink(item: url) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
                .buttonStyle(PrimaryButtonStyle())
                .padding(.horizontal, 32)
            }
        }
    }
}

private struct FileImage: View
{
    let url: URL
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                ZoomImage(image: image)
                    .accessibilityLabel(url.lastPathComponent)
                    .accessibilityIdentifier("file-image")
            } else if failed {
                PageNote(text: "This picture can’t be shown here")
            } else {
                PageSpinner()
            }
        }
        .task {
            image = await Self.decode(url)
            failed = image == nil
        }
    }

    @concurrent private static func decode(_ url: URL) async -> UIImage?
    {
        PhotoImport.thumbnail(url, side: 3000).map { UIImage(cgImage: $0) }
    }
}

private struct ZoomImage: UIViewRepresentable
{
    let image: UIImage

    func makeUIView(context: Context) -> Canvas
    {
        Canvas(image: image)
    }

    func updateUIView(_ view: Canvas, context: Context)
    {
    }

    final class Canvas: UIScrollView, UIScrollViewDelegate
    {
        private let picture: UIImageView
        private var fitted = CGSize.zero

        init(image: UIImage)
        {
            picture = UIImageView(image: image)
            super.init(frame: .zero)
            delegate = self
            maximumZoomScale = 6
            contentInsetAdjustmentBehavior = .never
            showsVerticalScrollIndicator = false
            showsHorizontalScrollIndicator = false
            addSubview(picture)
            let tap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom))
            tap.numberOfTapsRequired = 2
            addGestureRecognizer(tap)
            isAccessibilityElement = true
            accessibilityTraits = .image
        }

        @available(*, unavailable)
        required init?(coder: NSCoder)
        {
            fatalError()
        }

        override func layoutSubviews()
        {
            super.layoutSubviews()
            if fitted != bounds.size, !bounds.isEmpty, let image = picture.image {
                fitted = bounds.size
                zoomScale = 1
                picture.frame = AVMakeRect(aspectRatio: image.size, insideRect: CGRect(origin: .zero, size: fitted))
                contentSize = picture.frame.size
            }
            picture.center = CGPoint(x: max(contentSize.width, bounds.width) / 2,
                                     y: max(contentSize.height, bounds.height) / 2)
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView?
        {
            picture
        }

        @objc private func toggleZoom(_ tap: UITapGestureRecognizer)
        {
            if zoomScale > 1 {
                setZoomScale(1, animated: true)
            } else {
                let point = tap.location(in: picture)
                let size = CGSize(width: bounds.width / 3, height: bounds.height / 3)
                zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2,
                                width: size.width, height: size.height), animated: true)
            }
        }
    }
}

private struct FilePDF: View
{
    let url: URL
    @State private var document: PDFDocument?
    @State private var failed = false

    var body: some View {
        Group {
            if let document {
                Pages(document: document).accessibilityIdentifier("file-pdf")
            } else if failed {
                PageNote(text: "This PDF can't be shown here")
            } else {
                PageSpinner()
            }
        }
        .task {
            document = await Self.open(url)
            failed = document == nil
        }
    }

    @concurrent private static func open(_ url: URL) async -> sending PDFDocument?
    {
        guard let pdf = PDFDocument(url: url), !pdf.isLocked, pdf.pageCount > 0, pdf.page(at: 0) != nil else {
            return nil
        }
        return pdf
    }

    private struct Pages: UIViewRepresentable
    {
        let document: PDFDocument

        func makeUIView(context: Context) -> PDFView
        {
            let view = PDFView()
            view.displayMode = .singlePageContinuous
            view.displayDirection = .vertical
            view.document = document
            view.autoScales = true
            return view
        }

        func updateUIView(_ view: PDFView, context: Context)
        {
        }
    }
}

private struct FileMedia: View
{
    let url: URL
    @State private var player: AVPlayer?
    @State private var observation: NSKeyValueObservation?
    @State private var audio = PlaybackAudio()

    var body: some View {
        VideoPlayer(player: player)
            .accessibilityIdentifier("file-media")
            .onAppear {
                let video = AVPlayer(url: url)
                player = video
                observation = video.observe(\.timeControlStatus) { _, _ in
                    Task { @MainActor in
                        await audio.setPlayback(player?.timeControlStatus == .playing)
                    }
                }
            }
            .onDisappear {
                observation?.invalidate()
                observation = nil
                player?.pause()
                player = nil
                Task { [audio] in await audio.setPlayback(false) }
            }
    }
}

// Activating the audio session can block. Keep the changes together off the main thread.
private actor PlaybackAudio
{
    private var previous: (category: AVAudioSession.Category, mode: AVAudioSession.Mode,
                           options: AVAudioSession.CategoryOptions)?

    func setPlayback(_ playing: Bool)
    {
        let session = AVAudioSession.sharedInstance()
        if playing && previous == nil {
            let saved = (category: session.category, mode: session.mode, options: session.categoryOptions)
            do {
                try session.setCategory(.playback, mode: .default)
                try session.setActive(true)
                previous = saved
            } catch {
                try? session.setCategory(saved.category, mode: saved.mode, options: saved.options)
            }
        } else if !playing, let previous {
            if session.category == .playback {
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                try? session.setCategory(previous.category, mode: previous.mode, options: previous.options)
            }
            self.previous = nil
        }
    }
}
