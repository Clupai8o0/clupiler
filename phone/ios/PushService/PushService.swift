import Foundation
import MonoCore
import UserNotifications

final class PushService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var delivery: Delivery?

    override func didReceive(_ request: UNNotificationRequest,
                             withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void)
    {
        let next = Delivery(original: request.content, handler: contentHandler)
        let previous = lock.withLock {
            defer { delivery = next }
            return delivery
        }
        previous?.finish(nil)
        next.start()
    }

    override func serviceExtensionTimeWillExpire()
    {
        lock.withLock { delivery }?.finish(nil)
    }
}

/// iOS can call the expiry hook on a different thread. Only the first finish takes the handler.
private final class Delivery: @unchecked Sendable {
    private let lock = NSLock()
    private let original: UNNotificationContent
    private var handler: ((UNNotificationContent) -> Void)?
    private var work: Task<Void, Never>?

    init(original: UNNotificationContent, handler: @escaping (UNNotificationContent) -> Void)
    {
        self.original = original
        self.handler = handler
    }

    func start()
    {
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) { [weak self] in self?.finish(nil) }
        lock.withLock {
            guard handler != nil else { return }
            work = Task { @MainActor in
                guard let id = AlertID(original.userInfo), let request = Int32(exactly: id.request),
                      let store = try? PairingStore(), store.alertsEnabled,
                      !Task.isCancelled else {
                    finish(nil)
                    return
                }
                RelayCryptoIosKt.useAppleSeal(seal: PhoneSeal())
                let alerts = ChatAlerts(store: store)
                defer { alerts.close() }
                let text = try? await alerts.fetch(machine: id.machine, chatId: id.chat, runId: id.run,
                                                   requestId: request)
                finish(text)
            }
        }
    }

    func finish(_ text: AlertText?)
    {
        let completion = lock.withLock {
            defer {
                handler = nil
                work?.cancel()
                work = nil
            }
            return handler
        }
        completion?(AlertPayload.content(original, fetched: text))
    }
}
