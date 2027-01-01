import { Plugin } from "obsidian";
import { OutlineReader } from "./outline";
import { BBox, Canvas, CanvasEdge, EdgeEnd, Point } from "./types";

/** After these, a node may have a new size, shape or style. */
const REFRESH_ON = new Set([
  "advanced-canvas:node-changed",
  "advanced-canvas:node-rendered",
  "advanced-canvas:canvas-saved:after",
]);

/**
 * Advanced Canvas's "direct" edges run between the middles of two node sides. This
 * plugin redraws them on the line between the two node centers, and hides the part
 * that is inside either node. Nothing is written to the .canvas file.
 */
export default class CanvasCenterEdgesPlugin extends Plugin {
  private reader = new OutlineReader(() => this.refreshSoon());
  /** Edges redrawn by this plugin, so they can be put back. */
  private redrawn = new WeakSet<CanvasEdge>();
  private frame: number | null = null;

  onload() {
    this.listenAfterAdvancedCanvas();

    const reread = () => { this.reader.clear(); this.refreshSoon(); };
    this.registerEvent(this.app.workspace.on("css-change", reread));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.refreshSoon()));
    this.app.workspace.onLayoutReady(() => this.refreshSoon());
  }

  onunload() {
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    for (const canvas of this.openCanvases())
      for (const edge of canvas.edges.values())
        if (this.redrawn.has(edge)) this.restore(canvas, edge);
  }

  /**
   * Advanced Canvas announces each edge it draws with a workspace event, and draws the
   * path in its own listener. Running after the whole trigger call means this plugin
   * always has the last word, whichever plugin was loaded first.
   */
  private listenAfterAdvancedCanvas() {
    const workspace = this.app.workspace;
    const previous = Object.getOwnPropertyDescriptor(workspace, "trigger");
    const original = workspace.trigger.bind(workspace) as (name: string, ...data: unknown[]) => void;
    let active = true;

    const patched = (name: string, ...data: unknown[]) => {
      original(name, ...data);
      if (!active) return;
      if (name === "advanced-canvas:edge-changed")
        this.update(data[0] as Canvas, data[1] as CanvasEdge);
      else if (REFRESH_ON.has(name)) this.refreshSoon();
    };
    workspace.trigger = patched;
    this.register(() => {
      active = false;
      // If another plugin has wrapped this since, leave it: inactive, it only passes calls on.
      if (Object.getOwnPropertyDescriptor(workspace, "trigger")?.value !== patched) return;
      if (previous) Object.defineProperty(workspace, "trigger", previous);
      else Reflect.deleteProperty(workspace, "trigger");
    });
  }

  private openCanvases(): Canvas[] {
    return this.app.workspace.getLeavesOfType("canvas")
      .map(leaf => (leaf.view as unknown as { canvas?: Canvas }).canvas)
      .filter((canvas): canvas is Canvas => !!canvas?.edges);
  }

  private refreshSoon() {
    if (this.frame !== null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      for (const canvas of this.openCanvases())
        for (const edge of canvas.edges.values()) this.update(canvas, edge);
    });
  }

  private update(canvas: Canvas, edge: CanvasEdge) {
    try {
      if (this.isDirect(edge)) this.redraw(canvas, edge);
      else if (this.redrawn.has(edge)) this.restore(canvas, edge);
    } catch (e) {
      console.error("Canvas Center Edges: could not redraw an edge", e);
    }
  }

  private isDirect(edge: CanvasEdge): boolean {
    if (edge.getData().styleAttributes?.pathfindingMethod !== "direct") return false;
    const advancedCanvas = (this.app as unknown as {
      plugins?: { plugins?: Record<string, { settings?: { getSetting?(key: string): unknown } }> };
    }).plugins?.plugins?.["advanced-canvas"];
    return !!advancedCanvas &&
      advancedCanvas.settings?.getSetting?.("edgesStylingFeatureEnabled") !== false;
  }

  private redraw(canvas: Canvas, edge: CanvasEdge) {
    if (!edge.path || !edge.bezier) return;
    const fromBox = edge.from.node.getBBox(), toBox = edge.to.node.getBBox();
    const a = centerOf(fromBox), b = centerOf(toBox);
    const length = Math.hypot(b.x - a.x, b.y - a.y);

    // A node linked to itself, or to a group around it, has no part outside both nodes.
    // Leave Advanced Canvas's side-to-side line there, or the edge would vanish.
    if (contains(fromBox, toBox) || contains(toBox, fromBox)) {
      if (this.redrawn.has(edge)) this.restore(canvas, edge);
      return;
    }

    const dir = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
    const back = { x: -dir.x, y: -dir.y };
    const start = this.reader.exitDistance(canvas, edge.from.node, fromBox, dir);
    const end = length - this.reader.exitDistance(canvas, edge.to.node, toBox, back);
    const at = (d: number): Point => ({ x: a.x + dir.x * d, y: a.y + dir.y * d });
    this.redrawn.add(edge);

    // Overlapping nodes can hide the whole line.
    const visible = end > start;
    let d = "";
    if (visible) {
      // Stop the line inside its arrowhead, like Obsidian does, so it can't poke out.
      const lineStart = Math.min(start + arrowInset(edge.from, edge.bezier.from), end);
      const lineEnd = Math.max(end - arrowInset(edge.to, edge.bezier.to), lineStart);
      const p = at(lineStart), q = at(lineEnd);
      d = `M ${p.x} ${p.y} L ${q.x} ${q.y}`;
    }
    edge.path.interaction.setAttribute("d", d);
    edge.path.display.setAttribute("d", d);
    placeArrow(edge.fromLineEnd?.el, at(start), back, visible);
    placeArrow(edge.toLineEnd?.el, at(end), dir, visible);

    edge.center = at((start + end) / 2);
    edge.labelElement?.render();
  }

  /** Has Obsidian and Advanced Canvas draw the edge from scratch. */
  private restore(canvas: Canvas, edge: CanvasEdge) {
    this.redrawn.delete(edge);
    for (const lineEnd of [edge.fromLineEnd, edge.toLineEnd]) lineEnd?.el?.style.removeProperty("display");
    // Not now: this can run while the canvas is working through its list of dirty edges.
    window.setTimeout(() => canvas.markDirty(edge));
  }
}

function centerOf(b: BBox): Point {
  return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

function contains(outer: BBox, inner: BBox): boolean {
  return outer.minX <= inner.minX && outer.minY <= inner.minY &&
    outer.maxX >= inner.maxX && outer.maxY >= inner.maxY;
}

/** How far Obsidian shortened its own line to make room for an arrowhead. */
function arrowInset(end: EdgeEnd, lineEnd: Point): number {
  if (end.end !== "arrow") return 0;
  const box = end.node.getBBox(), side = centerOf(box);
  if (end.side === "left") side.x = box.minX;
  if (end.side === "right") side.x = box.maxX;
  if (end.side === "top") side.y = box.minY;
  if (end.side === "bottom") side.y = box.maxY;
  return Math.min(20, Math.hypot(lineEnd.x - side.x, lineEnd.y - side.y));
}

/** Arrowheads are drawn with the tip at 0,0 pointing up. */
function placeArrow(el: SVGElement | undefined, tip: Point, dir: Point, visible: boolean) {
  if (!el) return;
  el.style.display = visible ? "" : "none";
  el.style.transform = `translate(${tip.x}px, ${tip.y}px) rotate(${Math.atan2(dir.x, -dir.y)}rad)`;
}
