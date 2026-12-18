import { useSyncExternalStore } from "react";

/** Light / dark / system, stored in localStorage("theme"); the `dark` class on <html> drives Tailwind. */
export type Theme = "light" | "dark" | "system";

const media = () => window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

export function storedTheme(): Theme {
  const t = localStorage.getItem("theme");
  return t === "light" || t === "dark" ? t : "system";
}
export function resolvedTheme(t: Theme = storedTheme()): "light" | "dark" {
  return t === "system" ? (media().matches ? "dark" : "light") : t;
}
export function applyTheme(t: Theme = storedTheme()) {
  document.documentElement.classList.toggle("dark", resolvedTheme(t) === "dark");
}
export function setTheme(t: Theme) {
  if (t === "system") localStorage.removeItem("theme");
  else localStorage.setItem("theme", t);
  applyTheme(t);
  for (const l of listeners) l();
}
media().addEventListener("change", () => {
  if (storedTheme() === "system") applyTheme("system");
  for (const l of listeners) l();
});

const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
export function useTheme() {
  const theme = useSyncExternalStore(subscribe, storedTheme);
  const resolved = useSyncExternalStore(subscribe, () => resolvedTheme());
  return { theme, resolvedTheme: resolved, setTheme };
}
