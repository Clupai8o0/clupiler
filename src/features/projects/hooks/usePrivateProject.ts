import { useEffect, useState } from "react";
import {
  operatorProject,
  type OperatorPolicy,
} from "../../agent-app/model/operatorPolicy";
import { windowProjectClient } from "../../orchestration/model/modelAvailability";

/**
 * Whether a project is private, by the same check the walls use. It starts
 * from the path as written, then follows links to the real folder. Null while
 * the policy is not known, which must never be shown as "not private".
 */
export function usePrivateProject(
  policy: OperatorPolicy | null,
  path: string | null,
): boolean | null {
  const [answer, setAnswer] = useState<{
    policy: OperatorPolicy;
    path: string;
    on: boolean;
  }>();
  useEffect(() => {
    if (!policy || !path) return;
    let active = true;
    void windowProjectClient(policy, path)
      .then((on) => {
        if (active) setAnswer({ policy, path, on });
      })
      .catch(() => {
        // Keep the answer for the path as written if resolving a link fails.
      });
    return () => {
      active = false;
    };
  }, [policy, path]);

  if (!policy || !path) return null;
  return answer?.policy === policy && answer.path === path
    ? answer.on
    : operatorProject(policy, path).client;
}
