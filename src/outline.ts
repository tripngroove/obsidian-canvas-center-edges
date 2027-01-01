import { BBox, Canvas, CanvasNode, Point } from "./types";

/**
 * Works out a node's visible outline from what the browser actually draws, not from
 * a list of known shapes. That covers Advanced Canvas's shapes as well as any shape
 * made by a theme or CSS snippet.
 *
 * An outline is a union of layers: the node's box and any ::before / ::after that
 * paints something, plus any <svg> drawn directly on the node (Canvas Style Studio does
 * this). Each layer is a rounded box, a set of SVG paths or, when it uses clip-path, mask
 * or corner-shape, a small bitmap of itself. All coordinates are relative to the node's
 * top left corner.
 */

interface Layer {
  x: number; y: number; w: number; h: number;
  /** Node coordinates to layer coordinates, if the layer is transformed. */
  inverse: DOMMatrix | null;
  /** [horizontal, vertical] radius for top-left, top-right, bottom-right, bottom-left. */
  radii: [number, number][];
  bitmapKey: string | null;
  /** For an SVG, its shapes in layer coordinates. They may spill out of the box. */
  paths?: SvgPath[];
}

interface SvgPath {
  path: Path2D;
  filled: boolean;
  strokeWidth: number;
  bounds: DOMRect;
}

interface Outline { layers: Layer[]; clip: Layer | null; reach: number }
interface Bitmap { w: number; h: number; alpha: Uint8ClampedArray }

const MAX_BITMAP_SIDE = 512;
const MAX_BITMAPS = 150;
const OUTLINE_TTL_MS = 1500;
const MASK_PROPS = [
  "mask-image", "mask-size", "mask-repeat", "mask-position",
  "mask-origin", "mask-clip", "mask-mode", "mask-composite",
];
const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"];

export class OutlineReader {
  private outlines = new WeakMap<CanvasNode, { key: string; at: number; outline: Outline }>();
  /** null while a bitmap is being drawn, or if it could not be. */
  private bitmaps = new Map<string, Bitmap | null>();
  /** Latest finished bitmap by style alone, stretched to fit while a node is resized. */
  private previews = new Map<string, Bitmap>();

  constructor(private onBitmapReady: () => void) {}

  clear() {
    this.outlines = new WeakMap();
    this.bitmaps.clear();
    this.previews.clear();
  }

  /** Distance from the node's center to where a ray in direction `dir` last leaves it. */
  exitDistance(canvas: Canvas, node: CanvasNode, box: BBox, dir: Point): number {
    const w = box.maxX - box.minX, h = box.maxY - box.minY;
    if (w < 1 || h < 1) return 0;

    const outline = this.getOutline(canvas, node, w, h);
    const inside = (d: number) => this.contains(outline, w / 2 + dir.x * d, h / 2 + dir.y * d);

    // Walk inwards from beyond the outline, so notches in concave shapes don't matter.
    const step = Math.max(0.75, outline.reach / 800);
    let hit = outline.reach;
    while (hit > 0 && !inside(hit)) hit -= step;
    if (hit <= 0) return 0;

    let lo = hit, hi = hit + step;
    for (let i = 0; i < 8; i++) {
      const mid = (lo + hi) / 2;
      if (inside(mid)) lo = mid; else hi = mid;
    }
    return lo;
  }

  // --- Hit testing ---------------------------------------------------------

  private contains(o: Outline, x: number, y: number): boolean {
    if (o.clip && !this.layerContains(o.clip, x, y)) return false;
    return o.layers.some(layer => this.layerContains(layer, x, y));
  }

  private layerContains(l: Layer, x: number, y: number): boolean {
    if (l.inverse) {
      const m = l.inverse;
      [x, y] = [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
    }
    x -= l.x;
    y -= l.y;
    if (l.paths) return l.paths.some(p => pathContains(p, x, y));
    if (x < 0 || y < 0 || x > l.w || y > l.h) return false;

    if (l.bitmapKey) {
      const bitmap = this.bitmaps.get(l.bitmapKey) ?? this.previews.get(styleOf(l.bitmapKey));
      if (bitmap) return sample(bitmap, x / l.w, y / l.h) >= 128;
    }

    for (let i = 0; i < 4; i++) {
      const [rx, ry] = l.radii[i];
      if (rx <= 0 || ry <= 0) continue;
      const dx = (i === 0 || i === 3 ? rx - x : x - (l.w - rx)) / rx;
      const dy = (i < 2 ? ry - y : y - (l.h - ry)) / ry;
      if (dx > 0 && dy > 0 && dx * dx + dy * dy > 1) return false;
    }
    return true;
  }

  // --- Measuring -----------------------------------------------------------

  private getOutline(canvas: Canvas, node: CanvasNode, w: number, h: number): Outline {
    const el = node.nodeEl;
    const key = `${w}x${h}|${el?.className}|${JSON.stringify(el?.dataset ?? {})}|${el ? svgKey(el) : ""}`;
    const cached = this.outlines.get(node);
    const now = performance.now();
    if (cached?.key === key && (canvas.isDragging || now - cached.at < OUTLINE_TTL_MS))
      return cached.outline;

    const outline = el && this.measure(canvas, el, w, h);
    if (!outline) return finish([plainBox(w, h)], null, w, h);
    this.outlines.set(node, { key, at: now, outline });
    return outline;
  }

  private measure(canvas: Canvas, el: HTMLElement, w: number, h: number): Outline | null {
    if (el.isConnected) return this.read(el, w, h);
    if (!canvas.canvasEl.isConnected) return null;

    // Obsidian takes off-screen nodes out of the page, which leaves them unstyled.
    // Measure an invisible, empty copy instead.
    const copy = el.cloneNode(false) as HTMLElement;
    let parent = copy;
    for (const selector of [".canvas-node-container", ".canvas-node-content"]) {
      const part = el.querySelector(selector)?.cloneNode(false) as HTMLElement | undefined;
      if (!part) break;
      parent.appendChild(part);
      parent = part;
    }
    for (const svg of svgsOf(el)) copy.appendChild(svg.cloneNode(true));
    copy.style.visibility = "hidden";
    copy.style.width = `${w}px`;
    copy.style.height = `${h}px`;
    canvas.canvasEl.appendChild(copy);
    try {
      return this.read(copy, w, h);
    } finally {
      copy.remove();
    }
  }

  private read(el: HTMLElement, w: number, h: number): Outline {
    const style = (e: Element, pseudo?: string) =>
      (e.ownerDocument.defaultView ?? window).getComputedStyle(e, pseudo);
    const nodeStyle = style(el);
    const layers: Layer[] = [];

    for (const pseudo of ["::before", "::after"]) {
      const s = style(el, pseudo);
      if (s.content === "none" || s.content === "normal" || s.display === "none") continue;
      if (s.position !== "absolute" || !paints(s)) continue;
      const [pw, ph] = borderBoxSize(s);
      if (pw > 0 && ph > 0)
        layers.push(this.layer(s, px(s.left) + px(s.marginLeft), px(s.top) + px(s.marginTop), pw, ph, null));
    }

    for (const svg of svgsOf(el)) {
      const layer = this.svgLayer(svg, style(svg), w, h);
      if (layer) layers.push(layer);
    }

    const container = el.querySelector<HTMLElement>(".canvas-node-container");
    if (paints(nodeStyle)) layers.push(this.layer(nodeStyle, 0, 0, w, h, null, false));
    if (container) {
      const s = style(container);
      const box = this.layer(
        s, container.offsetLeft, container.offsetTop,
        container.offsetWidth || w, container.offsetHeight || h, null,
      );
      const content = container.querySelector<HTMLElement>(".canvas-node-content");
      const contentStyle = content && style(content);

      if (paints(s)) {
        layers.push(box);
      } else if (content && contentStyle && paints(contentStyle)) {
        layers.push(this.layer(
          contentStyle,
          box.x + container.clientLeft + content.offsetLeft,
          box.y + container.clientTop + content.offsetTop,
          content.offsetWidth, content.offsetHeight, box.inverse,
        ));
      } else if (layers.length === 0) {
        // Nothing is drawn (for example an invisible border), so use the node's own shape.
        layers.push(box);
      }
    }
    if (layers.length === 0) layers.push(plainBox(w, h));

    // Solid drop shadows are used to draw borders, for example on the document shape.
    for (const [dx, dy] of solidShadows(nodeStyle)) {
      layers.push(...layers.map(l => ({
        ...l, inverse: (l.inverse ?? new DOMMatrix()).translate(-dx, -dy),
      })));
    }

    const clip = isCut(nodeStyle) ? this.layer(nodeStyle, 0, 0, w, h, null, false) : null;
    return finish(layers, clip, w, h);
  }

  private layer(
    s: CSSStyleDeclaration, x: number, y: number, w: number, h: number,
    parentInverse: DOMMatrix | null, useTransform = true,
  ): Layer {
    let inverse = parentInverse;
    const matrix = useTransform ? transformOf(s, x, y) : null;
    if (matrix) {
      const own = matrix.inverse();
      if (!Number.isNaN(own.a)) inverse = parentInverse ? own.multiply(parentInverse) : own;
    }

    return {
      x, y, w, h, inverse,
      radii: radiiOf(s, w, h),
      bitmapKey: isCut(s) || hasCornerShape(s) ? this.requestBitmap(s, w, h) : null,
    };
  }

  private svgLayer(svg: SVGSVGElement, s: CSSStyleDeclaration, w: number, h: number): Layer | null {
    const paths: SvgPath[] = [];
    svg.querySelectorAll<SVGGeometryElement>("path, rect, circle, ellipse, polygon, polyline, line")
      .forEach(shape => {
        if (shape.closest("defs, clipPath, mask, marker, symbol, pattern")) return;
        const path = readSvgShape(shape);
        if (path) paths.push(path);
      });
    if (paths.length === 0) return null;
    const layer = this.layer(s, px(s.left), px(s.top), px(s.width) || w, px(s.height) || h, null);
    return { ...layer, bitmapKey: null, paths };
  }

  // --- Bitmaps for clip-path, mask and corner-shape ------------------------

  private requestBitmap(s: CSSStyleDeclaration, w: number, h: number): string {
    const css: string[] = [];
    const copyProp = (prop: string) => {
      const value = s.getPropertyValue(prop);
      if (value) css.push(`${prop}:${value}`);
    };
    copyProp("clip-path");
    if (maskOf(s) !== "none") MASK_PROPS.forEach(copyProp);
    for (const corner of CORNERS) {
      copyProp(`border-${corner}-radius`);
      copyProp(`corner-${corner}-shape`);
    }
    // Keep the border's size, since clip-path and mask can be relative to it.
    for (const side of ["top", "right", "bottom", "left"])
      css.push(`border-${side}:${px(s.getPropertyValue(`border-${side}-width`))}px solid #000`);

    const key = `${Math.round(w)}x${Math.round(h)}|${css.join(";")}`;
    if (!this.bitmaps.has(key)) {
      if (this.bitmaps.size >= MAX_BITMAPS) {
        this.clear();
      }
      this.bitmaps.set(key, null);
      drawBitmap(css.join(";"), w, h).then(bitmap => {
        this.bitmaps.set(key, bitmap);
        this.previews.set(styleOf(key), bitmap);
        this.onBitmapReady();
      }).catch(e => console.warn("Canvas Center Edges: could not read a node's shape", e));
    }
    return key;
  }
}

// --- Helpers ---------------------------------------------------------------

const px = (value: string) => parseFloat(value) || 0;
const styleOf = (bitmapKey: string) => bitmapKey.slice(bitmapKey.indexOf("|") + 1);
const maskOf = (s: CSSStyleDeclaration) =>
  s.getPropertyValue("mask-image") || s.getPropertyValue("-webkit-mask-image") || "none";

function plainBox(w: number, h: number): Layer {
  return { x: 0, y: 0, w, h, inverse: null, radii: [[8, 8], [8, 8], [8, 8], [8, 8]], bitmapKey: null };
}

/** Adds how far the outline can reach from the center. */
function finish(layers: Layer[], clip: Layer | null, w: number, h: number): Outline {
  let reach = 0;
  for (const l of layers) {
    const forward = l.inverse?.inverse();
    for (const [x, y] of cornersOf(l)) {
      const fx = forward ? forward.a * x + forward.c * y + forward.e : x;
      const fy = forward ? forward.b * x + forward.d * y + forward.f : y;
      reach = Math.max(reach, Math.hypot(fx - w / 2, fy - h / 2));
    }
  }
  return { layers, clip, reach: reach + 1 };
}

function cornersOf(l: Layer): number[][] {
  const boxes = l.paths
    ? l.paths.map(({ bounds: b, strokeWidth: sw }) =>
      [l.x + b.left - sw, l.y + b.top - sw, l.x + b.right + sw, l.y + b.bottom + sw])
    : [[l.x, l.y, l.x + l.w, l.y + l.h]];
  return boxes.flatMap(([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]);
}

const svgsOf = (el: HTMLElement) =>
  Array.from(el.children).filter((c): c is SVGSVGElement => c.tagName.toLowerCase() === "svg");

/** Changes when an SVG on the node is swapped or redrawn. */
const svgKey = (el: HTMLElement) => svgsOf(el).map(svg =>
  (svg.getAttribute("viewBox") ?? "") +
  Array.from(svg.querySelectorAll("path"), p => p.getAttribute("d")).join()).join("|");

/** Reads one SVG shape, scaled to the SVG's box on the page. */
function readSvgShape(shape: SVGGeometryElement): SvgPath | null {
  const s = (shape.ownerDocument.defaultView ?? window).getComputedStyle(shape);
  const filled = s.fill !== "none";
  const stroked = s.stroke !== "none" && !isTransparent(s.stroke);
  if (s.display === "none" || !(filled || stroked)) return null;

  const matrix = shape.getCTM();
  if (!matrix) return null;
  const path = new Path2D();
  path.addPath(toPath2D(shape), matrix);

  const box = shape.getBBox();
  const corners = [
    [box.x, box.y], [box.x + box.width, box.y],
    [box.x, box.y + box.height], [box.x + box.width, box.y + box.height],
  ].map(([x, y]) => new DOMPoint(x, y).matrixTransform(matrix));
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
  const left = Math.min(...xs), top = Math.min(...ys);

  const scale = s.getPropertyValue("vector-effect") === "non-scaling-stroke"
    ? 1 : Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c));
  return {
    path, filled,
    strokeWidth: stroked ? px(s.strokeWidth) * scale : 0,
    bounds: new DOMRect(left, top, Math.max(...xs) - left, Math.max(...ys) - top),
  };
}

function toPath2D(shape: SVGGeometryElement): Path2D {
  const num = (name: string) => px(shape.getAttribute(name) ?? "");
  const path = new Path2D();
  switch (shape.tagName.toLowerCase()) {
    case "path":
      return new Path2D(shape.getAttribute("d") ?? "");
    case "rect":
      path.roundRect(num("x"), num("y"), num("width"), num("height"), num("rx") || num("ry"));
      break;
    case "circle":
      path.arc(num("cx"), num("cy"), num("r"), 0, Math.PI * 2);
      break;
    case "ellipse":
      path.ellipse(num("cx"), num("cy"), num("rx"), num("ry"), 0, 0, Math.PI * 2);
      break;
    case "line":
      path.moveTo(num("x1"), num("y1"));
      path.lineTo(num("x2"), num("y2"));
      break;
    default: // polygon, polyline
      return new Path2D(`M${shape.getAttribute("points") ?? ""}${shape.tagName.toLowerCase() === "polygon" ? "Z" : ""}`);
  }
  return path;
}

let hitTester: CanvasRenderingContext2D | null = null;
function pathContains(p: SvgPath, x: number, y: number): boolean {
  hitTester ??= document.createElement("canvas").getContext("2d");
  if (!hitTester) return false;
  hitTester.lineWidth = p.strokeWidth;
  hitTester.lineJoin = "round";
  return (p.filled && hitTester.isPointInPath(p.path, x, y)) ||
    (p.strokeWidth > 0 && hitTester.isPointInStroke(p.path, x, y));
}

/** Does this box draw a fill or border of its own? */
function paints(s: CSSStyleDeclaration): boolean {
  if (s.visibility === "collapse" || s.opacity === "0") return false;
  if (!isTransparent(s.backgroundColor) || s.backgroundImage !== "none") return true;
  return ["top", "right", "bottom", "left"].some(side =>
    px(s.getPropertyValue(`border-${side}-width`)) > 0 &&
    !["none", "hidden"].includes(s.getPropertyValue(`border-${side}-style`)) &&
    !isTransparent(s.getPropertyValue(`border-${side}-color`)));
}

/** Computed colors look like rgba(0, 0, 0, 0) or color(srgb 0 0 0 / 0). */
function isTransparent(color: string): boolean {
  return color === "transparent" || /^(rgba\(.*,|.*\/)\s*0(\.0+)?%?\s*\)$/.test(color);
}

function isCut(s: CSSStyleDeclaration): boolean {
  const clip = s.getPropertyValue("clip-path");
  return (clip !== "" && clip !== "none") || maskOf(s) !== "none";
}

function hasCornerShape(s: CSSStyleDeclaration): boolean {
  return CORNERS.some(c => !["", "round"].includes(s.getPropertyValue(`corner-${c}-shape`)) &&
    px(s.getPropertyValue(`border-${c}-radius`)) > 0);
}

/** Offsets of the element's drop-shadow() filters that have no blur. */
function solidShadows(s: CSSStyleDeclaration): [number, number][] {
  const shadows = s.filter.matchAll(/drop-shadow\(.*?(-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px\)/g);
  return Array.from(shadows)
    .filter(m => Number(m[3]) === 0)
    .slice(0, 4)
    .map((m): [number, number] => [Number(m[1]), Number(m[2])]);
}

/** Pseudo-elements have no offsetWidth, so work their size out from computed styles. */
function borderBoxSize(s: CSSStyleDeclaration): [number, number] {
  const w = px(s.width), h = px(s.height);
  if (s.boxSizing === "border-box") return [w, h];
  return [
    w + px(s.paddingLeft) + px(s.paddingRight) + px(s.borderLeftWidth) + px(s.borderRightWidth),
    h + px(s.paddingTop) + px(s.paddingBottom) + px(s.borderTopWidth) + px(s.borderBottomWidth),
  ];
}

function radiiOf(s: CSSStyleDeclaration, w: number, h: number): [number, number][] {
  const length = (v: string, size: number) => v.endsWith("%") ? px(v) / 100 * size : px(v);
  const radii = CORNERS.map((corner): [number, number] => {
    const [rx, ry = rx] = s.getPropertyValue(`border-${corner}-radius`).split(" ");
    return [length(rx, w), length(ry, h)];
  });
  // Browsers shrink all radii together when neighbours would overlap.
  const [tl, tr, br, bl] = radii;
  const fit = Math.min(
    1, w / (tl[0] + tr[0]), w / (bl[0] + br[0]), h / (tl[1] + bl[1]), h / (tr[1] + br[1]),
  );
  return radii.map(([rx, ry]): [number, number] => [rx * fit, ry * fit]);
}

/** The element's transform, as a matrix in its parent's coordinates. */
function transformOf(s: CSSStyleDeclaration, x: number, y: number): DOMMatrix | null {
  const { rotate, scale, transform } = s;
  // A running animation (such as a floating card) would be caught at a random moment.
  const translate = s.animationName === "none" ? s.translate : "none";
  const isSet = (v: string | undefined) => !!v && v !== "none";
  if (![rotate, scale, translate, transform].some(isSet)) return null;

  const [ox, oy] = s.transformOrigin.split(" ").map(px);
  const m = new DOMMatrix().translate(x + ox, y + oy);
  if (isSet(translate)) {
    const [tx, ty = "0"] = translate.split(" ");
    if (!translate.includes("%")) m.translateSelf(px(tx), px(ty));
  }
  if (isSet(rotate)) m.rotateSelf(px(rotate));
  if (isSet(scale)) {
    const [sx, sy = sx] = scale.split(" ").map(parseFloat);
    m.scaleSelf(sx, sy);
  }
  if (isSet(transform)) m.multiplySelf(new DOMMatrix(transform));
  return m.translate(-x - ox, -y - oy);
}

/** Lets the browser draw an empty box with the given CSS and keeps its opacity. */
async function drawBitmap(css: string, w: number, h: number): Promise<Bitmap> {
  const scale = Math.min(1, MAX_BITMAP_SIDE / Math.max(w, h));
  const bw = Math.max(1, Math.round(w * scale)), bh = Math.max(1, Math.round(h * scale));
  const style = `box-sizing:border-box;width:${w}px;height:${h}px;background:#000;${await inlineUrls(css)}`
    .replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${bw}" height="${bh}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<foreignObject width="${w}" height="${h}"><div xmlns="http://www.w3.org/1999/xhtml" style="${style}"></div></foreignObject></svg>`;

  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();

  const canvas = document.createElement("canvas");
  canvas.width = bw;
  canvas.height = bh;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("No 2D canvas");
  ctx.drawImage(image, 0, 0, bw, bh);
  const rgba = ctx.getImageData(0, 0, bw, bh).data;
  const alpha = new Uint8ClampedArray(bw * bh);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
  return { w: bw, h: bh, alpha };
}

/** Images drawn to a canvas can't load files, so put any linked mask image inline. */
async function inlineUrls(css: string): Promise<string> {
  const urls = new Set(Array.from(css.matchAll(/url\("((?!data:|#)[^"]+)"\)/g), m => m[1]));
  for (const url of urls) {
    const blob = await (await fetch(url)).blob();
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    css = css.split(url).join(data);
  }
  return css;
}

/** Bilinear lookup, with u and v from 0 to 1. */
function sample(b: Bitmap, u: number, v: number): number {
  const x = Math.min(b.w - 1, Math.max(0, u * b.w - 0.5));
  const y = Math.min(b.h - 1, Math.max(0, v * b.h - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(b.w - 1, x0 + 1), y1 = Math.min(b.h - 1, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const at = (ix: number, iy: number) => b.alpha[iy * b.w + ix];
  return (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) +
    (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy;
}
