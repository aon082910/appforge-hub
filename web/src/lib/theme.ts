import { useEffect, useState } from "react";

const query = "(prefers-color-scheme: dark)";

/** True while the system uses a dark theme. The page colors follow it in CSS; the code editor needs it in JS. */
export function usePrefersDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const onChange = () => setDark(m.matches);
    m.addEventListener("change", onChange);
    return () => m.removeEventListener("change", onChange);
  }, []);
  return dark;
}
