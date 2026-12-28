import { createContext } from "react";

/** Menus must share the preview's place in the browser's top layer. */
export const FullScreenHost = createContext<HTMLElement | null>(null);
