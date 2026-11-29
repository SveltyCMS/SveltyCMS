/**
 * @file src/stores/screen-size-store.svelte.ts
 * @description Reactive screen size tracking using Svelte 5 runes.
 * Optimized for SSR-safety.
 */

export enum ScreenSize {
  XS = "xs",
  SM = "sm",
  MD = "md",
  LG = "lg",
  XL = "xl",
  XXL = "2xl",
}

export const BREAKPOINTS: Record<ScreenSize, number> = {
  [ScreenSize.XS]: 0,
  [ScreenSize.SM]: 640,
  [ScreenSize.MD]: 768,
  [ScreenSize.LG]: 1024,
  [ScreenSize.XL]: 1280,
  [ScreenSize.XXL]: 1536,
};

export function getScreenSize(width: number): ScreenSize {
  if (width >= BREAKPOINTS[ScreenSize.XXL]) return ScreenSize.XXL;
  if (width >= BREAKPOINTS[ScreenSize.XL]) return ScreenSize.XL;
  if (width >= BREAKPOINTS[ScreenSize.LG]) return ScreenSize.LG;
  if (width >= BREAKPOINTS[ScreenSize.MD]) return ScreenSize.MD;
  if (width >= BREAKPOINTS[ScreenSize.SM]) return ScreenSize.SM;
  return ScreenSize.XS;
}

/**
 * Viewport captured at module-evaluation time.
 *
 * The singleton is imported before the first client render, so seeding it here
 * makes hydration evaluate `screen.isMobile` / `isDesktop` against the real
 * viewport. Mounting in `onMount` instead painted the SSR 1024px layout first
 * and flipped the sidebars one frame later (measured on the admin shell).
 */
function initialViewport(): { width: number; height: number } {
  if (typeof window === "undefined") {
    return { width: 1024, height: 768 };
  }
  return {
    width: window.innerWidth || 1024,
    height: window.innerHeight || 768,
  };
}

const INITIAL_VIEWPORT = initialViewport();

class ScreenSizeStore {
  width = $state(INITIAL_VIEWPORT.width);
  height = $state(INITIAL_VIEWPORT.height);
  prefersReducedMotion = $state(false);

  // Memoized $derived breakpoints: only notify subscribers when crossing a breakpoint,
  // eliminating per-pixel resize thrashing across layout and sidebar consumers.
  size = $derived<ScreenSize>(getScreenSize(this.width));
  isMobile = $derived<boolean>(this.width < BREAKPOINTS[ScreenSize.MD]);
  isTablet = $derived<boolean>(
    this.width >= BREAKPOINTS[ScreenSize.MD] && this.width < BREAKPOINTS[ScreenSize.LG],
  );
  isDesktop = $derived<boolean>(this.width >= BREAKPOINTS[ScreenSize.LG]);

  private rafId: number | null = null;
  private cleanup?: () => void;

  constructor() {
    // Inert constructor for SSR safety
  }

  mount() {
    if (typeof window === "undefined" || !window.matchMedia) return;
    // Prevent listener leaks if mount() is called more than once.
    this.destroy();

    const update = () => {
      this.width = window.innerWidth;
      this.height = window.innerHeight;
      this.rafId = null;
    };

    const handleResize = () => {
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = requestAnimationFrame(update);
    };

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    this.prefersReducedMotion = motionQuery.matches;

    const handleMotionChange = (e: MediaQueryListEvent) => {
      this.prefersReducedMotion = e.matches;
    };

    motionQuery.addEventListener("change", handleMotionChange);
    window.addEventListener("resize", handleResize, { passive: true });

    update();

    this.cleanup = () => {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      window.removeEventListener("resize", handleResize);
      motionQuery.removeEventListener("change", handleMotionChange);
    };
  }

  destroy() {
    this.cleanup?.();
    this.cleanup = undefined;
  }
}

export const screen = new ScreenSizeStore();
