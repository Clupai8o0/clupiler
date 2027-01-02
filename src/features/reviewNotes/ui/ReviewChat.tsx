import { createContext, useContext, useMemo, type ReactNode } from "react";
import { nativeModelId } from "../../sessions/model/models";
import { sessionWorkCwd, type Session } from "../../sessions/model/session";

/** The chat a diff belongs to: whose notes and ticks, and who writes a guide. */
export type ReviewChat = {
  chatId: string;
  harness: Session["harness"];
  cwd: string;
  providerAccountId?: string;
  model?: string;
};

type ChatSession = Pick<Session, "id" | "harness" | "model" | "cwd" | "providerAccountId"> & {
  worktreeCwd?: string;
};

const ReviewChatContext = createContext<ReviewChat | undefined>(undefined);

export function useReviewChat(): ReviewChat | undefined {
  return useContext(ReviewChatContext);
}

export function ReviewChatProvider({ session, children }: { session: ChatSession | undefined; children: ReactNode }) {
  const chatId = session?.id;
  const harness = session?.harness;
  const cwd = session ? sessionWorkCwd(session) : "";
  const providerAccountId = session?.providerAccountId;
  const model = session ? nativeModelId(session.model).trim() || undefined : undefined;
  // A session object changes with every streamed word; what a diff needs does not.
  const chat = useMemo(
    () => (chatId && harness ? { chatId, harness, cwd, providerAccountId, model } : undefined),
    [chatId, harness, cwd, providerAccountId, model],
  );
  return <ReviewChatContext.Provider value={chat}>{children}</ReviewChatContext.Provider>;
}
