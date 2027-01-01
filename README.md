# Canvas Center Edges

Changes how **Advanced Canvas** draws edges whose pathfinding method is **Direct**. Each line points at the center of both nodes and shows only outside their visible outlines. Arrowheads turn to follow the line. Other edge types are untouched, and nothing is written to your `.canvas` files.

Requires the [Advanced Canvas](https://github.com/Developer-Mike/obsidian-advanced-canvas) plugin with edge styling on.

## Node shapes

Shapes are read from what the browser draws, not from a list, so themes and CSS snippets work too: `border-radius`, `clip-path`, `mask`, `corner-shape`, transforms, shapes drawn with an absolutely positioned `::before` or `::after`, and SVGs placed directly on the node, which is how Canvas Style Studio draws its shapes.

## Limits

- If two nodes overlap so much that no line is left between their outlines, the edge is hidden until you move them apart.
- An edge between a node and a group around it (or a node and itself) keeps Advanced Canvas's side-to-side line, because the center line would never leave the group.
- A picture with transparent areas counts as its rectangular card.

## Build

`npm install && npm run build`, then copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/canvas-center-edges/`.
