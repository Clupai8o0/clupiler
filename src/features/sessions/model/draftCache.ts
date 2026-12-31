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
import type { McpTag } from "./mcpPicker";
import { appendDraftLine } from "./quoteDraft";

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
const composerAttachments = new Map<string, Attachment[]>();

function withoutPreviewUrl(file: Attachment): Attachment {
  const { previewUrl: _drop, ...rest } = file;
  return rest as Attachment;
}

function rememberedAttachments(sessionId: string): Attachment[] {
  return composerAttachments.get(sessionId) ?? savedDraft(sessionId)?.attachments ?? [];
}

/** The store keeps what is passed here: the text as it is now, not an older saved one. */
function keep(sessionId: string, text: string, attachments: Attachment[]): void {
  if (!text && !attachments.length) {
    forgetDraft(sessionId);
    return;
  }
  saveDraft(sessionId, { text, attachments });
}

export function composerDraft(sessionId: string): ComposerDraft {
  let draft = drafts.get(sessionId);
  if (!draft) {
    draft = new ComposerDraft();
    const saved = savedDraft(sessionId);
    if (saved?.text) draft.update(saved.text);
    drafts.set(sessionId, draft);
  }
  return draft;
}

export function getComposerDraft(sessionId: string): string | undefined {
  const text = drafts.get(sessionId)?.text ?? savedDraft(sessionId)?.text;
  return text || undefined;
}

export function setComposerDraft(sessionId: string, text: string): void {
  if (text) {
    composerDraft(sessionId).update(text);
  } else {
    // An unchanged empty draft can still have a task awaiting insertion.
    if (drafts.get(sessionId)?.text) drafts.delete(sessionId);
    mcpTags.delete(sessionId);
  }
  if (text !== (savedDraft(sessionId)?.text ?? "")) {
    keep(sessionId, text, rememberedAttachments(sessionId));
  }
}

export function getComposerAttachments(sessionId: string): Attachment[] {
  const kept = rememberedAttachments(sessionId);
  return kept.length ? [...kept] : [];
}

export function setComposerAttachments(sessionId: string, files: Attachment[]): void {
  const kept = files.map(withoutPreviewUrl);
  if (!kept.length && !rememberedAttachments(sessionId).length) return;
  composerAttachments.set(sessionId, kept);
  keep(sessionId, getComposerDraft(sessionId) ?? "", kept);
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

/** Keeps an unsent message when its chat gets another session id. */
export function moveComposerDraft(from: string, to: string): void {
  const draft = drafts.get(from);
  const tags = mcpTags.get(from);
  const files = composerAttachments.get(from);
  const saved = savedDraft(from);
  drafts.delete(from);
  mcpTags.delete(from);
  composerAttachments.delete(from);
  moveDraft(from, to);
  if (saved) {
    // The store put the moved message in `to`'s place: read it from there.
    drafts.delete(to);
    composerAttachments.delete(to);
  }
  if (draft?.text) drafts.set(to, draft);
  if (tags) mcpTags.set(to, tags);
  if (files?.length) composerAttachments.set(to, files);
}

/** Holds a host chat's draft while no tab shows the chat. */
export const hostChatDraftKey = (hostSessionId: string): string => `host-chat:${hostSessionId}`;

export function clearComposerDraft(sessionId: string): void {
  drafts.delete(sessionId);
  mcpTags.delete(sessionId);
  composerAttachments.delete(sessionId);
  forgetDraft(sessionId);
}

export function resetComposerDrafts(): void {
  drafts.clear();
  mcpTags.clear();
  composerAttachments.clear();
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