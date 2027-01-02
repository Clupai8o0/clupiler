import { invoke } from "@tauri-apps/api/core";
import type { HealthProcess } from "./healthRows";

export function readProcesses(): Promise<HealthProcess[]> { return invoke<HealthProcess[]>("resource_processes"); }

export type AppUsage = { memoryBytes: number; cpuPercent: number };

export function readAppUsage(): Promise<AppUsage | null> {
  return invoke<AppUsage | null>("resource_app_usage");
}
