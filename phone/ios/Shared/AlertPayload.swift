import Foundation
import MonoCore
import UserNotifications

/// The four ids are the entire address. Never match on the chat or thread alone.
nonisolated struct AlertID: Hashable, Sendable {
    let machine: String
    let chat: String
    let run: String
    // The sender accepts JS safe integers. Keep the whole id for taps and removals, even when
    // it cannot be represented by the chat card's Int32 approval API.
    let request: Int64

    init?(_ info: [AnyHashable: Any])
    {
        guard let machine = info["m"] as? String, !machine.isEmpty,
              let chat = info["s"] as? String, !chat.isEmpty,
              let run = info["r"] as? String, !run.isEmpty,
              let number = info["q"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let request = Int64(exactly: number), (0...9_007_199_254_740_991).contains(request) else { return nil }
        self.machine = machine
        self.chat = chat
        self.run = run
        self.request = request
    }

    var info: [AnyHashable: Any] {
        ["m": machine, "s": chat, "r": run, "q": request]
    }

    static func done(_ info: [AnyHashable: Any]) -> Self?
    {
        guard let flag = info["done"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
              flag.boolValue else { return nil }
        return Self(info)
    }

    func matches(_ content: UNNotificationContent) -> Bool
    {
        Self(content.userInfo) == self
    }
}

nonisolated enum AlertPayload {
    static func content(_ original: UNNotificationContent, fetched: AlertText?) -> UNNotificationContent
    {
        guard let copy = original.mutableCopy() as? UNMutableNotificationContent else { return original }
        copy.categoryIdentifier = ""
        guard let fetched, !fetched.text.isEmpty else { return copy }
        copy.title = fetched.title
        copy.body = fetched.text
        // iOS may tidy the body. An answer is checked against these exact words.
        copy.userInfo["shown"] = fetched.text
        copy.categoryIdentifier = fetched.canAnswer && fetched.kind == "approval" ? "approval" : "question"
        return copy
    }
}
