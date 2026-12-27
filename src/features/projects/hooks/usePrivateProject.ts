import { useEffect, useState } from "react";
import {
  operatorProject,
  type OperatorPolicy,
} from "../../agent-app/model/operatorPolicy";
import { windowProjectClient } from "../../orchestration/model/modelAvailability";

/**
 * Whether a project is private, by the same check the walls use: the path as
 * written, then the real folder it links to. Null until both are known, which
 * must never be shown as "not private".
 */
export function usePrivateProject(
  policy: OperatorPolicy | null,
  path: string | null,
): boolean | null {
  const [answer, setAnswer] = useState<{ path: string; on: boolean }>();
  useEffect(() => {
    if (!policy || !path) return;
    let active = true;
    void windowProjectClient(policy, path)
      // If a link can't be followed, the path as written decides.
      .catch(() => operatorProject(policy, path).client)
      .then((on) => {
        if (active) setAnswer({ path, on });
      });
    return () => {
      active = false;
    };
  }, [policy, path]);

  if (!policy || !path) return null;
  // After an edit the last answer stays until the new one is in.
  return (
    operatorProject(policy, path).client ||
    (answer?.path === path ? answer.on : null)
  );
}
