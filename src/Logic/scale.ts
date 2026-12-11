// UI dedsigned based on 1080p, and rescaled to the actual screen size. The root font size is used to scale rem units.
const DESIGN_REM = 16;

// How big the screen is compared to 1080p (1 at 1080p, about 0.71 at 1366x768).
export function uiScale(): number {
  if (typeof document === "undefined") return 1;
  const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return root > 0 ? root / DESIGN_REM : 1;
}

export const rem = (designPx: number) => `${designPx / DESIGN_REM}rem`;
