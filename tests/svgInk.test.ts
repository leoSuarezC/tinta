import { describe, expect, it } from 'vitest';
import { inkBounds, strokesFromSvg, strokesToSvg } from '../src/ink/svgInk';
import type { InkStroke } from '../src/ink/model';

const stroke = (id: string, x: number, y: number, extra: Partial<InkStroke> = {}): InkStroke => ({
  id,
  tool: 'pen',
  color: '#2340a8',
  size: 2.4,
  pts: [x, y, 0.4, x + 20, y + 5, 0.6, x + 40, y + 2, 0.8, x + 60, y + 10, 0.5],
  ...extra,
});
const viewBox = (svg: string) => /viewBox="([^"]+)"/.exec(svg)![1].split(' ').map(Number);

describe('dibujos en SVG', () => {
  it('guarda los trazos dentro del SVG y los vuelve a leer iguales', () => {
    const strokes = [stroke('a', 100, 200), stroke('b', 150, 260, { tool: 'highlighter', color: '#ffe14d', size: 16, sim: true })];
    const svg = strokesToSvg(strokes);
    expect(strokesFromSvg(svg)).toEqual(strokes);
    // Guardar otra vez lo leído da el mismo archivo: abrir un dibujo no lo cambia.
    expect(strokesToSvg(strokesFromSvg(svg)!)).toBe(svg);
    // Cualquier visor de imágenes lo muestra: fondo blanco y un contorno relleno por trazo.
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg.match(/<path /g)).toHaveLength(2);
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('mix-blend-mode:multiply');
  });

  it('se recorta a lo dibujado, con margen', () => {
    const strokes = [stroke('a', 300, 400)];
    const [x, y, w, h] = viewBox(strokesToSvg(strokes));
    const [x1, y1, x2, y2] = inkBounds(strokes)!;
    expect(x).toBeLessThan(x1);
    expect(y).toBeLessThan(y1);
    expect(x + w).toBeGreaterThan(x2);
    expect(y + h).toBeGreaterThan(y2);
    expect(w).toBeLessThan(120);
    expect(h).toBeLessThan(80);
  });

  it('un punto suelto y un dibujo vacío conservan un tamaño que se puede tocar', () => {
    const [, , w, h] = viewBox(strokesToSvg([stroke('p', 50, 50, { pts: [50, 50, 0.5] })]));
    expect(Math.min(w, h)).toBeGreaterThanOrEqual(48);
    const blank = strokesToSvg([]);
    expect(viewBox(blank)).toEqual([0, 0, 320, 160]);
    expect(strokesFromSvg(blank)).toEqual([]);
  });

  it('un SVG de otra app, dañado o de una versión más nueva no se edita', () => {
    expect(strokesFromSvg('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')).toBeNull();
    expect(strokesFromSvg('<svg><metadata id="tinta-ink">{"v":1,"strokes":</metadata></svg>')).toBeNull();
    expect(strokesFromSvg('<svg><metadata id="tinta-ink">{"v":2,"strokes":[]}</metadata></svg>')).toBeNull();
    expect(strokesFromSvg('')).toBeNull();
  });

  it('descarta trazos mal formados y no deja pasar código en los colores', () => {
    const bad = [
      null,
      { id: 'x', tool: 'pen', color: '#000000', size: 2, pts: [1, 2] },
      { id: 'y', tool: 'pen', color: '#000000', size: 2, pts: [1, 2, 'a'] },
      { id: 'z', tool: 'pincel', color: '"><script>alert(1)</script>', size: -4, pts: [10, 10, 0.5, 20, 20, 0.5, 30, 10, 0.5] },
    ];
    const data = JSON.stringify({ v: 1, strokes: bad }).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const out = strokesFromSvg(`<svg><metadata id="tinta-ink">${data}</metadata></svg>`)!;
    expect(out.map((s) => s.id)).toEqual(['z']);
    expect(out[0].tool).toBe('pen');
    expect(out[0].color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(out[0].size).toBeGreaterThan(0);
    expect(strokesToSvg(out)).not.toContain('<script');
  });
});
