# Phone: alerts when a chat needs you

Your phone shows an alert when a chat waits for an answer, even with the app closed. An approval can be allowed or denied
from the alert. Step 5 of [the phone plan](2026-12-25-iphone-phone-first.md).

## Rules that must hold
- Google gets only ids and a withdrawal flag. Apple also gets the fixed text "A chat needs you".
- The phone fetches the text from the machine itself, over the connection it already has with it.
- No alert for a client project, or anything else that phone may not see (`PhoneAccess`), checked when it is sent.
- Allow and Deny only show when the phone fetched the whole request. Both need the phone unlocked.
- An answer goes to the exact request the alert showed (`runId` and `requestId`). One that has ended is refused.

## How it goes
1. The app asks for permission when connected to a computer that can send alerts. It registers its token with each
   compatible computer using `push.register`.
2. After a chat waits 5 s, the computer sends one alert to each phone that may see it.
3. The phone fetches the request and shows the text. If the computer doesn't answer in time, the phone shows
   "A chat needs you" without Allow and Deny.
4. Allow or Deny starts the app in the background, which sends the answer. If that fails, a new local alert says so.
5. Answered elsewhere: a silent message takes the alert away. Opening the app also clears those that no longer wait.

## Apple setup and delivery
- `push.register { token, environment: "development" | "production" }`, right `read`, phones only. Token: 32 to 200 hex
  characters. Kept with the device, replaced by a newer one, gone when the phone is removed. `push.unregister {}`.
- `environment.describe` lists capability `push` for a phone only when this machine can send.
- The key: `push.json` in the engine's data folder, `{ keyId, teamId, topic, key }`, made by
  `monocode-host push-setup --key FILE.p8 --key-id ID --team-id ID --topic BUNDLE_ID`. File mode 0600. Never logged, never in an
  answer, never in a log line or error. Without this file, Apple alerts are off.
- Sending: `node:http2` to `api.push.apple.com` or `api.sandbox.push.apple.com`, ES256 token made anew every 45 min,
  one connection kept while busy and closed after 5 min. `apns-push-type: alert`, priority 10, `apns-expiration` in
  1 h, `apns-collapse-id` = a hash of chat id and request.
  Body: `{ aps: { alert: { body: "A chat needs you" }, sound: "default", "mutable-content": 1, "thread-id": <hash> }, m: <environmentId>, s: <sessionId>, r: <runId>, q: <requestId> }`.
  Taken away: `apns-push-type: background`, priority 5, `{ aps: { "content-available": 1 }, m, s, r, q, done: true }`.
- 410 or `BadDeviceToken`: forget the token. 429 and 5xx: two more tries, spaced. Offline: up to 2 min, then drop it.
- Watches both kinds of chats through what `chats.list` shows (`needsInput` and `request`). After a restart, chats that
  were already waiting are not sent again. At most one alert at a time per request per phone.

## Android setup

1. In your Firebase project, register the Android app using the application ID in `phone/app/build.gradle.kts`.
   Enable the Firebase Cloud Messaging HTTP v1 API.
2. Put the app settings in the ignored `phone/firebase.properties`, one per line as `name=value`. Use `appId`, `apiKey`,
   `projectId` and `senderId` (the project number). Set `FIREBASE_PROPERTIES` to use another file. Rebuild the app.
3. Give a service account permission to send FCM messages. Keep its JSON key outside the repo and off the phone.
   Run `monocode-host push-setup --google FILE.json` on each computer. The host saves `push-google.json` privately
   and reloads it. Apple settings stay in place.
4. Connect the phone and allow notifications. You can change this under More, Alerts.

## iPhone
- `phone/ios`: push entitlement, `PushService` extension (`com.clupai.monocode.next.push`), app group and shared Keychain
  group for the pairings, categories `approval` (Allow, Deny; both `authenticationRequired`) and `question` (opens the chat).
- The extension has 24 MB and 30 s: measured on a real iPhone before this counts as done.
- Settings row under More: Alerts, on or off, and what to do when iOS has them off.

## Done when
On the real iPhone, locked, on mobile data: an approval arrives with its text within 5 s of being sent, Allow with Face ID
continues the chat, and a client project's chat sends nothing.
