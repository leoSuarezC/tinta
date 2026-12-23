import { compactStroke, HIGHLIGHT_COLORS, HIGHLIGHT_OPACITY, HIGHLIGHT_SIZES, PEN_COLORS, PEN_SIZES, strokeBounds, strokeId, strokeOutline, type InkStroke } from './model';

/**
 * Dibujo de una nota: un SVG con fondo blanco, recortado a lo dibujado. Se ve en cualquier visor
 * de Markdown o de imágenes. Los trazos originales (con presión) van en <metadata id="tinta-ink">,
 * para que la app los pueda seguir editando. Cambiar este formato obliga a subir la versión `v`.
 */
export const DRAWING_MIME = 'image/svg+xml';
const VERSION = 1;
const MARGIN = 12;
/** Un punto suelto también debe poderse tocar en la nota. */
const MIN_SIDE = 48;
/** Tamaño de un dibujo al que se le borró todo. */
const BLANK: [number, number] = [320, 160];

const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescapeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const n1 = (v: number) => String(Math.round(v * 10) / 10);

/** Extremos de lo dibujado: [izquierda, arriba, derecha, abajo]. Sin trazos, null. */
export function inkBounds(strokes: InkStroke[]): [number, number, number, number] | null {
  if (!strokes.length) return null;
  const out: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of strokes) {
    const [x1, y1, x2, y2] = strokeBounds(s);
    out[0] = Math.min(out[0], x1);
    out[1] = Math.min(out[1], y1);
    out[2] = Math.max(out[2], x2);
    out[3] = Math.max(out[3], y2);
  }
  return out;
}

function pathData(s: InkStroke): string {
  const o = strokeOutline(s);
  if (o.length < 3) return '';
  let d = `M${n1(o[0][0])} ${n1(o[0][1])}`;
  for (let i = 1; i < o.length; i++) {
    const [x0, y0] = o[i - 1];
    const [x1, y1] = o[i];
    d += `Q${n1(x0)} ${n1(y0)} ${n1((x0 + x1) / 2)} ${n1((y0 + y1) / 2)}`;
  }
  return d + 'Z';
}

export function strokesToSvg(strokes: InkStroke[]): string {
  const b = inkBounds(strokes);
  const x = b ? Math.max(0, Math.floor(b[0] - MARGIN)) : 0;
  const y = b ? Math.max(0, Math.floor(b[1] - MARGIN)) : 0;
  const w = b ? Math.max(MIN_SIDE, Math.ceil(b[2] + MARGIN - x)) : BLANK[0];
  const h = b ? Math.max(MIN_SIDE, Math.ceil(b[3] + MARGIN - y)) : BLANK[1];
  const data = escapeXml(JSON.stringify({ v: VERSION, strokes: strokes.map(compactStroke) }));
  const paths = strokes.map((s) => {
    const d = pathData(s);
    if (!d) return '';
    const hl = s.tool === 'highlighter' ? ` fill-opacity="${HIGHLIGHT_OPACITY}" style="mix-blend-mode:multiply"` : '';
    return `<path fill="${s.color}"${hl} d="${d}"/>\n`;
  });
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}">\n` +
    `<title>Dibujo</title>\n<metadata id="tinta-ink">${data}</metadata>\n` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff"/>\n${paths.join('')}</svg>\n`
  );
}

/** Trazos de un dibujo hecho con la app. null = es un SVG cualquiera (se muestra, pero no se edita). */
export function strokesFromSvg(svg: string): InkStroke[] | null {
  const m = /<metadata id="tinta-ink">([\s\S]*?)<\/metadata>/.exec(svg);
  if (!m) return null;
  try {
    const data = JSON.parse(unescapeXml(m[1])) as { v: number; strokes: unknown[] };
    // Una versión más nueva de la app pudo guardar algo que esta no entiende: mejor no tocarlo.
    if (data.v !== VERSION || !Array.isArray(data.strokes)) return null;
    return data.strokes.map(cleanStroke).filter((s) => s !== null);
  } catch {
    return null;
  }
}

/** El archivo pudo cambiarse por fuera: solo pasan trazos bien formados. */
function cleanStroke(raw: unknown): InkStroke | null {
  const s = raw as Partial<InkStroke> | null;
  if (!s || !Array.isArray(s.pts) || s.pts.length < 3 || s.pts.length % 3 !== 0 || !s.pts.every((v) => Number.isFinite(v))) return null;
  const highlighter = s.tool === 'highlighter';
  const out: InkStroke = {
    id: typeof s.id === 'string' && s.id ? s.id : strokeId(),
    tool: highlighter ? 'highlighter' : 'pen',
    color: typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : (highlighter ? HIGHLIGHT_COLORS : PEN_COLORS)[0].value,
    size: Number.isFinite(s.size) && s.size! > 0 ? s.size! : (highlighter ? HIGHLIGHT_SIZES : PEN_SIZES)[1],
    pts: s.pts,
  };
  if (s.sim) out.sim = true;
  return out;
}
