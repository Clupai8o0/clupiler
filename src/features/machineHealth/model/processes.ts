import { invoke } from "@tauri-apps/api/core";
import type { HealthProcess } from "./healthRows";

export function readProcesses(): Promise<HealthProcess[]> {
  return invoke<HealthProcess[]>("resource_processes");
}

export function readTotalMemory(): Promise<number | null> {
  return invoke<number | null>("resource_total_memory");
}
