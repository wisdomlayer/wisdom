'use client';

import { useCallback, useEffect, useState } from 'react';

/** The right panel's width (design policy 5.40): dragged by its left edge, or expanded to most of
 * the screen to read turns and outputs, and restored. Remembered in this browser only. */
export const PANEL = { min: 320, normal: 400, nav: 232, grip: 6, minMain: 480 } as const;
const WIDTH = 'wisdom-panel-width', WIDE = 'wisdom-panel-wide';

const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string | undefined) => {
  try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* a private window: lasts this page */ }
};

/** The widest the panel may be: the main column keeps room to read. */
export function widest(bodyWidth: number): number {
  return Math.max(PANEL.min, bodyWidth - PANEL.nav - PANEL.grip - PANEL.minMain);
}

/** A width kept within the panel's bounds. */
export function within(px: number, bodyWidth: number): number {
  return Math.round(Math.min(widest(bodyWidth), Math.max(PANEL.min, px)));
}

export function usePanelWidth() {
  const [width, setWidth] = useState<number>(PANEL.normal);
  const [wide, setWide] = useState(false);
  const bodyWidth = () => document.querySelector('.body')?.clientWidth ?? window.innerWidth;
  // The saved choice, and the window's size, after the first paint (the server knows neither).
  useEffect(() => {
    const fit = () => {
      const isWide = read(WIDE) === '1';
      setWide(isWide);
      setWidth(isWide ? widest(bodyWidth()) : within(Number(read(WIDTH)) || PANEL.normal, bodyWidth()));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, []);
  useEffect(() => { document.documentElement.style.setProperty('--panel-w', `${width}px`); }, [width]);

  /** While dragging: follows the pointer; `done` keeps it. */
  const drag = useCallback((px: number, done = false) => {
    const w = within(px, bodyWidth());
    setWidth(w);
    if (done) { write(WIDTH, String(w)); write(WIDE, undefined); setWide(false); }
  }, []);
  const expand = useCallback(() => { write(WIDE, '1'); setWide(true); setWidth(widest(bodyWidth())); }, []);
  const restore = useCallback(() => { write(WIDE, undefined); setWide(false); setWidth(within(Number(read(WIDTH)) || PANEL.normal, bodyWidth())); }, []);
  const reset = useCallback(() => { write(WIDTH, undefined); write(WIDE, undefined); setWide(false); setWidth(within(PANEL.normal, bodyWidth())); }, []);
  return { width, wide, drag, expand, restore, reset };
}
