import { useCallback, useEffect, useState } from "react";
import type { OperatorPolicy } from "../model/operatorPolicy";
import {
  loadOperatorPolicy,
  saveOperatorPolicy,
  subscribeOperatorPolicy,
} from "../data/operatorPolicyStore";

export type OperatorPolicyState = {
  /** null until the file has been read, and again when it can't be. */
  policy: OperatorPolicy | null;
  error: string | null;
  /**
   * Changes the saved file, starting from what it holds now. Rejects when the
   * save fails; the last good policy stays in `policy`. Return the policy
   * unchanged to skip the write.
   */
  update(change: OperatorPolicyChange): Promise<OperatorPolicy>;
};

export type OperatorPolicyChange = (
  current: OperatorPolicy,
) => OperatorPolicy | Promise<OperatorPolicy>;

// Every save writes the whole file, so edits take turns and each one reads the
// file first. Two cards saving at once must never undo each other: a lost
// "private" would show one client's chats to another project.
let turn: Promise<unknown> = Promise.resolve();

export function updateOperatorPolicy(
  change: OperatorPolicyChange,
): Promise<OperatorPolicy> {
  const edit = turn.then(async () => {
    for (;;) {
      const current = await loadOperatorPolicy({ fresh: true });
      const next = await change(current);
      if (next === current) return current;
      // Not saved when another window got there first: start again from its file.
      if (await saveOperatorPolicy(next, current)) return next;
    }
  });
  turn = edit.catch(() => undefined);
  return edit;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The Operator policy file, re-read whenever any part of the app saves it. */
export function useOperatorPolicy(): OperatorPolicyState {
  const [policy, setPolicy] = useState<OperatorPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const read = () => {
      let pending: Promise<OperatorPolicy>;
      try {
        pending = loadOperatorPolicy();
      } catch (failure) {
        pending = Promise.reject(failure);
      }
      pending.then(
        (next) => {
          if (active) {
            setPolicy(next);
            setError(null);
          }
        },
        (failure: unknown) => {
          if (active) {
            // An old answer could show a private project as open.
            setPolicy(null);
            setError(errorText(failure));
          }
        },
      );
    };
    read();
    const unsubscribe = subscribeOperatorPolicy(read);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const update = useCallback(async (change: OperatorPolicyChange) => {
    try {
      const next = await updateOperatorPolicy(change);
      setPolicy(next);
      setError(null);
      return next;
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  }, []);

  return { policy, error, update };
}
