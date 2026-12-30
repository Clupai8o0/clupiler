import { ensureClaudeRegistered } from "../providers/claude/claudeAdapter";
import { ensureCodexRegistered } from "../providers/codex/codexAdapter";
import { ensureCursorRegistered } from "../providers/cursor/cursorAdapter";
import { ensureFxRegistered } from "../providers/fx/fxAdapter";
import { ensureGrokRegistered } from "../providers/grok/grokAdapter";
import { ensureHermesRegistered } from "../providers/hermes/hermesAdapter";
import { ensureOpenCodeRegistered } from "../providers/opencode/opencodeAdapter";
import { ensureOmpRegistered } from "../providers/omp/ompAdapter";
import { ensurePiRegistered } from "../providers/pi/piAdapter";
import { ensureAntigravityRegistered } from "../providers/antigravity/antigravityAdapter";
import { ensureDeepSeekRegistered } from "../providers/deepseek/deepseekAdapter";
import { ensureDevinRegistered } from "../providers/devin/devinAdapter";
import { acpAdapter } from "../providers/acp/acpAdapter";
import { registerAddedHarnesses } from "./registry";
import { shouldRegisterHarness } from "../../../features/switches/model/featureSwitches";

/** Register all known live harness adapters. Idempotent. */
export function registerBuiltinHarnesses(): void {
  ensureClaudeRegistered();
  ensureCursorRegistered();
  ensureCodexRegistered();
  ensureGrokRegistered();
  ensureOpenCodeRegistered();
  if (shouldRegisterHarness("pi")) ensurePiRegistered();
  if (shouldRegisterHarness("omp")) ensureOmpRegistered();
  if (shouldRegisterHarness("fx")) ensureFxRegistered();
  if (shouldRegisterHarness("hermes")) ensureHermesRegistered();
  ensureAntigravityRegistered();
  ensureDeepSeekRegistered();
  if (shouldRegisterHarness("devin")) ensureDevinRegistered();
  registerAddedHarnesses(acpAdapter);
}
