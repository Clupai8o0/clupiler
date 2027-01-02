import { invoke } from "@tauri-apps/api/core";
import type { HealthProcess } from "./healthRows";

export function readProcesses(): Promise<HealthProcess[]> { return invoke<HealthProcess[]>("resource_processes"); }

export type AppUsage = { memoryBytes: number; cpuPercent: number };

export function readAppUsage(): Promise<AppUsage | null> {
  return invoke<AppUsage | null>("resource_app_usage");
}

export function readTotalMemory(): Promise<number | null> {
  return invoke<number | null>("resource_total_memory");
}
