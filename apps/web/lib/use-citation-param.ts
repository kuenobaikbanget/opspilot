import { useEffect, useState } from "react";
import { safeCitationParam } from "./citation-links";

/**
 * Reads one citation deep-link query parameter (e.g. `?host=`) from the current
 * URL on mount and on history (back/forward) navigation. Citation links are
 * rendered on `/assistant`, so following one always mounts the target page
 * fresh. Values are validated by `safeCitationParam`; malformed or unsafe
 * parameters resolve to `null`.
 */
export function useCitationParam(name: string): string | null {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setValue(safeCitationParam(window.location.search, name));
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, [name]);
  return value;
}
