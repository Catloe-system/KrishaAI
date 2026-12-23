/**
 * screenGrounding.ts
 * ---------------------------------------------------------------------------
 * Turns "where the model thinks it saw something" into an exact click point.
 *
 * Two local signals are combined:
 *   - the screenshot guess (the model's x, y, or the control name it read), and
 *   - the screen-text layer (UI Automation names + bounds from the observation).
 *
 * If the model names a control, the click goes to that control's center. If it
 * only gives a point and the point lands inside a named control, the click is
 * snapped to the center of the smallest such control. Anything else keeps the
 * model's point unchanged.
 * ---------------------------------------------------------------------------
 */
import type { ScreenElement } from './computerUseTypes';

export interface ScreenBox {
  width: number;
  height: number;
}

export interface ClickPoint {
  x: number;
  y: number;
  /** The control the point was snapped to, when one matched. */
  label?: string;
  /** 'text' = matched by the control name; 'element' = point was inside a control. */
  via?: 'text' | 'element';
}

export const normalizeScreenLabel = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

const isValidElement = (e: ScreenElement): boolean =>
  !!e &&
  typeof e.name === 'string' &&
  e.name.trim().length > 0 &&
  !!e.bounds &&
  Number.isFinite(e.bounds.x) &&
  Number.isFinite(e.bounds.y) &&
  Number.isFinite(e.bounds.width) &&
  Number.isFinite(e.bounds.height) &&
  e.bounds.width > 0 &&
  e.bounds.height > 0;

export const elementArea = (e: ScreenElement): number => e.bounds.width * e.bounds.height;

export function elementCenter(e: Pick<ScreenElement, 'bounds'>): { x: number; y: number } {
  return { x: Math.round(e.bounds.x + e.bounds.width / 2), y: Math.round(e.bounds.y + e.bounds.height / 2) };
}

/**
 * Find the best visible control for a name. Prefers an exact name match, then a
 * prefix match, then a contains match. Among matches, picks the smallest control
 * (the label/button, not its big container).
 */
export function findScreenElement(elements: ScreenElement[] | undefined, text: string): ScreenElement | null {
  if (!elements?.length) return null;
  const needle = normalizeScreenLabel(text);
  if (!needle) return null;
  const usable = elements.filter(isValidElement).sort((a, b) => elementArea(a) - elementArea(b));
  return (
    usable.find((e) => normalizeScreenLabel(e.name) === needle) ??
    usable.find((e) => normalizeScreenLabel(e.name).startsWith(needle)) ??
    usable.find((e) => normalizeScreenLabel(e.name).includes(needle)) ??
    null
  );
}

/** Do not snap a point to the center of a huge container (a pane, a document body). */
const MAX_TARGET_AREA_FRACTION = 0.2;

function isReasonableTarget(e: ScreenElement, screen?: ScreenBox): boolean {
  if (screen && screen.width > 0 && screen.height > 0) {
    return elementArea(e) <= screen.width * screen.height * MAX_TARGET_AREA_FRACTION;
  }
  return elementArea(e) <= 400_000;
}

/**
 * Pick the exact click point from the screenshot guess + screen text.
 *  1. If `text` names a control, click the center of the best matching control.
 *  2. Otherwise, if the guessed (x, y) is inside a named control of a normal
 *     size, snap to the center of the smallest one.
 *  3. Otherwise keep the guessed point (unlabeled spots such as chat rows or images).
 */
export function resolveClickPoint(
  o: { elements?: ScreenElement[]; screen?: ScreenBox },
  x: number,
  y: number,
  text?: string,
): ClickPoint {
  if (text) {
    const named = findScreenElement(o.elements, text);
    if (named) return { ...elementCenter(named), label: named.name, via: 'text' };
  }
  const els = (o.elements ?? []).filter(isValidElement).sort((a, b) => elementArea(a) - elementArea(b));
  const hit = els.find(
    (e) =>
      isReasonableTarget(e, o.screen) &&
      x >= e.bounds.x &&
      x <= e.bounds.x + e.bounds.width &&
      y >= e.bounds.y &&
      y <= e.bounds.y + e.bounds.height,
  );
  if (hit) return { ...elementCenter(hit), label: hit.name, via: 'element' };
  return { x, y };
}

/**
 * The screen changed while the model was deciding: move the click to the same
 * target on the fresh screen, or say why it cannot be retargeted.
 */
export function regroundClickOnChange(
  prev: { elements?: ScreenElement[]; screen?: ScreenBox },
  fresh: { elements?: ScreenElement[]; screen?: ScreenBox },
  action: { x: number; y: number; text?: string },
): { ok: true; point: ClickPoint } | { ok: false; reason: string } {
  if (action.text) {
    const hit = findScreenElement(fresh.elements, action.text);
    if (hit) return { ok: true, point: { ...elementCenter(hit), label: hit.name, via: 'text' } };
    return { ok: false, reason: `"${action.text}" is not on the new screen` };
  }
  const before = resolveClickPoint(prev, action.x, action.y);
  if (before.label) {
    const want = normalizeScreenLabel(before.label);
    const same = (fresh.elements ?? []).filter(isValidElement).filter((e) => normalizeScreenLabel(e.name) === want);
    if (same.length > 0) {
      const pick = same
        .map((e) => ({ e, c: elementCenter(e) }))
        .sort((a, b) => Math.hypot(a.c.x - before.x, a.c.y - before.y) - Math.hypot(b.c.x - before.x, b.c.y - before.y))[0].e;
      return { ok: true, point: { ...elementCenter(pick), label: pick.name, via: 'element' } };
    }
    return { ok: false, reason: `"${before.label}" is not on the new screen` };
  }
  return { ok: false, reason: 'the old click point was not on a named control' };
}
