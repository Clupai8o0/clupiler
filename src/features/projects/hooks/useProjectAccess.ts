import { useEffect, useState } from "react";
import {
  operatorProject,
  operatorProjectOn,
  operatorVerifyCommand,
  type OperatorPolicy,
} from "../../agent-app/model/operatorPolicy";
import { windowRealPath } from "../../orchestration/model/modelAvailability";

export type ProjectAccess = {
  /** Chats here may see, message and start other chats. */
  operator: boolean;
  verifyCommand: string;
};

/**
 * What applies to a project, counting rules on the folder it links to, as the
 * walls and the checks do. Null until known.
 */
export function useProjectAccess(
  policy: OperatorPolicy | null,
  path: string | null,
): ProjectAccess | null {
  const [answer, setAnswer] = useState<ProjectAccess & { path: string }>();
  // Most setups have no such rule, and then there is no link to follow.
  const linkMatters =
    !!policy &&
    Object.values(policy.projects).some(
      (rule) => rule.operator === false || rule.verifyCommand,
    );

  useEffect(() => {
    if (!policy || !path || !linkMatters) return;
    let active = true;
    void Promise.all([
      operatorProjectOn(policy, path, windowRealPath),
      operatorVerifyCommand(policy, path, windowRealPath),
    ]).then(([operator, verifyCommand = ""]) => {
      if (active) setAnswer({ path, operator, verifyCommand });
    });
    return () => {
      active = false;
    };
  }, [policy, path, linkMatters]);

  if (!policy || !path) return null;
  if (!linkMatters) return { operator: true, verifyCommand: "" };
  // After an edit the last answer stays until the new one is in.
  if (answer?.path !== path) return null;
  return {
    operator: answer.operator && operatorProject(policy, path).operator,
    verifyCommand: answer.verifyCommand,
  };
}
