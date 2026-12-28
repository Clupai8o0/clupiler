import { useSyncExternalStore } from "react";
import {
  loadNotesPreference,
  saveNotesEnabled,
  subscribeNotesEnabled,
} from "../../settings/model/settings";
import { Group, Row, Toggle } from "../../settings/ui/settingsControls";
import {
  featureDef,
  featuresByGroup,
  isFeatureOn,
  resetFeature,
  setFeatureOn,
  usePendingFeature,
  type FeatureGroup,
  type FeatureId,
} from "../model/featureSwitches";

const GROUPS: Record<FeatureGroup, { title: string; description: string }> = {
  Workspace: {
    title: "Parts of the app",
    description: "Hide what you don't use.",
  },
  Providers: {
    title: "More agents",
    description: "Extra agents you can install and run in Clupiler.",
  },
  Integrations: {
    title: "More services",
    description: "Turn one on here, then connect it on the Services page.",
  },
};

// The parts people look for most come first.
const ORDER: FeatureGroup[] = ["Workspace", "Providers", "Integrations"];

/** Back at its usual setting, a feature follows that one again. */
function choose(id: FeatureId, on: boolean) {
  if (on === featureDef(id).defaultOn) {
    resetFeature(id);
  } else {
    setFeatureOn(id, on);
  }
}

/**
 * Notes has two saved switches: the feature itself, and an older preference
 * that hides it straight away. The row shows both as one.
 */
function useFeatureRow(id: FeatureId) {
  const pending = usePendingFeature(id);
  const notes = useSyncExternalStore(
    subscribeNotesEnabled,
    loadNotesPreference,
    loadNotesPreference,
  );
  if (id !== "notes") {
    return { on: pending, set: (on: boolean) => choose(id, on) };
  }
  return {
    on: pending && notes,
    set: (on: boolean) => {
      if (on && !pending) {
        choose(id, true);
      }
      saveNotesEnabled(on);
    },
  };
}

function FeatureRow({ id }: { id: FeatureId }) {
  const def = featureDef(id);
  const { on, set } = useFeatureRow(id);
  // Notes can be hidden without a restart, so only its feature switch waits.
  const waiting = usePendingFeature(id) !== isFeatureOn(id);

  return (
    <Row id={`feature-${id}`} label={def.label} description={def.description}>
      {waiting ? (
        <span className="text-[11px] text-amber-600/90 dark:text-amber-400/90">
          Restart to apply
        </span>
      ) : null}
      <Toggle label={def.label} on={on} onChange={set} />
    </Row>
  );
}

export function FeaturesSettings() {
  const groups = featuresByGroup();
  return (
    <>
      {ORDER.map((name) => {
        const features = groups.find(({ group }) => group === name)?.features;
        return features?.length ? (
          <Group key={name} {...GROUPS[name]}>
            {features.map((feature) => (
              <FeatureRow key={feature.id} id={feature.id} />
            ))}
          </Group>
        ) : null;
      })}
    </>
  );
}
