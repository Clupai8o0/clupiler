# Phone: alerts when a chat needs you

Your iPhone shows an alert when a chat waits for an answer, with the app closed. An approval can be allowed or denied
from the alert. Step 5 of [the phone plan](2026-12-25-iphone-phone-first.md).

## Rules that must hold
- Nothing Apple gets has chat text, a title, a project name or a machine name in it. Only "A chat needs you" and ids.
- The phone fetches the text from the machine itself, over the connection it already has with it.
- No alert for a client project, or anything else that phone may not see (`PhoneAccess`), checked when it is sent.
- Allow and Deny only show when the phone fetched the whole request. Both need the phone unlocked (Face ID).
- An answer goes to the exact request the alert showed (`runId` and `requestId`). One that has ended is refused.

## How it goes
1. The app asks to send alerts the first time it is connected and open, gets a token from Apple, and gives it to every machine
   it is paired with: `push.register`.
2. A chat starts to wait. After 5 s, if it still does, the machine sends one alert through Apple to each phone that may see it.
3. A small part of the app (notification service extension) wakes, fetches the request, and writes the real text.
   No answer from the machine in time: the plain "A chat needs you" stays, without Allow and Deny.
4. Allow or Deny starts the app in the background, which sends the answer. If that fails, a new local alert says so.
5. Answered elsewhere: a silent message takes the alert away. Opening the app also clears those that no longer wait.

## Engine
- `push.register { token, environment: "development" | "production" }`, right `read`, phones only. Token: 32 to 200 hex
  characters. Kept with the device, replaced by a newer one, gone when the phone is removed. `push.unregister {}`.
- `environment.describe` lists capability `push` for a phone only when this machine can send.
- The key: `push.json` in the engine's data folder, `{ keyId, teamId, topic, key }`, made by
  `monocode-host push-setup --key FILE.p8 --key-id ID --team-id ID --topic BUNDLE_ID`. File mode 0600. Never logged, never in an
  answer, never in a log line or error. No file: no push, everything else as now.
- Sending: `node:http2` to `api.push.apple.com` or `api.sandbox.push.apple.com`, ES256 token made anew every 45 min,
  one connection kept while busy and closed after 5 min. `apns-push-type: alert`, priority 10, `apns-expiration` in
  1 h, `apns-collapse-id` = a hash of chat id and request.
  Body: `{ aps: { alert: { body: "A chat needs you" }, sound: "default", "mutable-content": 1, "thread-id": <hash> }, m: <environmentId>, s: <sessionId>, r: <runId>, q: <requestId> }`.
  Taken away: `apns-push-type: background`, priority 5, `{ aps: { "content-available": 1 }, m, s, r, q, done: true }`.
- 410 or `BadDeviceToken`: forget the token. 429 and 5xx: two more tries, spaced. Offline: up to 2 min, then drop it.
- Watches both kinds of chats through what `chats.list` shows (`needsInput` and `request`). After a restart, chats that
  were already waiting are not sent again. At most one alert at a time per request per phone.

## Phone
- iPhone only for now. Android needs a Firebase project, or a service that keeps a connection: not decided.
- `phone/ios`: push entitlement, `PushService` extension (`com.clupai.monocode.next.push`), app group and shared Keychain
  group for the pairings, categories `approval` (Allow, Deny; both `authenticationRequired`) and `question` (opens the chat).
- The extension has 24 MB and 30 s: measured on a real iPhone before this counts as done.
- Settings row under More: Alerts, on or off, and what to do when iOS has them off.

## Done when
On the real iPhone, locked, on mobile data: an approval arrives with its text within 5 s of being sent, Allow with Face ID
continues the chat, and a client project's chat sends nothing.
