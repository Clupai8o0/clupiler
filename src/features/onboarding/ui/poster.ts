export const INK = "#171717";
const FONT = '900 200px "Avenir Next Condensed","Helvetica Neue Condensed","Arial Narrow",Impact,sans-serif';
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
export const wrap = (n: number, count: number) => ((n % count) + count) % count;
export type Box = { x: number; y: number; w: number; h: number };

export function diameter(width: number, height: number) {
  return Math.round(clamp(Math.min(width * .23, height * .27), 88, 190));
}

export function layout(width: number, height: number, paragraphBottom: number, lead: number, foot: number) {
  const x = width < 760 ? 14 : 20;
  const dot = diameter(width, height);
  const top = paragraphBottom + 10;
  const y = top + lead + 6;
  const h = height - y - Math.max(dot + 28, foot + 30);
  return { dot, top, reel: { x, y, w: width - x * 2, h } };
}

export function wallRows(width: number, height: number, headingBottom: number) {
  const top = headingBottom + 14;
  const h = (height - top - 14) / 6;
  const dot = diameter(width, height);
  const x = width < 760 ? 14 : 20;
  return Array.from({ length: 6 }, (_, index) => {
    const y = top + index * h;
    return { x, y, w: width - x * 2 - (y + h > height - dot - 22 ? dot + 10 : 0), h };
  });
}

export function spring(position: number, target: number, elapsed: number) {
  const dt = clamp(elapsed / 16.7, .2, 4);
  const next = position + (target - position) * (1 - Math.pow(.89, dt));
  return Math.abs(next - target) < .001 ? target : next;
}

export function reelRows(position: number, count: number, box: Box) {
  const center = Math.round(position);
  const range = count > 1 ? 2 : 0;
  const rows = [];
  let sum = 0;
  for (let i = center - range; i <= center + range; i++) {
    const distance = i - position;
    const weight = count > 1 ? Math.exp(-distance * distance * 2.3) : 1;
    if (weight > .02) {
      rows.push({ index: wrap(i, count), weight });
      sum += weight;
    }
  }
  let y = box.y;
  return rows.map(({ index, weight }) => {
    const h = box.h * weight / sum;
    const row = { ...box, index, y, h };
    y += h;
    return row;
  });
}

const seen = new Map<string, { l: number; a: number; w: number; h: number }>();

function glyph(ctx: CanvasRenderingContext2D, text: string) {
  const cached = seen.get(text);
  if (cached) return cached;
  ctx.font = FONT;
  const m = ctx.measureText(text);
  const l = m.actualBoundingBoxLeft;
  const a = m.actualBoundingBoxAscent;
  const bounds = { l, a, w: m.actualBoundingBoxRight + l, h: a + m.actualBoundingBoxDescent };
  seen.set(text, bounds);
  return bounds;
}

export function drawWord(ctx: CanvasRenderingContext2D, name: string, { x, y, w, h }: Box,
  ink: string, bg: string, fill: number, split: boolean, march = 0) {
  const text = name.toUpperCase();
  const lines = split ? text.trim().split(/\s+/) : [text];
  const lh = (h - Math.min(8, h * .12)) / lines.length;
  ctx.fillStyle = ink;
  lines.forEach((line, index) => {
    const m = glyph(ctx, line);
    if (!m.w || !m.h) return;
    const gap = index < lines.length - 1 ? Math.min(8, lh * .1) : 0;
    ctx.save();
    ctx.translate(x, y + index * lh);
    ctx.scale(w / m.w, (lh - gap) / m.h);
    ctx.font = FONT;
    ctx.fillText(line, m.l, m.a);
    ctx.restore();
  });
  if (fill >= .995) return;
  const period = h > 200 ? 15 : h > 70 ? 10 : 6;
  const gap = period * (1 - fill);
  ctx.fillStyle = bg;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x - 3, y - 1, w + 6, h);
  ctx.clip();
  for (let k = -period + (march / 40) % period; k < h + period; k += period) {
    ctx.fillRect(x - 3, y + k, w + 6, gap);
  }
  ctx.restore();
}
