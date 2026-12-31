import MonoCore
import SwiftUI
import UIKit
import UserNotifications

enum PushEnvironment {
    static var current: String {
        let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
        return read(url.flatMap { try? Data(contentsOf: $0) })
    }

    static func read(_ profile: Data?) -> String
    {
        // A provisioning profile wraps an XML property list in binary CMS data.
        guard let profile, let start = profile.range(of: Data("<plist".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.upperBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound],
                                                                      format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              entitlements["aps-environment"] as? String == "development" else { return "production" }
        return "development"
    }
}

extension AlertID {
    func failure() -> UNNotificationRequest
    {
        let message = UNMutableNotificationContent()
        message.body = "Your answer didn't get through. Open the chat."
        message.sound = .default
        message.userInfo = info.merging(["failed": true]) { _, new in new }
        return UNNotificationRequest(identifier: UUID().uuidString, content: message, trigger: nil)
    }

    func stillWaiting(in rows: [MonoCore.ChatRow]) -> Bool
    {
        // A full list leaves chats out, so a missing one says nothing.
        guard let row = rows.first(where: { $0.id == chat }) else { return rows.count >= 100 }
        guard row.needsInput else { return false }
        guard let current = row.request else { return true }
        return current.runId == run && current.requestId == request
    }
}

@MainActor
final class Alerts: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published private(set) var canSend = false
    /// A connected computer has yet to say whether it can send alerts.
    @Published private(set) var asking = false
    @Published private(set) var enabled = false
    @Published private(set) var denied = false
    @Published private(set) var registering = false
    /// The last try to turn them on got nowhere.
    @Published private(set) var failed = false
    private weak var state: AppState?
    private var phone: RealPhoneModel? { state?.model as? RealPhoneModel }
    private var pending: AlertID?
    private var active = false
    private var checking = false
    private var asked = false
    private var requested = false
    private var attempt = 0
    private var muted: Bool {
        get { UserDefaults.standard.bool(forKey: "alertsMuted") }
        set { UserDefaults.standard.set(newValue, forKey: "alertsMuted") }
    }

    static let categories: Set<UNNotificationCategory> = [
        UNNotificationCategory(identifier: "approval", actions: [
            UNNotificationAction(identifier: "allow", title: "Allow", options: [.authenticationRequired]),
            UNNotificationAction(identifier: "deny", title: "Deny", options: [.authenticationRequired, .destructive])
        ], intentIdentifiers: []),
        UNNotificationCategory(identifier: "question", actions: [], intentIdentifiers: [])
    ]

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool
    {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories(Self.categories)
        return true
    }

    func update(_ state: AppState?, phase: ScenePhase)
    {
        active = phase == .active
        guard let state, let phone = state.model as? RealPhoneModel,
              ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil,
              NSClassFromString("XCTestCase") == nil else { return }
        if self.state !== state {
            self.state = state
            enabled = phone.alertsEnabled
            phone.watchAlerts()
            Task { [weak self] in
                for await available in phone.canSendAlerts {
                    guard let self, self.phone === phone else { return }
                    canSend = available.boolValue
                    if canSend { checkSettings() }
                }
            }
            Task { [weak self] in
                for await waiting in phone.askingAlerts {
                    guard let self, self.phone === phone else { return }
                    asking = waiting.boolValue
                }
            }
        }
        guard active else { return }
        if let pending { open(pending) }
        checkSettings()
        removeEnded(phone)
    }

    private func checkSettings()
    {
        guard active, !checking, let phone else { return }
        checking = true
        Task {
            defer { checking = false }
            let center = UNUserNotificationCenter.current()
            var status = await center.notificationSettings().authorizationStatus
            guard active else { return }
            // During setup, only Allow may bring up the permission prompt.
            let mayAsk = requested || phone.setupGuide.value == nil
            requested = false
            if status == .notDetermined && canSend && !muted && !asked && mayAsk {
                asked = true
                guard (try? await center.requestAuthorization(options: [.alert, .sound])) != nil else {
                    failed = true
                    return
                }
                status = await center.notificationSettings().authorizationStatus
            }
            denied = status == .denied
            if denied || muted {
                if phone.alertsEnabled { disable() }
            } else if status != .notDetermined && canSend && !registering {
                registering = true
                failed = false
                UIApplication.shared.registerForRemoteNotifications()
                giveUpLater()
            }
        }
    }

    /// Without internet, Apple may never answer at all.
    private func giveUpLater()
    {
        attempt += 1
        let mine = attempt
        Task {
            try? await Task.sleep(for: .seconds(20))
            guard registering, mine == attempt else { return }
            registering = false
            failed = true
        }
    }

    func setEnabled(_ on: Bool)
    {
        // A "no" is always kept, also while iPhone Settings already blocks them.
        if on {
            guard canSend, !denied else { return }
            asked = false
            requested = true
            muted = false
            checkSettings()
        } else if disable() {
            requested = false
            muted = true
        }
    }

    @discardableResult private func disable() -> Bool
    {
        guard phone?.alertsOff() == true else { return false }
        enabled = false
        registering = false
        failed = false
        UIApplication.shared.unregisterForRemoteNotifications()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data)
    {
        registering = false
        guard !muted, !denied, let phone else { return }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        if phone.setAlerts(token: hex, environment: PushEnvironment.current) {
            enabled = true
        } else {
            failed = true
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error)
    {
        registering = false
        failed = true
    }

    private func open(_ id: AlertID)
    {
        guard active, let state, let phone else {
            pending = id
            return
        }
        pending = nil
        state.prepareForAlert()
        phone.openAlert(machine: id.machine, chatId: id.chat)
    }

    private func showing(_ id: AlertID) -> Bool
    {
        guard let state, state.extra.isEmpty, !state.addingMachine, !state.addingProject, !state.reading else {
            return false
        }
        return phone?.showingAlert(machine: id.machine, chatId: id.chat) == true
    }

    // UIKit crashes unless these finish on the main thread, and their async forms finish on another.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler finish: @escaping (UNNotificationPresentationOptions) -> Void)
    {
        let info = notification.request.content.userInfo
        // The notice that an answer failed matters most to someone looking at that chat.
        let seen = info["failed"] == nil && AlertID(info).map(showing) == true
        finish(seen ? [] : [.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler finish: @escaping () -> Void)
    {
        let content = response.notification.request.content
        guard let id = AlertID(content.userInfo) else { return finish() }
        switch response.actionIdentifier {
        case UNNotificationDefaultActionIdentifier:
            open(id)
            finish()
        case "allow", "deny":
            guard content.categoryIdentifier == "approval" else { return finish() }
            let allow = response.actionIdentifier == "allow"
            let answer = BackgroundAnswer(id, shown: content.userInfo["shown"] as? String ?? "")
            Task {
                await answer.send(allow: allow)
                finish()
            }
        default:
            finish()
        }
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler finish: @escaping (UIBackgroundFetchResult) -> Void)
    {
        guard let id = AlertID.done(userInfo) else { return finish(.noData) }
        Task {
            let center = UNUserNotificationCenter.current()
            let matches = await center.deliveredNotifications().map(\.request).filter { id.matches($0.content) }
            center.removeDeliveredNotifications(withIdentifiers: matches.map(\.identifier))
            finish(matches.isEmpty ? .noData : .newData)
        }
    }

    private func removeEnded(_ phone: RealPhoneModel)
    {
        Task {
            let center = UNUserNotificationCenter.current()
            let delivered = await center.deliveredNotifications().compactMap { notification -> (AlertID, String)? in
                let request = notification.request
                return AlertID(request.content.userInfo).map { ($0, request.identifier) }
            }
            guard active else { return }
            for (machine, alerts) in Dictionary(grouping: delivered, by: { $0.0.machine }) {
                phone.refreshAlerts(machine: machine) { rows in
                    let ended = alerts.filter { !$0.0.stillWaiting(in: rows) }.map(\.1)
                    if !ended.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ended) }
                }
            }
        }
    }
}

/// The action may launch the app without creating a scene or resuming its feed.
@MainActor
private final class BackgroundAnswer {
    let id: AlertID
    let shown: String
    private var task = UIBackgroundTaskIdentifier.invalid
    private var work: Task<Bool, Never>?
    private var finished = false

    init(_ id: AlertID, shown: String)
    {
        self.id = id
        self.shown = shown
    }

    func send(allow: Bool) async
    {
        task = UIApplication.shared.beginBackgroundTask { [weak self] in self?.expire() }
        let sending = Task { [id, shown] in
            guard let request = Int32(exactly: id.request), let store = try? PairingStore(),
                  store.alertsEnabled, !Task.isCancelled else { return false }
            RelayCryptoIosKt.useAppleSeal(seal: PhoneSeal())
            let client = ChatAlerts(store: store)
            defer { client.close() }
            let result = try? await client.answer(machine: id.machine, chatId: id.chat, runId: id.run,
                                                  requestId: request, allow: allow, shown: shown)
            return result?.boolValue == true
        }
        work = sending
        let arrived = await sending.value
        guard !finished else { return }
        finished = true
        if !arrived {
            try? await UNUserNotificationCenter.current().add(id.failure())
        }
        endTask()
    }

    private func expire()
    {
        if !finished {
            finished = true
            work?.cancel()
            UNUserNotificationCenter.current().add(id.failure(), withCompletionHandler: nil)
        }
        endTask()
    }

    private func endTask()
    {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}
