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
        message.userInfo = info
        return UNNotificationRequest(identifier: UUID().uuidString, content: message, trigger: nil)
    }

    func stillWaiting(in rows: [MonoCore.ChatRow]) -> Bool
    {
        guard let row = rows.first(where: { $0.id == chat }), row.needsInput else { return false }
        guard let current = row.request else { return true }
        return current.runId == run && current.requestId == request
    }
}

@MainActor
final class Alerts: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    @Published private(set) var canSend = false
    @Published private(set) var enabled = false
    @Published private(set) var denied = false
    private weak var state: AppState?
    private var phone: RealPhoneModel? { state?.model as? RealPhoneModel }
    private var pending: AlertID?
    private var active = false
    private var checking = false
    private var asked = false
    private var registering = false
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
            if status == .notDetermined && canSend && !muted && !asked {
                asked = true
                guard (try? await center.requestAuthorization(options: [.alert, .sound])) != nil else { return }
                status = await center.notificationSettings().authorizationStatus
            }
            denied = status == .denied
            if denied || muted {
                if phone.alertsEnabled { disable() }
            } else if status != .notDetermined && canSend && !registering {
                registering = true
                UIApplication.shared.registerForRemoteNotifications()
            }
        }
    }

    func setEnabled(_ on: Bool)
    {
        guard !denied, canSend else { return }
        if on {
            asked = false
            muted = false
            checkSettings()
        } else if disable() {
            muted = true
        }
    }

    @discardableResult private func disable() -> Bool
    {
        guard phone?.alertsOff() == true else { return false }
        enabled = false
        registering = false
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
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error)
    {
        registering = false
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

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             willPresent notification: UNNotification) async -> UNNotificationPresentationOptions
    {
        let info = notification.request.content.userInfo
        if let id = AlertID(info), await showing(id) { return [] }
        return [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             didReceive response: UNNotificationResponse) async
    {
        let content = response.notification.request.content
        guard let id = AlertID(content.userInfo) else { return }
        switch response.actionIdentifier {
        case UNNotificationDefaultActionIdentifier:
            await open(id)
        case "allow", "deny":
            guard content.categoryIdentifier == "approval" else { return }
            let answer = await BackgroundAnswer(id)
            await answer.send(allow: response.actionIdentifier == "allow")
        default:
            break
        }
    }

    func application(_ application: UIApplication,
                     didReceiveRemoteNotification userInfo: [AnyHashable: Any]) async -> UIBackgroundFetchResult
    {
        guard let id = AlertID.done(userInfo) else { return .noData }
        let center = UNUserNotificationCenter.current()
        let matches = await center.deliveredNotifications().map(\.request).filter { id.matches($0.content) }
        guard !matches.isEmpty else { return .noData }
        center.removeDeliveredNotifications(withIdentifiers: matches.map(\.identifier))
        return .newData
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
    private var task = UIBackgroundTaskIdentifier.invalid
    private var work: Task<Bool, Never>?
    private var finished = false

    init(_ id: AlertID)
    {
        self.id = id
    }

    func send(allow: Bool) async
    {
        task = UIApplication.shared.beginBackgroundTask { [weak self] in self?.expire() }
        let sending = Task { [id] in
            guard let request = Int32(exactly: id.request), let store = try? PairingStore(),
                  store.alertsEnabled, !Task.isCancelled else { return false }
            RelayCryptoIosKt.useAppleSeal(seal: PhoneSeal())
            let client = ChatAlerts(store: store)
            defer { client.close() }
            let result = try? await client.answer(machine: id.machine, chatId: id.chat, runId: id.run,
                                                  requestId: request, allow: allow)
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
