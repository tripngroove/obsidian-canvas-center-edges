// The parts of Obsidian's undocumented canvas objects that this plugin touches.

export interface Point { x: number; y: number }
export interface BBox { minX: number; minY: number; maxX: number; maxY: number }

export interface CanvasNode {
  nodeEl?: HTMLElement;
  /** While an edge is being dragged, the loose end is a stand-in with only getBBox. */
  getBBox(): BBox;
}

export interface EdgeEnd {
  node: CanvasNode;
  side: "top" | "right" | "bottom" | "left";
  end?: "none" | "arrow";
}

export interface CanvasEdge {
  from: EdgeEnd;
  to: EdgeEnd;
  bezier?: { from: Point; to: Point };
  path?: { interaction: SVGElement; display: SVGElement };
  fromLineEnd?: { el: SVGElement } | null;
  toLineEnd?: { el: SVGElement } | null;
  labelElement?: { render(): void } | null;
  /** Set and read by Advanced Canvas: where the label and menu sit. */
  center?: Point;
  getData(): { styleAttributes?: Record<string, string | null> };
}

export interface Canvas {
  canvasEl: HTMLElement;
  edges: Map<string, CanvasEdge>;
  isDragging?: boolean;
  markDirty(element: unknown): void;
}
