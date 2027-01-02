export function formatMemoryBytes(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return mb >= 1024
    ? `${(mb / 1024).toFixed(1)} GB`
    : mb < 1
      ? "<1 MB"
      : `${Math.round(mb)} MB`;
}

/** ps reports CPU per core, so 250% means two and a half cores busy. */
export function formatCpu(percent: number): string {
  return `${Math.round(percent)}%`;
}
