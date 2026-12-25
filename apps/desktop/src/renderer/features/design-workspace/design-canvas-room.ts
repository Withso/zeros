import type { DesignViewport } from "./design-canvas-math";
import type { DesignCardKind } from "./state/design-cards";

const GLIDE_MS = 200;
const gliding = new WeakSet<Element>();

/** Whether the canvas moves by itself: what floats at the selection goes along
 * instead of stepping aside. */
export const isDesignCanvasGliding = (world: Element): boolean => gliding.has(world);

const sameCamera = (left: DesignViewport, right: DesignViewport) =>
  left.zoom === right.zoom && Math.abs(left.panX - right.panX) < 0.01 && Math.abs(left.panY - right.panY) < 0.01;

/** Moves the canvas sideways when a card opens where there is no room, at the
 * same zoom, and back when it closes, unless a person moved it since. Any input
 * stops a glide where it is. */
export class DesignCanvasRoom {
  /** How far each open card moved the canvas, and where it all rests. */
  private readonly lent = new Map<DesignCardKind, number>();
  private rest: DesignViewport | null = null;
  private stopGlide: (() => void) | null = null;

  constructor(private readonly host: {
    world(): Element | null;
    camera(): DesignViewport;
    /** Paints a camera. Unless it is the last one, more follow or input takes over. */
    paint(camera: DesignViewport, last: boolean): void;
  }) {}

  make(card: DesignCardKind, distance: number, instant: boolean): void {
    // Where a person moved the canvas, earlier room is no longer owed.
    if (!this.untouched()) this.lent.clear();
    this.lent.set(card, (this.lent.get(card) ?? 0) + distance);
    this.move(distance, instant);
  }

  giveBack(card: DesignCardKind, instant: boolean): void {
    const distance = this.lent.get(card);
    this.lent.delete(card);
    if (distance && this.untouched()) this.move(-distance, instant);
  }

  private untouched(): boolean {
    return this.rest !== null && (this.stopGlide !== null || sameCamera(this.host.camera(), this.rest));
  }

  private move(distance: number, instant: boolean): void {
    const { zoom, panX, panY } = this.stopGlide && this.rest ? this.rest : this.host.camera();
    this.rest = { zoom, panX: panX + distance, panY };
    this.glide(this.rest, instant);
  }

  stop(): void { this.stopGlide?.(); }

  private glide(to: DesignViewport, instant: boolean): void {
    this.stop();
    const world = this.host.world();
    if (!world) return;
    gliding.add(world);
    if (instant) {
      this.host.paint(to, true);
      gliding.delete(world);
      return;
    }
    const from = this.host.camera(), start = performance.now();
    let shown = from, frame = 0;
    const inputs = ["pointerdown", "wheel", "keydown"] as const, options = { capture: true, passive: true };
    const stop = () => {
      cancelAnimationFrame(frame);
      gliding.delete(world);
      for (const input of inputs) window.removeEventListener(input, stop, options);
      this.stopGlide = null;
    };
    const step = (now: number) => {
      // Something else moved the camera: a fit, a page, a reveal.
      if (!sameCamera(this.host.camera(), shown)) return stop();
      const part = Math.min(1, Math.max(0, now - start) / GLIDE_MS);
      shown = { zoom: to.zoom, panX: to.panX - (to.panX - from.panX) * (1 - part) ** 3, panY: to.panY };
      this.host.paint(shown, part === 1);
      if (part === 1) stop();
      else frame = requestAnimationFrame(step);
    };
    for (const input of inputs) window.addEventListener(input, stop, options);
    this.stopGlide = stop;
    frame = requestAnimationFrame(step);
  }
}
