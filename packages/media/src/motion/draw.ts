import type { MotionSpec } from '@director/engine';
import { easeOutBack, type MotionFrame } from './timing';

type Ctx = OffscreenCanvasRenderingContext2D;

const font = (m: MotionSpec, weight: number, px: number) => `${weight} ${px}px "${m.font}", Inter, -apple-system, "Helvetica Neue", sans-serif`;

function wrap(ctx: Ctx, text: string, maxWidth: number, maxLines = 3): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) { out.push(line); line = word; } else line = test;
  }
  if (line) out.push(line);
  if (out.length > maxLines) { const kept = out.slice(0, maxLines); kept[maxLines - 1] = `${kept[maxLines - 1]}...`; return kept; }
  return out;
}

/** Something to draw, laid out around (0, 0) in output pixels; `h` is its height for stacking. */
interface Block { h: number; w: number; draw: (ctx: Ctx, y: number) => void }

/** The layout of a whole graphic: blocks stacked from the top, and the width they need. */
function layout(ctx: Ctx, m: MotionSpec, f: MotionFrame, W: number, H: number, u: number): { blocks: Block[]; gap: number } {
  const portrait = H >= W;
  const cw = (portrait ? 0.84 : 0.6) * W;
  const blocks: Block[] = [];
  const items = m.items ?? [];
  const heading = (size: number) => {
    if (!m.title?.trim() || m.type === 'title') return;
    ctx.font = font(m, 800, size);
    const lines = wrap(ctx, m.title, cw, 2);
    const lh = size * 1.12;
    blocks.push({ h: lh * lines.length, w: Math.max(...lines.map((l) => ctx.measureText(l).width)), draw: (c, y) => {
      c.globalAlpha *= f.heading;
      c.font = font(m, 800, size); c.fillStyle = m.color; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
      lines.forEach((l, i) => c.fillText(l, 0, y + lh * (i + 0.8) + (1 - f.heading) * 20 * u));
    } });
  };

  switch (m.type) {
    case 'stat': {
      const final = f.stat!;
      let size = 230 * u;
      const target = `${m.prefix ?? ''}${(m.value ?? 0).toLocaleString('en-US', { minimumFractionDigits: m.decimals ?? 0, maximumFractionDigits: m.decimals ?? 0 })}${m.suffix ?? ''}`;
      ctx.font = font(m, 900, size);
      const wide = ctx.measureText(target).width;
      if (wide > cw) size *= cw / wide;
      ctx.font = font(m, 900, size);
      const numW = ctx.measureText(target).width;
      blocks.push({ h: size * 0.95, w: numW, draw: (c, y) => {
        c.font = font(m, 900, size); c.fillStyle = m.accent; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
        c.fillText(final.shown, 0, y + size * 0.8);
        const uw = numW * final.underline;
        c.fillRect(-uw / 2, y + size * 0.9, uw, 12 * u);
      } });
      if (m.label?.trim()) {
        const ls = 58 * u;
        ctx.font = font(m, 650, ls);
        const lines = wrap(ctx, m.label, cw, 3);
        blocks.push({ h: ls * 1.2 * lines.length + 24 * u, w: Math.max(...lines.map((l) => ctx.measureText(l).width)), draw: (c, y) => {
          c.globalAlpha *= final.label;
          c.font = font(m, 650, ls); c.fillStyle = m.color; c.textAlign = 'center'; c.textBaseline = 'alphabetic';
          lines.forEach((l, i) => c.fillText(l, 0, y + 24 * u + ls * 1.2 * (i + 0.8) + (1 - final.label) * 16 * u));
        } });
      }
      break;
    }
    case 'title': {
      const size = 104 * u;
      ctx.font = font(m, 900, size);
      const words = (m.title ?? '').split(/\s+/).filter(Boolean);
      const space = ctx.measureText(' ').width;
      // Lines of words that fit, each word placed so it can pop in on its own.
      const rows: Array<Array<{ w: string; x: number; width: number; i: number }>> = [[]];
      let x = 0;
      words.forEach((w, i) => {
        const width = ctx.measureText(w).width;
        const row = rows[rows.length - 1]!;
        if (row.length && x + width > cw) { rows.push([]); x = 0; }
        rows[rows.length - 1]!.push({ w, x, width, i });
        x += width + space;
      });
      const lh = size * 1.1;
      const widths = rows.map((r) => (r.length ? r[r.length - 1]!.x + r[r.length - 1]!.width : 0));
      blocks.push({ h: lh * rows.length + 0.22 * size, w: Math.max(...widths), draw: (c, y) => {
        c.font = font(m, 900, size); c.textAlign = 'left'; c.textBaseline = 'alphabetic';
        rows.forEach((row, ri) => {
          const left = -widths[ri]! / 2;
          const base = y + lh * (ri + 0.82);
          if (ri === rows.length - 1 && f.highlight > 0) {
            c.save(); c.fillStyle = m.accent; c.globalAlpha *= 0.9;
            c.fillRect(left - 8 * u, base + 0.24 * size, (widths[ri]! + 16 * u) * f.highlight, 0.11 * size);
            c.restore();
          }
          for (const wd of row) {
            const p = f.items[wd.i] ?? 1;
            if (p <= 0) continue;
            const s = 0.6 + 0.4 * easeOutBack(p);
            c.save();
            c.globalAlpha *= Math.min(1, p * 2);
            c.translate(left + wd.x + wd.width / 2, base - size * 0.35);
            c.scale(s, s);
            c.fillStyle = m.color;
            c.fillText(wd.w, -wd.width / 2, size * 0.35);
            c.restore();
          }
        });
      } });
      break;
    }
    case 'list': {
      heading(66 * u);
      const size = 54 * u, dot = 18 * u, indent = 56 * u;
      items.forEach((it, i) => {
        ctx.font = font(m, 650, size);
        const lines = wrap(ctx, it.text, cw - indent, 2);
        const lh = size * 1.18;
        blocks.push({ h: lh * lines.length, w: cw, draw: (c, y) => {
          const p = f.items[i] ?? 1;
          if (p <= 0) return;
          c.save();
          c.globalAlpha *= p;
          c.translate(-cw / 2 - (1 - p) * 60 * u, 0);
          c.fillStyle = m.accent;
          c.beginPath(); c.arc(dot, y + lh * 0.5, dot * 0.7, 0, Math.PI * 2); c.fill();
          c.font = font(m, 650, size); c.fillStyle = m.color; c.textAlign = 'left'; c.textBaseline = 'alphabetic';
          lines.forEach((l, li) => c.fillText(l, indent, y + lh * (li + 0.78)));
          c.restore();
        } });
      });
      break;
    }
    case 'bars': {
      heading(62 * u);
      const ls = 44 * u, bh = 46 * u;
      items.forEach((it, i) => {
        blocks.push({ h: ls * 1.2 + bh + 8 * u, w: cw, draw: (c, y) => {
          const p = f.items[i] ?? 1;
          const bar = f.bars[i]!;
          c.save();
          c.globalAlpha *= p;
          c.font = font(m, 650, ls); c.fillStyle = m.color; c.textAlign = 'left'; c.textBaseline = 'alphabetic';
          c.fillText(it.text, -cw / 2, y + ls * 0.9);
          const top = y + ls * 1.2;
          c.fillStyle = 'rgba(255,255,255,0.13)';
          c.beginPath(); c.roundRect(-cw / 2, top, cw, bh, bh / 4); c.fill();
          const bw = cw * bar.fraction;
          if (bw > 0.5) { c.fillStyle = m.accent; c.beginPath(); c.roundRect(-cw / 2, top, bw, bh, Math.min(bh / 4, bw / 2)); c.fill(); }
          c.font = font(m, 800, ls * 0.95); c.fillStyle = m.color; c.textAlign = 'right';
          c.fillText(bar.shown, cw / 2, y + ls * 0.9);
          c.restore();
        } });
      });
      break;
    }
    case 'flow': {
      heading(62 * u);
      const n = items.length;
      const size = 46 * u;
      ctx.font = font(m, 750, size);
      if (portrait) {
        const bw = cw * 0.78, bhh = 118 * u, gap = 74 * u;
        const labels = items.map((it) => wrap(ctx, it.text, bw - 40 * u, 2));
        blocks.push({ h: n * bhh + (n - 1) * gap, w: bw, draw: (c, y) => {
          items.forEach((_, i) => {
            const top = y + i * (bhh + gap);
            box(c, m, f.items[i] ?? 1, 0, top + bhh / 2, bw, bhh, labels[i]!, size, u);
            if (i < n - 1) arrow(c, m, f.arrows[i] ?? 1, 0, top + bhh + 8 * u, 0, top + bhh + gap - 8 * u, u);
          });
        } });
      } else {
        const gap = 70 * u, bw = Math.min(320 * u, (W * 0.86 - gap * (n - 1)) / n), bhh = 150 * u;
        const labels = items.map((it) => wrap(ctx, it.text, bw - 30 * u, 2));
        const total = n * bw + (n - 1) * gap;
        blocks.push({ h: bhh, w: total, draw: (c, y) => {
          items.forEach((_, i) => {
            const left = -total / 2 + i * (bw + gap);
            box(c, m, f.items[i] ?? 1, left + bw / 2, y + bhh / 2, bw, bhh, labels[i]!, size, u);
            if (i < n - 1) arrow(c, m, f.arrows[i] ?? 1, left + bw + 8 * u, y + bhh / 2, left + bw + gap - 8 * u, y + bhh / 2, u);
          });
        } });
      }
      break;
    }
  }
  return { blocks, gap: (m.type === 'bars' ? 30 : m.type === 'list' ? 26 : 40) * u };
}

function box(c: Ctx, m: MotionSpec, p: number, cx: number, cy: number, w: number, h: number, lines: string[], size: number, u: number) {
  if (p <= 0) return;
  c.save();
  c.globalAlpha *= p;
  c.translate(cx, cy);
  const s = 0.8 + 0.2 * easeOutBack(p);
  c.scale(s, s);
  c.fillStyle = 'rgba(255,255,255,0.08)';
  c.strokeStyle = m.accent;
  c.lineWidth = 5 * u;
  c.beginPath(); c.roundRect(-w / 2, -h / 2, w, h, 22 * u); c.fill(); c.stroke();
  c.font = font(m, 750, size); c.fillStyle = m.color; c.textAlign = 'center'; c.textBaseline = 'middle';
  const lh = size * 1.12;
  lines.forEach((l, i) => c.fillText(l, 0, (i - (lines.length - 1) / 2) * lh));
  c.restore();
}

function arrow(c: Ctx, m: MotionSpec, p: number, x0: number, y0: number, x1: number, y1: number, u: number) {
  if (p <= 0) return;
  const x = x0 + (x1 - x0) * p, y = y0 + (y1 - y0) * p;
  c.save();
  c.strokeStyle = m.accent; c.fillStyle = m.accent; c.lineWidth = 7 * u; c.lineCap = 'round';
  c.beginPath(); c.moveTo(x0, y0); c.lineTo(x, y); c.stroke();
  if (p >= 0.6) {
    const a = Math.atan2(y1 - y0, x1 - x0), hs = 22 * u * Math.min(1, (p - 0.6) / 0.4);
    c.beginPath(); c.moveTo(x, y); c.lineTo(x - hs * Math.cos(a - 0.5), y - hs * Math.sin(a - 0.5)); c.lineTo(x - hs * Math.cos(a + 0.5), y - hs * Math.sin(a + 0.5)); c.closePath(); c.fill();
  }
  c.restore();
}

/**
 * Draw a motion graphic onto a full-frame canvas of W x H output pixels at its current frame. Sizes follow the
 * frame's short side (1080 px is 1.0) times the spec's scale; everything is centred, shrunk to fit if needed.
 */
export function drawMotion(ctx: Ctx, m: MotionSpec, f: MotionFrame, W: number, H: number): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (f.alpha <= 0.001) return;
  let u = (Math.min(W, H) / 1080) * m.scale;
  let { blocks, gap } = layout(ctx, m, f, W, H, u);
  // Nothing drawable (a spec that skipped validation, e.g. through raw ops): leave the frame empty.
  if (!blocks.length) return;
  let total = blocks.reduce((n, b) => n + b.h, 0) + gap * Math.max(0, blocks.length - 1);
  const room = H * (m.panel === 'card' ? 0.78 : 0.86);
  if (total > room) { u *= room / total; ({ blocks, gap } = layout(ctx, m, f, W, H, u)); total = blocks.reduce((n, b) => n + b.h, 0) + gap * Math.max(0, blocks.length - 1); }
  ctx.globalAlpha = f.alpha;
  if (m.panel === 'solid') { ctx.fillStyle = '#0e1014'; ctx.fillRect(0, 0, W, H); }
  ctx.translate(W / 2, H / 2);
  ctx.scale(f.scale, f.scale);
  if (m.panel === 'card') {
    const pad = 56 * u, w = Math.max(...blocks.map((b) => b.w));
    ctx.fillStyle = 'rgba(14,16,20,0.86)';
    ctx.beginPath(); ctx.roundRect(-w / 2 - pad, -total / 2 - pad, w + pad * 2, total + pad * 2, 36 * u); ctx.fill();
  } else if (m.panel === 'none') {
    ctx.shadowColor = 'rgba(0,0,0,0.75)'; ctx.shadowBlur = 18 * u; ctx.shadowOffsetY = 3 * u;
  }
  let y = -total / 2;
  for (const b of blocks) {
    ctx.save();
    b.draw(ctx, y);
    ctx.restore();
    y += b.h + gap;
  }
}
