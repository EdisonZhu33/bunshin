import { s } from '../core/dom.js';

/* ---------- Overview, relationship view: the curves (SPEC addendum; review r2 design[5], astra 1 and 4) ----------
   One curve per side card, from the card into the centre card (left) or out of it (right). Curves fan in and
   out with a small vertical step at the centre card so they never cross it. Each curve has a flat run beside
   its card that carries the label (THE capsule plus, under it, its one short note). Before drawing, each lane
   reserves room for its widest label: --lane-in / --lane-out on the grid are the lanes' minimum widths, so the
   side cards (not the labels) give way when the window is narrow. No label is ever dropped or shortened.
   The router calls drawEdges() after every render and redraw() on resize, font load and layout changes; a
   column's scroll calls drawEdges() too. */
const HIT = 14;
const GAP = 10; // between a card and its label, and between a label and the arrowhead
const BEND = 44; // the least room an S-bend needs
const ARROW = 8;
const TIP = 3;
const CLEAR = 6; // a label never comes closer than this to a card
const f = (v) => v.toFixed(1);

/** The width a label takes: its capsule, or its note when that is wider. */
function labelWidth(lab) {
  if (!lab) return 0;
  let w = 0;
  for (const k of lab.children) w = Math.max(w, k.offsetWidth);
  return w;
}

function drawEdges() {
  const stage = document.querySelector('.ov-stage');
  if (!stage) return;
  const svg = stage.querySelector('.ov-rsvg');
  const grid = stage.querySelector('.ov-rgrid');
  if (!svg || !grid) return;
  // 1. reserve each lane for its widest label (labels are absolutely placed, so their width is known up front)
  const widest = {};
  for (const dir of ['in', 'out']) {
    const labs = [...stage.querySelectorAll('.ov-rcol.is-' + dir + ' .ov-rlab')];
    widest[dir] = Math.ceil(Math.max(0, ...labs.map(labelWidth)));
    const lane = widest[dir] ? widest[dir] + 2 * GAP + ARROW + BEND : 72;
    if (grid.style.getPropertyValue('--lane-' + dir) !== lane + 'px') grid.style.setProperty('--lane-' + dir, lane + 'px');
  }
  // 2. the geometry, with the layout now final
  const hero = stage.querySelector('.ov-rhero');
  if (!hero) return;
  const S = svg.getBoundingClientRect();
  const H = hero.getBoundingClientRect();
  if (!S.width || !H.width) return;
  const out = [];
  for (const dir of ['in', 'out']) {
    const list = stage.querySelector('.ov-rcol.is-' + dir + ' .ov-rlist');
    if (!list) continue;
    const L = list.getBoundingClientRect();
    const shown = [];
    for (const it of list.querySelectorAll('.ov-ritem')) {
      const r = it.querySelector('.ov-rnode').getBoundingClientRect();
      const cy = r.top + r.height / 2;
      const inView = cy >= L.top - 1 && cy <= L.bottom + 1;
      it.classList.toggle('is-clipped', !inView);
      if (inView) shown.push({ it, r });
    }
    const n = shown.length;
    const step = n > 1 ? Math.min(14, Math.max(4, (H.height - 64) / (n - 1))) : 0;
    // one flat run for the whole side, so the labels line up in a calm column
    const flatWant = widest[dir] ? widest[dir] + 2 * GAP + (dir === 'out' ? ARROW : 0) : 0;
    shown.forEach(({ it, r }, k) => {
      const yNode = r.top + r.height / 2 - S.top;
      const yHero = H.top + H.height / 2 - S.top + (k - (n - 1) / 2) * step;
      const [x1, y1, x2, y2] = dir === 'in'
        ? [r.right - S.left, yNode, H.left - S.left - TIP, yHero]
        : [H.right - S.left, yHero, r.left - S.left - TIP, yNode];
      const lab = it.querySelector('.ov-rlab');
      const lw = labelWidth(lab);
      const flat = lab ? Math.max(0, Math.min(flatWant, x2 - x1 - 24)) : 0;
      let d;
      if (dir === 'in') {
        const xs = x1 + flat; const mx = (xs + x2) / 2;
        d = `M${f(x1)} ${f(y1)} H${f(xs)} C${f(mx)} ${f(y1)} ${f(mx)} ${f(y2)} ${f(x2)} ${f(y2)}`;
      } else {
        const xs = x2 - flat; const mx = (x1 + xs) / 2;
        d = `M${f(x1)} ${f(y1)} C${f(mx)} ${f(y1)} ${f(mx)} ${f(y2)} ${f(xs)} ${f(y2)} H${f(x2)}`;
      }
      const tone = it.dataset.tone || 'soft';
      const arrow = `M${f(x2 - ARROW)} ${f(y2 - 4.5)} L${f(x2)} ${f(y2)} L${f(x2 - ARROW)} ${f(y2 + 4.5)} Z`;
      const g = s('g', { class: 'ov-rline t-' + tone }, s('path', { class: 'ov-rline-p', d }), s('path', { class: 'ov-rline-a', d: arrow }));
      const btn = lab && lab.querySelector('button');
      if (btn) {
        const hit = s('path', { class: 'ov-rline-hit', d, 'stroke-width': String(HIT) });
        hit.addEventListener('click', (e) => { e.stopPropagation(); btn.click(); });
        g.appendChild(hit);
      }
      // hovering the card, its label or its curve lights all three
      const hot = (on) => { g.classList.toggle('is-hot', on); it.classList.toggle('is-hot', on); };
      it.onmouseenter = () => hot(true);
      it.onmouseleave = () => hot(false);
      g.onmouseenter = () => hot(true);
      g.onmouseleave = () => hot(false);
      out.push(g);
      if (lab) {
        // centred on the flat run; clamped so it stays clear of the card and of the arrowhead
        let cx = dir === 'in' ? x1 + flat / 2 : x2 - ARROW - (flat - ARROW) / 2;
        if (dir === 'in') cx = Math.max(cx, x1 + CLEAR + lw / 2);
        else cx = Math.min(cx, x2 - ARROW - 2 - lw / 2);
        const P = (lab.offsetParent || stage).getBoundingClientRect();
        lab.style.left = f(cx + S.left - P.left) + 'px';
        lab.style.top = f((dir === 'in' ? y1 : y2) + S.top - P.top) + 'px';
      }
    });
  }
  svg.replaceChildren(...out);
}
const redraw = drawEdges;

export { drawEdges, redraw };
