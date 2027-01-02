import { useState, useSyncExternalStore } from "react";
import {
  keepAwakeMode,
  setKeepAwakeMode,
  subscribeKeepAwake,
  type KeepAwakeMode,
} from "../../power/model/keepAwake";
import { Row, Segmented } from "./settingsControls";

const label = "Keep the Mac awake while agents work";

export function KeepAwakeRow() {
  const mode = useSyncExternalStore(subscribeKeepAwake, keepAwakeMode, keepAwakeMode);
  const [failed, setFailed] = useState(false);
  return (
    <Row
      id="keep-awake"
      label={label}
      description={failed ? "Could not save this setting. Try again." : "The screen can still sleep."}
    >
      <Segmented<KeepAwakeMode>
        label={label}
        value={mode}
        optionIdPrefix="keep-awake"
        options={[
          { value: "always", label: "Always" },
          { value: "notSaving", label: "Not in power saving" },
          { value: "never", label: "Never" },
        ]}
        onChange={(next) => setFailed(!setKeepAwakeMode(next))}
      />
    </Row>
  );
}
