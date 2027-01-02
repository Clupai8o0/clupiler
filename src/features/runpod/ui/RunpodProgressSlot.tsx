import { lazy, Suspense, type ComponentProps } from "react";

const RunpodProgressHost = lazy(async () => {
  const module = await import("./RunpodProgressHost");
  return { default: module.RunpodProgressHost };
});

/** Keeps the pop-up out of the app's first load. */
export function RunpodProgressSlot(props: ComponentProps<typeof RunpodProgressHost>) {
  return (
    <Suspense fallback={null}>
      <RunpodProgressHost {...props} />
    </Suspense>
  );
}
