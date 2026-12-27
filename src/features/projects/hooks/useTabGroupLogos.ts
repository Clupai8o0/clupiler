import { useEffect, useState } from "react";
import {
  loadTabGroupLogos,
  subscribeTabGroupAppearance,
  TAB_GROUP_LOGOS_CHANGED,
} from "../../workspace/model/tabGroups";

export function useTabGroupLogos(): Record<string, string> {
  const [logos, setLogos] = useState(loadTabGroupLogos);
  useEffect(() => {
    const refresh = () => setLogos(loadTabGroupLogos());
    window.addEventListener(TAB_GROUP_LOGOS_CHANGED, refresh);
    const stopOtherWindows = subscribeTabGroupAppearance(refresh);
    return () => {
      window.removeEventListener(TAB_GROUP_LOGOS_CHANGED, refresh);
      stopOtherWindows();
    };
  }, []);
  return logos;
}
