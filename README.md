# Canvas Center Edges

An add-on for [Advanced Canvas](https://github.com/Developer-Mike/obsidian-advanced-canvas) that changes how it draws edges whose pathfinding method is **Direct**. Each line points at the center of both nodes and shows only outside their visible outlines. Arrowheads turn to follow the line. Other edge types are untouched, and nothing is written to your `.canvas` files.

![Edges stopping at the outline of many node shapes](docs/shapes.png)

## How to use

1. Install and turn on **Advanced Canvas**. This plugin does nothing without it. Keep its edge styling setting on.
2. Turn on **Canvas Center Edges**.
3. Select an edge on a canvas, open its style menu, and set the pathfinding method to **Direct**.

There are no settings.

## Node shapes

Shapes are read from what the browser draws, not from a list, so themes and CSS snippets work too: `border-radius`, `clip-path`, `mask`, `corner-shape`, transforms, shapes drawn with an absolutely positioned `::before` or `::after`, and SVGs placed directly on the node, which is how Canvas Style Studio draws its shapes.

## Limits

- If two nodes overlap so much that no line is left between their outlines, the edge is hidden until you move them apart.
- An edge between a node and a group around it (or a node and itself) keeps Advanced Canvas's side-to-side line, because the center line would never leave the group.
- A picture with transparent areas counts as its rectangular card.

## Compatibility

Tested with Advanced Canvas 7.1.4 and Canvas Style Studio 2.0.0. Obsidian has no public API for canvases, so this plugin relies on undocumented parts of Obsidian and Advanced Canvas, and an update to either can break it.

If a theme or snippet masks a node with an image from the web, this plugin downloads the same image to read its shape. It makes no other network requests.

## Build

`npm install && npm run build`, then copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/canvas-center-edges/`.

## License

[MIT](LICENSE)
