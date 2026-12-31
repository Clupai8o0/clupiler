import MonoCore
import SwiftUI

struct SetupGuidePage: View {
    let scan: () -> Void
    let paste: () -> Void
    let address: () -> Void

    @EnvironmentObject private var state: AppState
    @EnvironmentObject private var board: FeedState
    @EnvironmentObject private var alerts: Alerts
    @Environment(\.accessibilityReduceMotion) private var calm
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .subheadline) private var bodySize: CGFloat = 14
    // Kept with the scene: the phone may close the app while the person is at the computer.
    @SceneStorage("setupPart") private var part = SetupPart.computer
    @SceneStorage("setupVisited") private var visited = SetupPart.computer
    @SceneStorage("setupProject") private var projectID: String?
    @SceneStorage("setupQuiet") private var quiet = false
    @SceneStorage("setupJob") private var job = 0
    @SceneStorage("setupRun") private var run = 0
    @LocalState private var dot = CGRect.zero
    @LocalState private var origin = CGRect.zero
    @LocalState private var destination: SetupPart?
    @LocalState private var growing = false

    private var ink: Color { SetupPart.wall.color }
    private var feed: Feed { board.feed }
    private var connected: Bool { !feed.machines.isEmpty }
    private var loading: Bool {
        connected && feed.machines.allSatisfy {
            !$0.loaded && !$0.outdated && !($0.link is LinkOffline) && !($0.link is LinkUnauthorized)
        }
    }
    private var offline: Bool { connected && machines.allSatisfy { $0.link is LinkOffline } }
    private var asking: Bool { alerts.asking || machines.contains { $0.link is LinkConnecting && !$0.outdated } }
    // A computer that took this phone off its list needs a new code, like no computer at all. Next to another one it can wait.
    private var mustPair: Bool { feed.machines.allSatisfy { $0.link is LinkUnauthorized } }
    private var machines: [FeedMachine] {
        mustPair ? feed.machines : feed.machines.filter { !($0.link is LinkUnauthorized) }
    }
    private var projects: [FeedProject] {
        feed.projects.filter { project in machines.contains { $0.id == project.machineId } }
    }
    /// The lines speak about the computer the sentence names.
    private var named: [FeedMachine] {
        let own = machines.filter { $0.id == project?.machineId }
        return own.isEmpty ? machines : own
    }
    private var note: String? { MachineNote.notes(for: named).first }
    private var suggested: FeedProject? { projects.first { !$0.offline } ?? projects.first }
    private var projectIndex: Int? { projects.firstIndex { $0.id == projectID } }
    private var project: FeedProject? {
        if let projectIndex { return projects[projectIndex] }
        // A feed refresh must never silently retarget the draft on the wall.
        return projectID == nil || part == .project ? suggested : nil
    }
    private var mayAdd: Bool { state.setupGuide?.mayAddProject == true }
    private var canAsk: Bool { !alerts.enabled && !alerts.denied && alerts.canSend }
    private var next: SetupPart {
        visited == .wall ? .wall : SetupPart(rawValue: part.rawValue + 1) ?? .wall
    }

    private static let jobs = ["explain it", "find a bug", "run it"]
    private static let hints = [
        "A tour of the project. It changes nothing.",
        "It looks for one small thing to fix and tells you before touching it.",
        "It works out how to start the project and tells you the commands."
    ]

    private var computer: SetupWord {
        guard let first = machines.first else { return SetupWord(name: "my computer", fill: 0.36, split: true) }
        return SetupWord(name: project?.machine ?? first.name, fill: mustPair ? 0.36 : 1)
    }

    private var ring: [SetupWord] {
        [SetupWord(name: "Ring me", fill: alerts.enabled ? 1 : 0.36, split: true),
         SetupWord(name: "Stay quiet", fill: alerts.enabled ? 0.36 : 1, split: true)]
    }

    private var folder: SetupWord {
        guard let project else { return SetupWord(name: "one project", fill: 0.24, split: true) }
        return SetupWord(name: project.project.displayName)
    }

    private var words: [SetupWord] {
        [computer, ring[quiet ? 1 : 0], folder, SetupWord(name: Self.jobs[job], split: true)]
    }

    private var choices: [SetupWord] {
        switch part {
        case .computer: [computer]
        case .ring: ring
        case .project: project == nil ? [folder] : projects.map { SetupWord(name: $0.project.displayName) }
        case .job: Self.jobs.map { SetupWord(name: $0, split: true) }
        case .wall: []
        }
    }

    private var selection: Int {
        switch part {
        case .ring: quiet ? 1 : 0
        case .project: project.flatMap { shown in projects.firstIndex { $0.id == shown.id } } ?? 0
        case .job: job
        default: 0
        }
    }

    private func select(_ index: Int)
    {
        switch part {
        case .ring: quiet = index == 1
        case .project:
            if projects.indices.contains(index) { projectID = projects[index].id }
        case .job: job = index
        default: break
        }
    }

    private var line: String {
        switch part {
        case .computer:
            if state.pairingBusy { return "Connecting to your computer…" }
            if let note { return note }
            if connected, !named.contains(where: { $0.link is LinkOnline }) { return "Connecting to your computer…" }
            return connected ? "Connected. This phone starts work there, shows it and lets you answer."
                : "Clupiler runs the coding agents on your computer. There, open Settings, Devices, Connect a phone, and scan the code. No Clupiler there yet? Get it at clupiler.clupai.com."
        case .ring:
            if quiet { return "No alerts. You will see it when you look." }
            if alerts.denied { return "Alerts are off in iPhone Settings." }
            if alerts.enabled { return "Alerts are on." }
            if alerts.registering { return "Turning alerts on…" }
            if !alerts.canSend {
                return asking ? "Asking your computer about alerts…"
                    : offline ? "Your computer can't be reached. Turn alerts on later in More."
                    : "Alerts need setting up on your computer first."
            }
            return alerts.failed ? "Couldn't turn alerts on. Try again."
                : "It rings when a chat needs you. Your phone may ask if that is OK."
        case .project:
            if let project { return "It works inside this folder on \(project.machine)." }
            if loading { return "Looking for your projects…" }
            if let note { return note }
            return mayAdd ? "" : "Open a folder in Clupiler on your computer. It shows up here by itself."
        case .job: return Self.hints[job]
        case .wall:
            if mustPair { return "Connect your computer first." }
            if project == nil { return "Open a project first." }
            if named.allSatisfy({ $0.link is LinkOffline }) { return "Your computer can't be reached right now. You can start once it is back." }
            return words.contains { $0.fill < 1 }
                ? "Nearly all set. Striped words can wait, and you can finish them in More."
                : "All set. This is your whole setup. Press a word to change it."
        }
    }

    private var action: String? {
        switch part {
        case .computer where mustPair: "Scan"
        case .ring where !quiet && canAsk: "Allow"
        case .project where project == nil: "Add"
        case .wall: "Start"
        default: nil
        }
    }

    private var disabled: Bool {
        switch part {
        case .computer: mustPair && (state.pairingBusy || !CodeScanner.isSupported)
        case .ring: !quiet && canAsk && alerts.registering
        case .project: project == nil && !mayAdd
        case .wall: mustPair || project == nil
        default: false
        }
    }

    private func press()
    {
        guard !disabled, destination == nil else { return }
        switch part {
        case .computer where mustPair: scan()
        case .ring where !quiet && canAsk: alerts.setEnabled(true)
        case .project where project == nil: state.addingProject = true
        case .wall:
            guard let project else { return }
            state.model.openStarter(starter: SetupGuideKt.SETUP_STARTERS[job], project: project)
        default:
            sweep(next)
        }
    }

    var body: some View {
        GeometryReader { screen in
            let diameter = min(190, max(88, min(screen.size.width * 0.23, screen.size.height * 0.27))).rounded()
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    header
                    if part == .wall {
                        wall(diameter)
                    } else {
                        page(diameter)
                    }
                }
                .padding(.horizontal, 14)
                .frame(minHeight: screen.size.height)
            }
            .id(part)
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicators(.hidden)
            .foregroundStyle(ink)
            .buttonStyle(.plain)
            .font(.system(size: bodySize, weight: .medium))
            .background(part.color.ignoresSafeArea())
            .allowsHitTesting(destination == nil)
            .overlay {
                if let destination {
                    let size = max(24, min(origin.width, origin.height))
                    let full = hypot(screen.size.width + screen.safeAreaInsets.leading + screen.safeAreaInsets.trailing,
                                     screen.size.height + screen.safeAreaInsets.top + screen.safeAreaInsets.bottom)
                    Circle()
                        .fill(destination.color)
                        .frame(width: size, height: size)
                        .scaleEffect(growing ? full * 2.15 / size : 1)
                        .position(x: origin.midX, y: origin.midY)
                        .accessibilityHidden(true)
                        .task {
                            withAnimation(.timingCurve(0.7, 0, 0.2, 1, duration: 0.62)) { growing = true }
                            try? await Task.sleep(for: .milliseconds(640))
                            if !Task.isCancelled { show(destination) }
                        }
                }
            }
        }
        .coordinateSpace(name: "setup")
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("setup-guide")
        .onAppear {
            // Asked for again from More: start at the first word.
            if run != state.setupRun {
                run = state.setupRun
                part = .computer
                visited = .computer
                projectID = nil
                quiet = false
                job = 0
            }
        }
        .onChange(of: suggested?.id, initial: true) {
            if projectID == nil { projectID = suggested?.id }
        }
    }

    private func show(_ step: SetupPart)
    {
        part = step
        if step.rawValue > visited.rawValue { visited = step }
        destination = nil
        growing = false
    }

    /// However the person leaves the page: the sentence says it from now on, so it has to be so.
    private func keep()
    {
        if part == .project, let project { projectID = project.id }
        if part == .ring && quiet {
            alerts.setEnabled(false)
            if alerts.enabled { quiet = false }
        }
    }

    private func sweep(_ step: SetupPart, from frame: CGRect = .zero)
    {
        guard destination == nil else { return }
        keep()
        if calm {
            show(step)
        } else {
            origin = frame.isEmpty ? dot : frame
            destination = step
        }
    }

    private var header: some View {
        let stacked = typeSize.isAccessibilitySize
        return ZStack(alignment: .topTrailing) {
            if part != .wall {
                SetupSentence(part: part, visited: visited, words: words, change: sweep)
                    .padding(.trailing, stacked ? 0 : max(90, 5.8 * bodySize))
                    .padding(.top, stacked && connected ? max(56, bodySize * 1.6) : 12)
                    .padding(.bottom, 10)
            } else {
                Text(verbatim: line).foregroundStyle(Mono.color(0xf4f1e6))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.trailing, stacked ? 0 : max(90, 5.8 * bodySize))
                    .padding(.top, stacked && connected ? max(56, bodySize * 1.6) : 0)
                    .padding(.vertical, 14)
            }
            if connected {
                Button {
                    keep()
                    state.model.skipSetup()
                } label: {
                    Text("Skip setup")
                        .fontWeight(.semibold)
                        .foregroundStyle(part == .wall ? Mono.color(0xf4f1e6) : ink)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .padding(.top, 8)
                .accessibilityIdentifier("setup-skip")
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func page(_ diameter: CGFloat) -> some View
    {
        let posterFont = Font.custom("AvenirNextCondensed-Heavy", size: 22, relativeTo: .title3)
        if part != .ring {
            Text(part == .computer ? "Reach" : part == .project ? "Open" : "First,")
                .font(posterFont)
                .accessibilityIdentifier(part == .computer ? "pair-needed" : "setup-lead")
        }
        SetupReel(words: choices, index: selection, select: select, activate: press)
            .accessibilityLabel(part.label)
            .accessibilityValue(words[part.rawValue].value)
            .accessibilityIdentifier(part == .job ? "setup-starter-\(job)" : "setup-word")
            .frame(minHeight: 90, maxHeight: .infinity)
            .padding(.top, 6)
        HStack(alignment: .bottom, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                if part == .computer || part == .ring {
                    Text(part == .computer ? "from here" : "when it needs me").font(posterFont)
                }
                if !line.isEmpty { Text(verbatim: line).lineSpacing(bodySize * 0.15) }
                links
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 2)
            button(diameter)
        }
        .padding(.trailing, 2)
        .padding(.top, 12)
        .padding(.bottom, 16)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var links: some View {
        if part == .computer && mustPair && !state.pairingBusy {
            ChoiceLayout(spacing: 6) {
                link("Paste a link", paste).accessibilityIdentifier("setup-paste")
                link("Use an address", address).accessibilityIdentifier("pair-manual")
            }
        } else if part == .ring {
            if !quiet && alerts.denied, let url = URL(string: UIApplication.openSettingsURLString) {
                link("Settings") { UIApplication.shared.open(url) }
            }
            link("Do this later") {
                quiet = false
                sweep(next)
            }
        }
    }

    private func link(_ title: String, _ tap: @escaping () -> Void) -> some View
    {
        Button(action: tap) {
            Text(verbatim: title).fontWeight(.semibold).underline()
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
    }

    private func button(_ diameter: CGFloat) -> some View
    {
        let color = part == .wall ? SetupPart.computer.color : action == nil ? next.color : ink
        return Button(action: press) {
            Text(verbatim: action ?? (visited == .wall ? "Done" : "Next"))
                .font(.custom("AvenirNextCondensed-Heavy", size: 21, relativeTo: .title3))
                .lineLimit(1)
                .minimumScaleFactor(0.4)
                .padding(6)
                .frame(width: diameter, height: diameter)
                .foregroundStyle(color == ink ? part.color : ink)
                .background(color, in: Circle())
                .contentShape(Circle())
                .animation(calm ? nil : .easeInOut(duration: 0.3), value: color)
        }
        .buttonStyle(SetupDotStyle())
        .disabled(disabled)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("setup")) } action: { dot = $0 }
        .accessibilityIdentifier(part == .project && project == nil ? "setup-add-project" : "setup-go")
    }

    private func wall(_ diameter: CGFloat) -> some View
    {
        GeometryReader { box in
            let height = box.size.height / 4
            VStack(alignment: .leading, spacing: 0) {
                ForEach(SetupPart.steps, id: \.self) { step in
                    let word = words[step.rawValue]
                    let short = CGFloat(step.rawValue + 1) * height > box.size.height - diameter - 8
                    Button { sweep(step) } label: {
                        SetupPoster(words: [word], position: 0, fill: word.fill, wall: true)
                            .foregroundStyle(step.color)
                            .frame(height: height)
                            .contentShape(Rectangle())
                    }
                    .padding(.trailing, short ? diameter + 10 : 0)
                    .accessibilityLabel("Change \(step.label.lowercased()), \(word.value)")
                }
            }
        }
        .frame(minHeight: 360, maxHeight: .infinity)
        .overlay(alignment: .bottomTrailing) { button(diameter).padding(2) }
        .padding(.vertical, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("setup-wall")
    }
}
