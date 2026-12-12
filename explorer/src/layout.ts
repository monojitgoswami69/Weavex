/**
 * Deterministic hierarchical layout primitives (no DOM, no worker APIs).
 *
 * The engine is bottom-up: leaves sit on a phyllotaxis spiral in relationship order, and every
 * level above (file groups → modules → subsystems → applications) packs its children as disks,
 * the most connected children first and as close as possible to the neighbours they are linked
 * to. Nothing is random and there is no open-ended simulation, so the same graph always yields the
 * same picture. Incremental updates only *insert* new items; existing coordinates never move.
 */

/** Weighted adjacency: `links[i]` maps neighbour index → weight. */
export type Links = Array<Map<number, number>>;

export function emptyLinks(n: number): Links {
  return Array.from({ length: n }, () => new Map<number, number>());
}

export function addLink(links: Links, a: number, b: number, w: number): void {
  if (a === b || !(w > 0)) return;
  links[a].set(b, (links[a].get(b) ?? 0) + w);
  links[b].set(a, (links[a].get(b) ?? 0) + w);
}

/**
 * Order items so that linked items are consecutive: start from the most important item, then keep
 * taking the unplaced item with the strongest total link weight to what is already placed.
 * Ties fall back to `priority` (descending) then index, so the result is fully deterministic.
 */
export function relationshipOrder(n: number, links: Links | null, priority: ArrayLike<number>): Uint32Array {
  const order = new Uint32Array(n);
  if (n === 0) return order;
  if (!links || n > 2500) {
    const all = Array.from({ length: n }, (_, i) => i).sort((a, b) => (priority[b] - priority[a]) || (a - b));
    order.set(all);
    return order;
  }
  const placed = new Uint8Array(n);
  const score = new Float64Array(n);
  let cur = 0;
  for (let i = 1; i < n; i++) if (priority[i] > priority[cur]) cur = i;
  for (let k = 0; k < n; k++) {
    order[k] = cur;
    placed[cur] = 1;
    for (const [j, w] of links[cur]) if (!placed[j]) score[j] += w;
    let best = -1;
    let bestScore = 0;
    let bestPriority = -Infinity;
    for (let j = 0; j < n; j++) {
      if (placed[j]) continue;
      const s = score[j];
      if (best < 0 || s > bestScore + 1e-9) {
        best = j;
        bestScore = s;
        bestPriority = priority[j];
      } else if (s >= bestScore - 1e-9) {
        const p = priority[j];
        if (p > bestPriority || (p === bestPriority && j < best)) {
          best = j;
          bestPriority = p;
        }
      }
    }
    if (best < 0) break;
    cur = best;
  }
  return order;
}

/** Deterministic hash in [0, 1) (FNV-1a). Never derived from anything but the given key. */
export function hash01(key: string | number): number {
  let h = 2166136261;
  const s = String(key);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}

export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export interface Point { x: number; y: number }
export interface Disk extends Point { r: number }

/**
 * Positions for leaves on a Fermi spiral: the k-th entry sits at radius `spacing·√(i + 0.5)` with
 * `i = startAt + k`. Index 0 is the centre. A tiny deterministic jitter keeps the result from
 * looking mechanical without ever differing between runs.
 */
export function spiralPositions(items: ArrayLike<number>, spacing: number, jitterKey: (item: number) => number, startAt = 0): Map<number, Point> {
  const out = new Map<number, Point>();
  for (let k = 0; k < items.length; k++) {
    const i = startAt + k;
    const r = i === 0 ? 0 : spacing * Math.sqrt(i + 0.5);
    const theta = i * GOLDEN_ANGLE + (jitterKey(items[k]) - 0.5) * 0.5;
    out.set(items[k], { x: Math.cos(theta) * r, y: Math.sin(theta) * r });
  }
  return out;
}

/** Uniform grid over placed disks; radii vary, so each disk is registered in every cell it touches. */
class DiskGrid {
  private cells = new Map<number, number[]>();
  private stamp = new Int32Array(64);
  private generation = 0;
  private cell: number;

  constructor(cell: number) {
    this.cell = cell;
  }

  private static key(cx: number, cy: number): number {
    return (cx + 32768) * 65536 + (cy + 32768);
  }

  insert(index: number, d: Disk): void {
    const x0 = Math.floor((d.x - d.r) / this.cell);
    const x1 = Math.floor((d.x + d.r) / this.cell);
    const y0 = Math.floor((d.y - d.r) / this.cell);
    const y1 = Math.floor((d.y + d.r) / this.cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = DiskGrid.key(cx, cy);
        const list = this.cells.get(k);
        if (list) list.push(index);
        else this.cells.set(k, [index]);
      }
    }
  }

  /** Distinct indices of disks whose cells overlap the disk `d` grown by `pad`. */
  query(d: Disk, pad: number, out: number[]): number[] {
    out.length = 0;
    this.generation++;
    const gen = this.generation;
    const x0 = Math.floor((d.x - d.r - pad) / this.cell);
    const x1 = Math.floor((d.x + d.r + pad) / this.cell);
    const y0 = Math.floor((d.y - d.r - pad) / this.cell);
    const y1 = Math.floor((d.y + d.r + pad) / this.cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const list = this.cells.get(DiskGrid.key(cx, cy));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const i = list[k];
          if (i >= this.stamp.length) {
            const grown = new Int32Array(Math.max(i + 1, this.stamp.length * 2));
            grown.set(this.stamp);
            this.stamp = grown;
          }
          if (this.stamp[i] === gen) continue;
          this.stamp[i] = gen;
          out.push(i);
        }
      }
    }
    return out;
  }
}

/**
 * Greedy, connected disk packing. Each disk takes the free position closest to where it would
 * like to be, found by walking an Archimedean spiral. Disks already placed never move.
 */
export class DiskPacker {
  private grid: DiskGrid;
  private scratch: number[] = [];
  private gap: number;
  readonly placed: Disk[] = [];

  constructor(gap: number, largestRadius: number) {
    this.gap = gap;
    this.grid = new DiskGrid(Math.max(8, largestRadius * 1.5));
  }

  fits(x: number, y: number, r: number): boolean {
    const near = this.grid.query({ x, y, r }, this.gap + 1, this.scratch);
    for (const i of near) {
      const p = this.placed[i];
      const min = r + p.r + this.gap;
      const dx = p.x - x;
      const dy = p.y - y;
      if (dx * dx + dy * dy < min * min - 1e-6) return false;
    }
    return true;
  }

  /** Place a disk as close as possible to `ideal`; returns the disk (also appended to `placed`). */
  place(r: number, ideal: Point): Disk {
    let x = ideal.x;
    let y = ideal.y;
    if (!this.fits(x, y, r)) {
      // Coarse-to-fine: an Archimedean spiral sampled at a step proportional to the disk finds a
      // free neighbourhood quickly; a walk back towards `ideal` then closes the leftover gap.
      const step = Math.max(2, Math.min((r + this.gap) * 0.5, 24));
      let found = false;
      for (let ring = 1; ring <= 800 && !found; ring++) {
        const rho = ring * step;
        const samples = Math.max(6, Math.ceil((2 * Math.PI * rho) / step));
        const phase = ring * 0.7; // deterministic offset: avoids re-testing the same directions
        for (let s = 0; s < samples; s++) {
          const a = phase + (s / samples) * Math.PI * 2;
          const cx = ideal.x + Math.cos(a) * rho;
          const cy = ideal.y + Math.sin(a) * rho;
          if (this.fits(cx, cy, r)) {
            x = cx;
            y = cy;
            found = true;
            break;
          }
        }
      }
      if (found) {
        const dx = ideal.x - x;
        const dy = ideal.y - y;
        const dist = Math.hypot(dx, dy);
        const steps = Math.ceil(dist / (step / 4));
        // Walking towards the ideal only gets closer to it, so the last free point is the best one.
        for (let k = 1; k <= steps; k++) {
          const nx = x + (dx * k) / steps;
          const ny = y + (dy * k) / steps;
          if (this.fits(nx, ny, r)) {
            x = nx;
            y = ny;
          }
        }
      }
    }
    const disk = { x, y, r };
    this.grid.insert(this.placed.length, disk);
    this.placed.push(disk);
    return disk;
  }

  /** Register an already positioned disk (restoring a previous layout). */
  adopt(x: number, y: number, r: number): Disk {
    const disk = { x, y, r };
    this.grid.insert(this.placed.length, disk);
    this.placed.push(disk);
    return disk;
  }
}

export function boundingRadius(disks: Iterable<Disk>): number {
  let r = 0;
  for (const d of disks) r = Math.max(r, Math.hypot(d.x, d.y) + d.r);
  return r;
}

/**
 * Push overlapping disks apart until no pair is closer than its radii plus `gap`.
 * Returns true when a clean pass was reached. Pinned disks never move (if both disks of an
 * overlapping pair are pinned the overlap is left alone).
 */
function separate(disks: Disk[], pinned: Uint8Array | null, gap: number, maxPasses: number): boolean {
  const n = disks.length;
  for (let pass = 0; pass < maxPasses; pass++) {
    let clean = true;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = disks[i];
        const b = disks[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1e-3;
        const min = a.r + b.r + gap;
        if (d >= min) continue;
        clean = false;
        const ux = dx / d;
        const uy = dy / d;
        const sa = pinned?.[i] ? 0 : 1;
        const sb = pinned?.[j] ? 0 : 1;
        const total = sa + sb;
        if (!total) continue;
        const push = min - d;
        a.x -= ux * push * (sa / total);
        a.y -= uy * push * (sa / total);
        b.x += ux * push * (sb / total);
        b.y += uy * push * (sb / total);
      }
    }
    if (clean) return true;
  }
  return false;
}

/**
 * Short, bounded force relaxation for coarse levels (a few dozen disks): linked disks are pulled
 * together, overlapping disks are pushed apart, everything drifts gently to the centre. Fixed
 * iteration count and fixed order → deterministic. Pinned disks never move. The result is
 * overlap-free and recentred on the origin.
 */
export function relaxDisks(disks: Disk[], links: Links | null, pinned: Uint8Array | null, iterations: number, gap: number, attraction: number): void {
  const n = disks.length;
  if (n < 2) return;
  let cx = 0;
  let cy = 0;
  for (let it = 0; it < iterations; it++) {
    const temp = 1 - it / iterations;
    cx = 0;
    cy = 0;
    for (const d of disks) { cx += d.x; cy += d.y; }
    cx /= n;
    cy /= n;
    if (links) {
      for (let i = 0; i < n; i++) {
        for (const [j, w] of links[i]) {
          if (j <= i) continue;
          const a = disks[i];
          const b = disks[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy) || 1e-3;
          const rest = a.r + b.r + gap;
          if (d <= rest) continue;
          const move = (d - rest) * attraction * Math.min(1, Math.log2(1 + w) / 6) * temp;
          const ux = dx / d;
          const uy = dy / d;
          const sa = pinned?.[i] ? 0 : 1;
          const sb = pinned?.[j] ? 0 : 1;
          const total = sa + sb;
          if (!total) continue;
          a.x += ux * move * (sa / total);
          a.y += uy * move * (sa / total);
          b.x -= ux * move * (sb / total);
          b.y -= uy * move * (sb / total);
        }
      }
    }
    for (let i = 0; i < n; i++) {
      if (pinned?.[i]) continue;
      disks[i].x -= disks[i].x * 0.004 * temp;
      disks[i].y -= disks[i].y * 0.004 * temp;
    }
    separate(disks, pinned, gap, 12);
  }
  // Springs may ask for the impossible; the last word always goes to separation.
  separate(disks, pinned, gap, 600);
  cx = 0;
  cy = 0;
  for (const d of disks) { cx += d.x; cy += d.y; }
  cx /= n;
  cy /= n;
  for (const d of disks) { d.x -= cx; d.y -= cy; }
}

export interface PackOptions {
  gap: number;
  relaxIterations: number;
  attraction: number;
  /** Where item i would like to go, given a lookup of items already positioned. */
  idealFor?: (i: number, positionOf: (j: number) => Disk | undefined) => Point;
}

/**
 * Pack `count` pre-sized items into a cluster.
 *  - fresh (`existing` is null): relationship order, greedy packing, then a short relaxation;
 *  - incremental: every item that already has a position keeps it and new items are inserted.
 * The returned disks are in item order.
 */
export function packDisks(
  count: number,
  radius: ArrayLike<number>,
  links: Links | null,
  priority: ArrayLike<number>,
  existing: ReadonlyArray<Disk | undefined> | null,
  opts: PackOptions,
): Disk[] {
  let largest = 4;
  for (let i = 0; i < count; i++) largest = Math.max(largest, radius[i]);
  const packer = new DiskPacker(opts.gap, largest);
  const out: Disk[] = new Array(count);
  const todo: number[] = [];
  for (let i = 0; i < count; i++) {
    const e = existing?.[i];
    if (e) {
      out[i] = packer.adopt(e.x, e.y, radius[i]);
    } else {
      todo.push(i);
    }
  }
  if (todo.length === 0) return out;
  const positionOf = (j: number): Disk | undefined => out[j];

  if (!existing) {
    const order = relationshipOrder(count, links, priority);
    // The first (most important) item anchors the cluster at the origin.
    out[order[0]] = packer.adopt(0, 0, radius[order[0]]);
    for (let k = 1; k < order.length; k++) {
      const i = order[k];
      const ideal = opts.idealFor ? opts.idealFor(i, positionOf) : { x: 0, y: 0 };
      out[i] = packer.place(radius[i], ideal);
    }
    if (count > 2 && count <= 160 && opts.relaxIterations > 0) {
      relaxDisks(out, links, null, opts.relaxIterations, opts.gap, opts.attraction);
    }
  } else {
    // Insertions: most important first, each next to the neighbours it already has.
    todo.sort((a, b) => (priority[b] - priority[a]) || (a - b));
    for (const i of todo) {
      const ideal = opts.idealFor ? opts.idealFor(i, positionOf) : { x: 0, y: 0 };
      out[i] = packer.place(radius[i], ideal);
    }
  }
  return out;
}

/**
 * Ideal position for an item: the weighted centroid of its already placed neighbours, so linked
 * items end up adjacent. With no placed neighbour, aim at the cluster's centre of mass.
 */
export function neighbourIdeal(links: Links | null, i: number, positionOf: (j: number) => Disk | undefined, count: number): Point {
  let sx = 0;
  let sy = 0;
  let sw = 0;
  if (links) {
    for (const [j, w] of links[i]) {
      const d = positionOf(j);
      if (!d) continue;
      sx += d.x * w;
      sy += d.y * w;
      sw += w;
    }
  }
  if (sw > 0) return { x: sx / sw, y: sy / sw };
  let cx = 0;
  let cy = 0;
  let n = 0;
  for (let j = 0; j < count; j++) {
    const d = positionOf(j);
    if (!d) continue;
    cx += d.x;
    cy += d.y;
    n++;
  }
  return n ? { x: cx / n, y: cy / n } : { x: 0, y: 0 };
}

// ---------------------------------------------------------------------------
// Territories: smooth union of disks → iso-contours
// ---------------------------------------------------------------------------

export interface ScalarField {
  nx: number;
  ny: number;
  cell: number;
  x0: number;
  y0: number;
  values: Float32Array;
}

/** Polynomial smooth minimum: disks close to each other blend into one organic shape. */
function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

const cellKey = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);

/**
 * Distance to the union of `disks` (negative inside), sampled on a grid that covers every disk
 * plus `margin`. Nearby disks are blended with a smooth minimum of width `blend`, so a group of
 * touching modules reads as one irregular region rather than as separate circles.
 */
export function unionField(disks: ReadonlyArray<Disk>, cell: number, margin: number, blend: number): ScalarField {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const d of disks) {
    x0 = Math.min(x0, d.x - d.r);
    y0 = Math.min(y0, d.y - d.r);
    x1 = Math.max(x1, d.x + d.r);
    y1 = Math.max(y1, d.y + d.r);
  }
  if (!Number.isFinite(x0)) return { nx: 0, ny: 0, cell, x0: 0, y0: 0, values: new Float32Array(0) };
  x0 -= margin;
  y0 -= margin;
  x1 += margin;
  y1 += margin;
  // Cap the sampling density: territories never need more than ~200 cells across.
  const step = Math.max(cell, (x1 - x0) / 200, (y1 - y0) / 200);
  const nx = Math.max(2, Math.ceil((x1 - x0) / step) + 1);
  const ny = Math.max(2, Math.ceil((y1 - y0) / step) + 1);
  const values = new Float32Array(nx * ny);
  const gc = Math.max(step, blend);
  const grid = new Map<number, Disk[]>();
  for (const d of disks) {
    const reach = d.r + blend * 2;
    const bx0 = Math.floor((d.x - reach) / gc);
    const bx1 = Math.floor((d.x + reach) / gc);
    const by0 = Math.floor((d.y - reach) / gc);
    const by1 = Math.floor((d.y + reach) / gc);
    for (let cx = bx0; cx <= bx1; cx++) {
      for (let cy = by0; cy <= by1; cy++) {
        const k = cellKey(cx, cy);
        const list = grid.get(k);
        if (list) list.push(d);
        else grid.set(k, [d]);
      }
    }
  }
  for (let j = 0; j < ny; j++) {
    const y = y0 + j * step;
    const cy = Math.floor(y / gc);
    for (let i = 0; i < nx; i++) {
      const x = x0 + i * step;
      const list = grid.get(cellKey(Math.floor(x / gc), cy));
      let v = 1e9;
      if (list) {
        for (let k = 0; k < list.length; k++) {
          const d = list[k];
          const dist = Math.hypot(x - d.x, y - d.y) - d.r;
          v = v > 1e8 ? dist : smin(v, dist, blend);
        }
      }
      values[j * nx + i] = v;
    }
  }
  return { nx, ny, cell: step, x0, y0, values };
}

/** Cut every corner once (Chaikin) on a closed loop given as a flat coordinate list. */
function chaikinClosed(pts: ArrayLike<number>, iterations: number): number[] {
  let cur = Array.from(pts);
  for (let it = 0; it < iterations; it++) {
    const n = cur.length / 2;
    if (n < 3) break;
    const next = new Array<number>(n * 4);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = cur[i * 2];
      const ay = cur[i * 2 + 1];
      const bx = cur[j * 2];
      const by = cur[j * 2 + 1];
      next[i * 4] = ax * 0.75 + bx * 0.25;
      next[i * 4 + 1] = ay * 0.75 + by * 0.25;
      next[i * 4 + 2] = ax * 0.25 + bx * 0.75;
      next[i * 4 + 3] = ay * 0.25 + by * 0.75;
    }
    cur = next;
  }
  return cur;
}

function loopArea(loop: Float32Array): number {
  let a = 0;
  const n = loop.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a += loop[i * 2] * loop[j * 2 + 1] - loop[j * 2] * loop[i * 2 + 1];
  }
  return a / 2;
}

function pointInLoop(loop: Float32Array, x: number, y: number): boolean {
  let inside = false;
  const n = loop.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = loop[i * 2];
    const yi = loop[i * 2 + 1];
    const xj = loop[j * 2];
    const yj = loop[j * 2 + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Keep only the outer boundaries of a set of loops. Inner iso-levels of a blended union contain
 * small pockets between modules; filling those holes keeps each territory one calm, solid wash of
 * colour instead of a perforated shape.
 */
export function outerLoops(loops: Float32Array[]): Float32Array[] {
  if (loops.length <= 1) return loops;
  const order = loops.map((_, i) => i).sort((a, b) => Math.abs(loopArea(loops[b])) - Math.abs(loopArea(loops[a])));
  const kept: Float32Array[] = [];
  for (const i of order) {
    const loop = loops[i];
    const n = loop.length / 2;
    let cx = 0;
    let cy = 0;
    for (let k = 0; k < n; k++) { cx += loop[k * 2]; cy += loop[k * 2 + 1]; }
    cx /= n;
    cy /= n;
    let hole = false;
    for (const outer of kept) if (pointInLoop(outer, cx, cy)) { hole = true; break; }
    if (!hole) kept.push(loop);
  }
  return kept;
}

/**
 * Closed iso-contours of `{field <= level}` as flat [x0,y0,x1,y1,…] loops in field coordinates.
 * Marching squares with linear interpolation; each loop is then smoothed once. With `solid`,
 * pockets enclosed by a larger loop are dropped so the level reads as one filled shape.
 */
export function contourLoops(field: ScalarField, level: number, maxLoops = 400, solid = false): Float32Array[] {
  const { nx, ny, values } = field;
  if (nx < 2 || ny < 2) return [];
  const px: number[] = [];
  const py: number[] = [];
  const keyIndex = new Map<number, number>();
  const pointOf = (x: number, y: number): number => {
    const key = Math.round(x * 4096) * 4194304 + Math.round(y * 4096);
    let idx = keyIndex.get(key);
    if (idx === undefined) {
      idx = px.length;
      px.push(x);
      py.push(y);
      keyIndex.set(key, idx);
    }
    return idx;
  };
  const segs: number[] = [];
  const addSeg = (ax: number, ay: number, bx: number, by: number) => segs.push(pointOf(ax, ay), pointOf(bx, by));
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const tl = values[j * nx + i];
      const tr = values[j * nx + i + 1];
      const br = values[(j + 1) * nx + i + 1];
      const bl = values[(j + 1) * nx + i];
      let code = 0;
      if (tl <= level) code |= 8;
      if (tr <= level) code |= 4;
      if (br <= level) code |= 2;
      if (bl <= level) code |= 1;
      if (code === 0 || code === 15) continue;
      const topX = i + (level - tl) / (tr - tl);
      const rightY = j + (level - tr) / (br - tr);
      const bottomX = i + (level - bl) / (br - bl);
      const leftY = j + (level - tl) / (bl - tl);
      switch (code) {
        case 1: addSeg(i, leftY, bottomX, j + 1); break;
        case 2: addSeg(bottomX, j + 1, i + 1, rightY); break;
        case 3: addSeg(i, leftY, i + 1, rightY); break;
        case 4: addSeg(topX, j, i + 1, rightY); break;
        case 6: addSeg(topX, j, bottomX, j + 1); break;
        case 7: addSeg(topX, j, i, leftY); break;
        case 8: addSeg(topX, j, i, leftY); break;
        case 9: addSeg(topX, j, bottomX, j + 1); break;
        case 11: addSeg(topX, j, i + 1, rightY); break;
        case 12: addSeg(i, leftY, i + 1, rightY); break;
        case 13: addSeg(bottomX, j + 1, i + 1, rightY); break;
        case 14: addSeg(i, leftY, bottomX, j + 1); break;
        default: {
          // Saddle (5 and 10): connect through the centre when the centre is inside.
          const centerInside = (tl + tr + br + bl) / 4 <= level;
          if ((code === 5) === centerInside) { addSeg(topX, j, i + 1, rightY); addSeg(i, leftY, bottomX, j + 1); }
          else { addSeg(topX, j, i, leftY); addSeg(bottomX, j + 1, i + 1, rightY); }
        }
      }
    }
  }
  if (segs.length === 0) return [];

  const incident = new Map<number, number[]>();
  for (let s = 0; s < segs.length; s += 2) {
    for (const p of [segs[s], segs[s + 1]]) {
      const list = incident.get(p);
      if (list) list.push(s);
      else incident.set(p, [s]);
    }
  }
  const used = new Uint8Array(segs.length / 2);
  const loops: Float32Array[] = [];
  const segCount = segs.length / 2;
  for (let start = 0; start < segCount && loops.length < maxLoops; start++) {
    if (used[start]) continue;
    const startPt = segs[start * 2 + 1];
    const pts: number[] = [segs[start * 2 + 1], segs[start * 2]];
    used[start] = 1;
    let head = segs[start * 2];
    let guard = segCount + 2;
    while (head !== startPt && guard-- > 0) {
      let next = -1;
      for (const cand of incident.get(head) ?? []) {
        if (!used[cand / 2]) { next = cand; break; }
      }
      if (next < 0) break;
      used[next / 2] = 1;
      head = segs[next] === head ? segs[next + 1] : segs[next];
      pts.push(head);
    }
    if (head !== startPt || pts.length < 4) continue;
    const coords = new Array<number>(pts.length * 2);
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      coords[k * 2] = field.x0 + px[p] * field.cell;
      coords[k * 2 + 1] = field.y0 + py[p] * field.cell;
    }
    loops.push(Float32Array.from(chaikinClosed(coords, 1)));
  }
  return solid ? outerLoops(loops) : loops;
}
