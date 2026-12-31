import { beforeEach } from "vitest";
import { forceAllFeaturesOn } from "./features/switches/model/featureSwitches";

forceAllFeaturesOn(true);

// Every test starts with nothing saved. Loaded here, not at the top, so a
// test file's own mocks are in place before the store's imports are read.
beforeEach(async () => {
  const { resetSavedChatState } = await import("./features/sessions/data/chatStateStore");
  resetSavedChatState();
});