import { useEffect, useRef } from 'react';
import { totalOf, type EntryLine, type Side } from './landing-week.ts';

// The fine line patterns of banknotes, drawn from an entry: one set of lines for its debits, one for
// its credits, each bent by the amounts. So every entry has a seal of its own.

const SIDES: Side[] = ['debit', 'credit'];
/** The waves around the circle, one for each line of an entry. */
const WAVES = [6, 11, 17, 23, 31];
const DURATION = 1100;

type Shape = number[];
/** How strongly each wave bends the lines. Only for drawing, so it may be inexact. */
function shapeOf(lines: EntryLine[], side: Side): Shape {
  const amounts = lines.filter((line) => line.side === side).map(({ amount }) => Number(amount));
  const total = Number(totalOf(lines, side)) || 1;
  return WAVES.map((_, index) => Math.sqrt((amounts[index] ?? 0) / total / Math.max(1, amounts.length)));
}
function draw(canvas: HTMLCanvasElement, shape: Shape, side: Side, rings: number): void {
  const size = canvas.width;
  const pen = canvas.getContext('2d');
  if (!pen || !size) return;
  const steps = size > 500 ? 720 : 360;
  const turn = (side === 'debit' ? 1 : -1) * Math.PI;
  // The waves are the same on every ring, only shifted, so they are worked out once.
  const waves = shape.map((strength, wave) => {
    const around = Array.from({ length: steps + 1 }, (_, step) => ((WAVES[wave] ?? 0) * step * 2 * Math.PI) / steps + wave);
    return { strength, sin: around.map(Math.sin), cos: around.map(Math.cos) };
  }).filter(({ strength }) => strength > 0.001);
  pen.clearRect(0, 0, size, size);
  pen.strokeStyle = getComputedStyle(canvas).color;
  pen.lineWidth = Math.max(1, size / 1100);
  for (let ring = 0; ring < rings; ring++) {
    const out = ring / (rings - 1);
    const shift = { sin: Math.sin(turn * out), cos: Math.cos(turn * out) };
    const bend = 0.15 * Math.sin(Math.PI * out + 0.35);
    pen.beginPath();
    for (let step = 0; step <= steps; step++) {
      let wave = 0;
      for (const { strength, sin, cos } of waves) wave += strength * ((sin[step] ?? 0) * shift.cos + (cos[step] ?? 0) * shift.sin);
      const radius = (size / 2) * (0.24 + 0.6 * out + bend * wave);
      const angle = (step * 2 * Math.PI) / steps;
      pen.lineTo(size / 2 + radius * Math.cos(angle), size / 2 + radius * Math.sin(angle));
    }
    pen.stroke();
  }
}

/** The seal of an entry. A change of the entry bends the lines to their new shape. */
export function Seal({ entry, rings = 34 }: { entry: EntryLine[]; rings?: number }) {
  const place = useRef<HTMLDivElement>(null);
  const shown = useRef<Shape[] | null>(null);
  useEffect(() => {
    const seal = place.current;
    if (!seal || !('ResizeObserver' in window)) return;
    const canvases = [...seal.querySelectorAll('canvas')];
    const from = shown.current;
    const to = SIDES.map((side) => shapeOf(entry, side));
    const paint = (shapes: Shape[]) => {
      shown.current = shapes;
      canvases.forEach((canvas, index) => {
        const side = SIDES[index];
        const shape = shapes[index];
        if (side && shape) draw(canvas, shape, side, rings);
      });
    };
    let frame = 0;
    const still = window.matchMedia(`(prefers-reduced-motion: reduce)`).matches;
    if (!from || still) paint(to);
    else {
      const start = performance.now();
      const move = (now: number) => {
        const done = Math.min(1, Math.max(0, (now - start) / DURATION));
        const eased = 1 - (1 - done) ** 4;
        paint(to.map((shape, side) => shape.map((end, wave) => {
          const begin = from[side]?.[wave] ?? 0;
          return begin + (end - begin) * eased;
        })));
        if (done < 1) frame = requestAnimationFrame(move);
      };
      frame = requestAnimationFrame(move);
    }
    // Sharp at the size it has on this screen.
    const sizes = new ResizeObserver(() => {
      const size = Math.round(seal.clientWidth * Math.min(2, window.devicePixelRatio));
      if (canvases[0]?.width === size) return;
      for (const canvas of canvases) canvas.width = canvas.height = size;
      paint(shown.current ?? to);
    });
    sizes.observe(seal);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
    };
  }, [entry, rings]);
  return (
    <div className="seal" ref={place} aria-hidden="true">
      {SIDES.map((side) => <canvas key={side} className={side} width="0" height="0" />)}
    </div>
  );
}
