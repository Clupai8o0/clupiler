/**
 * Composer drafts, keyed by session id.
 *
 * SessionPane keeps the text you are typing in a React ref so retyping while
 * the pane stays mounted does not re-render on every keystroke. This module
 * keeps each chat's typed text and attached files across pane unmounts and
 * across an app restart (through the chat state store).
 */
import {
  forgetDraft,
  moveDraft,
  saveDraft,
  savedDraft,
} from "../data/chatStateStore";
import type { Attachment } from "./session";
import { mcpTagParts, newMcpTag, type McpTag } from "./mcpPicker";
import { appendDraftLine } from "./quoteDraft";
import { hideKeys } from "../../../shared/lib/pastedKeys";

/** Only a task that inserted a line can remove it. Identical picks share it. */
export class ComposerDraft {
  text = "";
  private owners = new Map<string, Set<string>>();

  update(text: string) {
    if (this.text === text) return;
    this.text = text;
    if (!this.owners.size) return;
    const lines = new Set(text.split("\n"));
    for (const label of this.owners.keys()) {
      if (!lines.has(label)) this.owners.delete(label);
    }
  }

  includeOwners(other: ComposerDraft): void {
    for (const [label, keys] of other.owners) {
      this.owners.set(label, new Set([...(this.owners.get(label) ?? []), ...keys]));
    }
  }

  pick(label: string, key: string, ticked: boolean) {
    const owners = this.owners.get(label);
    if (ticked) {
      if (owners) {
        owners.add(key);
        return;
      }
      if (appendDraftLine(this.text, label) === this.text) return;
      this.owners.set(label, new Set([key]));
      return "line";
    }
    if (!owners?.delete(key) || owners.size) return;
    this.owners.delete(label);
    return "removeLine";
  }
}

const drafts = new Map<string, ComposerDraft>();
const mcpTags = new Map<string, McpTag[]>();
// Server picks follow the same in-memory lifetime as the visible draft's.
const stashedMcpTags = new Map<string, McpTag[]>();

function withoutPreviewUrl(file: Attachment): Attachment {
  const { previewUrl: _drop, ...rest } = file;
  return rest as Attachment;
}

// The chat state store is the one place a draft's text and files live. It is
// read at once from memory, and it is what another window's send or edit
// changes, so nothing here keeps a second copy that could outlive it.
function savedText(sessionId: string): string {
  return savedDraft(sessionId)?.text ?? "";
}

function savedFiles(sessionId: string): Attachment[] {
  return savedDraft(sessionId)?.attachments ?? [];
}

function keep(sessionId: string, text: string, attachments: Attachment[]): void {
  saveDraft(sessionId, { ...savedDraft(sessionId), text, attachments });
}

export function getComposerStash(sessionId: string): string | undefined {
  return savedDraft(sessionId)?.stash;
}

export function getStashedMcpTags(sessionId: string): McpTag[] {
  return stashedMcpTags.get(sessionId) ?? [];
}

export function setComposerStash(sessionId: string, stash: string | undefined, tags?: McpTag[]): void {
  // The stash is saved to disk, so a key in it is saved as its marker.
  if (stash) stash = hideKeys(stash).text;
  if (stash && tags?.length) stashedMcpTags.set(sessionId, tags);
  else stashedMcpTags.delete(sessionId);
  const draft = savedDraft(sessionId);
  if (draft?.stash === stash) return;
  saveDraft(sessionId, {
    text: draft?.text ?? "",
    attachments: draft?.attachments ?? [],
    stash: stash || undefined,
    review: draft?.review,
  });
}

/** The draft's line owners, with its text brought in line with the saved one. */
export function composerDraft(sessionId: string): ComposerDraft {
  let draft = drafts.get(sessionId);
  if (!draft) {
    draft = new ComposerDraft();
    drafts.set(sessionId, draft);
  }
  draft.update(savedText(sessionId));
  return draft;
}

export function getComposerDraft(sessionId: string): string | undefined {
  return savedText(sessionId) || undefined;
}

export function setComposerDraft(sessionId: string, text: string): void {
  if (text !== savedText(sessionId)) {
    keep(sessionId, text, savedFiles(sessionId));
  }
  if (text) {
    composerDraft(sessionId);
  } else {
    // An unchanged empty draft can still have a task awaiting insertion.
    const draft = drafts.get(sessionId);
    if (draft?.text) drafts.delete(sessionId);
    mcpTags.delete(sessionId);
  }
}

export function getComposerAttachments(sessionId: string): Attachment[] {
  return [...savedFiles(sessionId)];
}

export function setComposerAttachments(sessionId: string, files: Attachment[]): void {
  if (!files.length && !savedFiles(sessionId).length) return;
  keep(sessionId, savedText(sessionId), files.map(withoutPreviewUrl));
}

export function getComposerMcpTags(sessionId: string): McpTag[] {
  return mcpTags.get(sessionId) ?? [];
}

export function setComposerMcpTags(sessionId: string, tags: McpTag[]): void {
  if (tags.length > 0) {
    mcpTags.set(sessionId, tags);
  } else {
    mcpTags.delete(sessionId);
  }
}

// Two composers can have picked different servers under the same short name.
function mergeTags(text: string, moving: McpTag[] = [], kept: McpTag[] = []) {
  const tags = [...kept];
  const renamed = new Map<string, string>();
  for (const tag of moving) {
    const other = tags.find((entry) => entry.token === tag.token);
    if (!other) {
      tags.push(tag);
    } else if (
      other.server.provider !== tag.server.provider ||
      other.server.configPath !== tag.server.configPath ||
      other.server.scope !== tag.server.scope ||
      other.server.name !== tag.server.name
    ) {
      const next = newMcpTag(tag.server, [...tags, ...moving]);
      tags.push(next);
      renamed.set(tag.token, next.token);
    }
  }
  if (renamed.size) {
    text = mcpTagParts(text, moving)
      .map((part) => part.tag ? renamed.get(part.tag.token) ?? part.text : part.text)
      .join("");
  }
  return { text, tags };
}

/** Keeps an unsent message when its chat gets another session id. */
export function moveComposerDraft(from: string, to: string): void {
  const source = savedDraft(from);
  const typed = mergeTags(source?.text ?? "", mcpTags.get(from), mcpTags.get(to));
  const held = mergeTags(source?.stash ?? "", stashedMcpTags.get(from), stashedMcpTags.get(to));
  const moving = source && { ...source, text: typed.text, stash: held.text || undefined };
  if (!moveDraft(from, to, moving)) {
    return;
  }
  const draft = drafts.get(from);
  if (draft) {
    const kept = drafts.get(to);
    if (kept) {
      draft.includeOwners(kept);
    }
    drafts.set(to, draft);
    drafts.delete(from);
  }
  mcpTags.delete(from);
  stashedMcpTags.delete(from);
  if (typed.tags.length) {
    mcpTags.set(to, typed.tags);
  }
  if (held.tags.length) {
    stashedMcpTags.set(to, held.tags);
  }
}

/** Holds a host chat's draft while no tab shows the chat. */
export const hostChatDraftKey = (hostSessionId: string): string => `host-chat:${hostSessionId}`;

export function clearComposerDraft(sessionId: string): void {
  drafts.delete(sessionId);
  mcpTags.delete(sessionId);
  stashedMcpTags.delete(sessionId);
  forgetDraft(sessionId);
}

export function resetComposerDrafts(): void {
  drafts.clear();
  mcpTags.clear();
  stashedMcpTags.clear();
}

const openComposers = new Map<string, (text: string) => void>();

/** Hands text that comes back late to the composer open for its session now. */
export function takeReturnedText(sessionId: string, take: (text: string) => void): () => void {
  openComposers.set(sessionId, take);
  return () => {
    if (openComposers.get(sessionId) === take) openComposers.delete(sessionId);
  };
}

/** Puts text after what is typed, in the open composer or in the kept draft. */
export function returnToComposer(sessionId: string, text: string): void {
  const take = openComposers.get(sessionId);
  if (take) {
    take(text);
    return;
  }
  const typed = getComposerDraft(sessionId);
  setComposerDraft(sessionId, typed?.trim() ? `${typed}\n\n${text}` : text);
}
