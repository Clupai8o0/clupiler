# Phone: search, rename, pin and archive chats

The phone can already read, send and answer. This adds the four things a chat list needs. Works for both kinds of
chats: those the engine runs, and those a Mac window runs and mirrors (`node:<nodeId>:<local>`).

## Engine

### `sessions.update` (exists, right `chat`)
Request from a phone: `{ commandId, sessionId, projectId, title? , pinned?, archived? }`, exactly one of the three.
Desktop callers keep today's behaviour, byte for byte.

- `title`: trimmed, 1 to 200 characters.
- `archived: true` on a running chat is refused for a phone: `This chat is still running. Stop it first`.
  Checked again right before it is applied.
- Engine chat: `engine.updateSession`.
- `node:` chat: sent to its window as a live request, the way `projects.archive` is (`host/project-archive.ts`):
  only a live long poll may take it, it is never left behind for a later window, the phone's rights and the hidden
  folders are checked again at delivery, `once()` makes a retry with the same `commandId` safe.
  - `archived: false` is refused for these: archived window chats aren't shared.
  - Window offline: `Open Clupiler on <machine> to change this chat`.
  - After the window's yes, the mirror's own row takes the change at once (an archived one leaves every list), so a
    phone that asks right after sees it. An older snapshot from the window must not undo it.
- Answer: `{ ok: true }` for a phone.
- A hidden or missing chat, or a `projectId` that isn't the chat's: `Session not found on this machine`. Accept the
  `projectId` that `chats.list` gave for it (a window chat in an engine project has the engine's project id).

New `WindowCommand`:
`{ type: "updateSession", commandId, sessionId, patch: { title } | { pinned } | { archived: true }, expiresAfterPollMs }`

### `chats.search` (new, right `read`, listed in capabilities)
`{ query, limit? }` -> `{ chats: (HostChat & { match?: string })[] }`

- `query`: trimmed, 1 to 200 characters. Split on spaces; every word has to be in the chat, ignoring case, in its
  title, its project's name, or what the person or the agent wrote. Never in tool calls, tool output or thinking.
- All chats that aren't archived, engine and window, not only the 100 newest. Whole engine history, and for window
  chats what the mirror has.
- Title matches first, then newest first. `limit` 1 to 50, default 50.
- `match`: up to 140 characters of one line around the first word, only when the text matched and not the title.
- Same filters as `chats.list`: hidden projects and chats are left out before the limit.
- Under 200 ms on 500 chats. Don't load whole transcripts for chats that can't match, and don't block the engine's
  loop for longer than that.

### Pins
- `chats.list`: a pinned chat always has a place in the 100, after those that need input.
- The window shares pinned chats of any age (`pickSessions`), before the 200 cut.

## Window
`usePhoneHub` gets `updateSession(id, patch): Promise<ArchiveReceipt>`; the publisher calls it only for a chat it has
published, after the same path and expiry checks as `archiveProject`.

- Uses the sidebar's own actions (`onRenameHistorySession`, `onPinHistorySession`, `onArchiveHistorySession`), and says
  yes only when the change was really saved. Those swallow some errors today: make them tell.
- Archive uses the quiet mode that never opens a question on the Mac. When it refuses, the phone gets the reason in
  plain words (`archiveRefusals.ts`), e.g. unmerged work, unsaved files or an open terminal.
- A running chat: refused, checked with the same rules as `archiveFromPhone`.

## Phone core
- `PhoneModel.renameChat(chat: FeedChat, title: String)`, `pinChat(chat: FeedChat, pinned: Boolean)`,
  `archiveChat(chat: FeedChat)`. Notices on failure like `archiveProject`. Machine too old:
  `Update Clupiler on <machine> to do this from the phone`.
- The list takes the change when the machine says yes; an older list answer must not undo it (`archiveVersion`).
  An archived chat that is open closes. One change per chat at a time.
- `Feed.pinned: List<FeedChat>`: pinned, not needing you, not working. `earlier` no longer has those.
- `FeedChat.canChange: Boolean`: the phone has the `chat` right there. `FeedChat.match: String? = null`: search only.
- `PhoneModel.searchChats(query: String)`, and `val search: StateFlow<ChatSearch>` with
  `ChatSearch(query: String = "", chats: List<FeedChat> = emptyList(), searching: Boolean = false)`.
  - Blank query clears it. Chats on the phone match at once (title, project, line). 250 ms after the last key every
    reachable machine is asked, and its answers join in, without doubles, title matches first, then newest.
  - Answers to an older query are dropped. A machine too old or offline just adds nothing.
  - Rows stay live: a chat that is also in the feed shows the feed's row.
  - Archiving a chat takes it out of the results too.

## Screens (both phones)
- Chats: a search field under the title that scrolls away with it. While it has text, results replace the sections.
  Nothing found: `No chats match "<query>"`. A result's second line is `match` when there is one.
- Sections: Needs you, Working, Pinned, Earlier.
- Long press on a chat row, anywhere (Chats, a project's page, results): Rename, Pin or Unpin, Archive. The same three
  in the open chat's menu. Not shown without `canChange`.
- Rename: a small dialog with the title in it, selected. Save is off when it's blank or unchanged.
- Archive asks first: `Archive "<title>"?` / `You can bring it back on the computer.`
- Screen readers get the same actions on the row.
