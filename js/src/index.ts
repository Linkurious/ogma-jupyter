import type { StyleRule, StyleClass, NodeGrouping, EdgeGrouping } from "@linkurious/ogma";
import type { Render } from "@anywidget/types";

import { applyStyleRules } from "./styles";
import { runLayout } from "./layouts";
import {
    applyGrouping,
    removeGrouping,
    applyEdgeGrouping,
    removeEdgeGrouping,
    setGroupingEnabled,
} from "./grouping";
import { applyStyleClasses, highlight } from "./classes";
import {
    applyGroupsLayout,
    applyTransformationAnimation,
    triggerGroupsUpdated,
} from "./transformations";
import { createEventBridge } from "./events";
import type {
    CustomMessage,
    EdgeGroupingSpec,
    GroupsLayoutSpec,
    HighlightMessage,
    LayoutSpec,
    NodeGroupingSpec,
    OgmaModel,
    PendingOp,
    RunLayoutMessage,
    TransformationAnimationSpec,
    WidgetModel,
} from "./types";

// Ogma is NOT bundled into this file — the @linkurious/ogma library is
// license-gated and must not be redistributed. It is downloaded at runtime and
// prepended (as its UMD build) to this module, exposing the `Ogma` constructor
// as a global. We reference that global here; the value import is intentionally
// absent so esbuild produces an Ogma-free bundle (widget_core.js).
declare const Ogma: typeof import("@linkurious/ogma").Ogma;

const render: Render<WidgetModel> = ({ model, el: host }) => {
    const typedModel = model as OgmaModel;

    // Render into our own element: ipywidgets' Layout view owns the host's
    // inline width/height/overflow and clears them when unset.
    const el = document.createElement("div");
    host.appendChild(el);

    // Set container size for visualization
    el.style.width = "100%";
    // Tooltips are absolutely positioned inside the container: clip them
    // rather than letting a large one add scrollbars to the widget.
    el.style.overflow = "hidden";
    const applyHeight = (): void => {
        const height = `${typedModel.get("height") ?? 700}px`;
        el.style.height = height;
        el.style.minHeight = height;
    };
    applyHeight();

    // One-time stylesheet for the node hover tooltip. Kept here (rather than a
    // separate _css traitlet) so tooltip styling ships with the JS bundle. The
    // guard makes multiple widget instances on the same page idempotent.
    if (!document.getElementById("ogma-jupyter-styles")) {
        const style = document.createElement("style");
        style.id = "ogma-jupyter-styles";
        style.textContent = `
.ogma-jupyter-tooltip {
    background: rgba(30, 30, 40, 0.92);
    color: #f6f8fa;
    padding: 6px 10px;
    border-radius: 6px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    max-width: 320px;
    word-break: break-word;
    overflow: hidden;
    pointer-events: none;
}
.ogma-jupyter-tooltip:empty { display: none; }
.ogma-jupyter-tooltip b { color: #ffd166; }
.ogma-jupyter-tooltip pre {
    margin: 4px 0 0;
    padding: 0;
    background: transparent;
    color: inherit;
    font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre-wrap;
    overflow: hidden;
}
`;
        document.head.appendChild(style);
    }

    // The commercial Ogma library is downloaded at runtime and prepended to this
    // module as a global. When it has not been downloaded yet (no license
    // configured), the global is absent — show an actionable
    // message instead of throwing and leaving a blank cell.
    if (typeof Ogma === "undefined") {
        el.style.display = "flex";
        el.style.alignItems = "center";
        el.style.justifyContent = "center";
        el.style.border = "1px solid #d0d7de";
        el.style.borderRadius = "6px";
        el.style.color = "#57606a";
        el.style.font = "13px/1.5 system-ui, sans-serif";
        el.style.textAlign = "center";
        el.style.padding = "16px";
        el.innerHTML =
            "<div><strong>Ogma library not loaded.</strong><br>" +
            "Configure your license key, e.g.<br>" +
            "<code>og.set_license(\"&lt;license&gt;\")</code><br>" +
            "or set the <code>OGMA_LICENSE_KEY</code> environment variable, " +
            "then re-run this cell.</div>";
        return;
    }

    const ogma = new Ogma({ container: el });

    const applyOptions = (): void => {
        const options = typedModel.get("ogma_options");
        if (options && Object.keys(options).length > 0) {
            ogma.setOptions(options as never);
        }
    };
    applyOptions();

    // StyleRule handles from the most recent applyStyleRules() call, so they
    // can be destroyed and rebuilt whenever the synced rule list changes.
    let styleRuleHandles: StyleRule[] = [];

    // Active node-grouping transformation, kept so it can be replaced or removed
    // when new group_nodes / ungroup_nodes messages arrive.
    let nodeGrouping: NodeGrouping<unknown, unknown> | null = null;
    // Spec the active node grouping was built from, so a change of `enabled`
    // alone toggles the grouping in place instead of rebuilding it.
    let nodeGroupingSpec: NodeGroupingSpec | null = null;
    // Serialises grouping updates so a quick enable → disable can't race.
    let nodeGroupingQueue: Promise<void> = Promise.resolve();

    // Active edge-grouping transformation (parallel-edge merging), kept so it
    // can be replaced or removed when new group_edges / ungroup_edges messages
    // arrive.
    let edgeGrouping: EdgeGrouping<unknown, unknown> | null = null;

    // Style classes declared via add_class(), keyed by name.
    let styleClasses = new Map<string, StyleClass>();

    // Forwards arbitrary ogma.events.on(...) events to Python (see OgmaWidget.on()).
    const eventBridge = createEventBridge(ogma, typedModel);

    // In Jupyter the output cell is often still being laid out when Ogma first
    // measures its container, so the WebGL canvas can initialize at 0x0 and the
    // graph renders blank. A ResizeObserver re-syncs the canvas size and re-fits
    // the view the moment the container gains real dimensions.
    let lastWidth = 0;
    let lastHeight = 0;
    const resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        if (width === 0 || height === 0) return;
        if (width === lastWidth && height === lastHeight) return;
        lastWidth = width;
        lastHeight = height;
        ogma.view.forceResize();
        if (ogma.getNodes().size > 0) {
            void ogma.view.locateGraph();
        }
    });
    resizeObserver.observe(el);

    const loadGraph = async (): Promise<void> => {
        // graph_data is already in Ogma's RawGraph format (id/attributes/data
        // for nodes, source/target/data for edges), so it is passed through
        // directly - keeping node attributes such as x/y intact.
        const data = typedModel.get("graph_data");
        if (data && Array.isArray(data.nodes) && data.nodes.length > 0) {
            await ogma.setGraph(data);
            await ogma.view.locateGraph();
        }
    };

    const applyStyles = (): void => {
        styleRuleHandles = applyStyleRules(
            ogma,
            typedModel.get("style_rules"),
            styleRuleHandles,
        );
    };

    const sameSpecIgnoringEnabled = (
        a: NodeGroupingSpec | null,
        b: NodeGroupingSpec,
    ): boolean => {
        if (!a) return false;
        const { enabled: _a, ...restA } = a;
        const { enabled: _b, ...restB } = b;
        return JSON.stringify(restA) === JSON.stringify(restB);
    };

    const applyNodeGroupingFromModel = (): void => {
        const spec = typedModel.get("node_grouping") as NodeGroupingSpec | null;
        nodeGroupingQueue = nodeGroupingQueue.then(async () => {
            if (!spec) {
                await removeGrouping(nodeGrouping);
                nodeGrouping = null;
                nodeGroupingSpec = null;
                return;
            }
            if (nodeGrouping && sameSpecIgnoringEnabled(nodeGroupingSpec, spec)) {
                await setGroupingEnabled(nodeGrouping, spec.enabled ?? true);
            } else {
                nodeGrouping = await applyGrouping(
                    ogma,
                    spec as Parameters<typeof applyGrouping>[1],
                    nodeGrouping,
                );
            }
            nodeGroupingSpec = spec;
        });
    };

    const applyStyleClassesFromModel = (): void => {
        styleClasses = applyStyleClasses(
            ogma,
            typedModel.get("style_classes"),
            styleClasses,
        );
    };

    const applyGroupsLayoutFromModel = (): void => {
        applyGroupsLayout(
            ogma,
            typedModel.get("groups_layout") as GroupsLayoutSpec | null,
        );
    };

    const applyTransformationAnimationFromModel = (): void => {
        applyTransformationAnimation(
            ogma,
            typedModel.get("transformation_animation") as TransformationAnimationSpec | null,
        );
    };

    const applyEdgeGroupingFromModel = (): void => {
        const spec = typedModel.get("edge_grouping") as EdgeGroupingSpec | null;
        if (!spec) {
            void removeEdgeGrouping(edgeGrouping);
            edgeGrouping = null;
            return;
        }
        void applyEdgeGrouping(
            ogma,
            spec as Parameters<typeof applyEdgeGrouping>[1],
            edgeGrouping,
        ).then((handle) => {
            edgeGrouping = handle;
        });
    };

    // Highest `seq` in `_pending_ops` that has already been applied. Serves as
    // the cursor for the append-only queue populated by add_nodes/add_edges/
    // add_graph on the Python side.
    let appliedOpSeq = 0;
    // Serialises applyPendingOps() calls so overlapping change events don't
    // race and skip or double-apply entries.
    let pendingOpsQueue: Promise<void> = Promise.resolve();

    const applyPendingOps = (): void => {
        pendingOpsQueue = pendingOpsQueue.then(async () => {
            const ops = (typedModel.get("_pending_ops") ?? []) as PendingOp[];
            for (const op of ops) {
                if (op.seq <= appliedOpSeq) continue;
                try {
                    if (op.kind === "add_nodes") {
                        await ogma.addNodes(op.nodes);
                    } else if (op.kind === "add_edges") {
                        await ogma.addEdges(op.edges);
                    } else if (op.kind === "add_graph") {
                        await ogma.addGraph(op.graph);
                    }
                } catch (err) {
                    console.error("[ogma-jupyter] pending op failed:", op, err);
                }
                appliedOpSeq = op.seq;
            }
        });
    };

    // Node hover tooltip. Ogma's tooltip API has no "off" method, so we
    // register the handler once and let it read the current spec from the
    // model each time — toggling from Python just flips the traitlet.
    const HTML_ESCAPES: Record<string, string> = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    };
    const escapeHtml = (s: string): string =>
        s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);

    const renderTemplate = (
        tmpl: string,
        ctx: Record<string, unknown>,
    ): string =>
        tmpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) => {
            let cur: unknown = ctx;
            for (const key of path.split(".")) {
                if (cur == null || typeof cur !== "object") return "";
                cur = (cur as Record<string, unknown>)[key];
            }
            if (cur == null) return "";
            const s = typeof cur === "object"
                ? JSON.stringify(cur, null, 2)
                : String(cur);
            return escapeHtml(s);
        });

    ogma.tools.tooltip.onNodeHover(
        (node) => {
            const spec = typedModel.get("node_tooltip") as
                | boolean
                | string
                | null;
            // Ogma still renders "" (hidden by the :empty CSS rule above).
            if (!spec) return "";
            const data = (node.getData() ?? {}) as Record<string, unknown>;
            const ctx = { id: node.getId(), ...data };
            if (spec === true) {
                return (
                    `<b>${escapeHtml(String(ctx.id))}</b>` +
                    `<pre>${escapeHtml(JSON.stringify(data, null, 2))}</pre>`
                );
            }
            return renderTemplate(spec, ctx);
        },
        { className: "ogma-jupyter-tooltip" },
    );

    const runInitialLayout = async (): Promise<void> => {
        const layout: LayoutSpec | null = typedModel.get("graph_layout");
        if (layout && layout.name) {
            const { name, ...options } = layout;
            await runLayout(ogma, name, options);
        }
    };

    // Initial render: load the graph, apply styles, then run the initial layout.
    void (async () => {
        await loadGraph();
        applyStyles();
        applyStyleClassesFromModel();
        applyTransformationAnimationFromModel();
        applyGroupsLayoutFromModel();
        applyNodeGroupingFromModel();
        applyEdgeGroupingFromModel();
        applyPendingOps();
        await runInitialLayout();
    })();

    // React to changes coming from Python.
    typedModel.on("change:graph_data", () => void loadGraph());
    typedModel.on("change:style_rules", applyStyles);
    typedModel.on("change:style_classes", applyStyleClassesFromModel);
    typedModel.on("change:ogma_options", applyOptions);
    typedModel.on("change:groups_layout", applyGroupsLayoutFromModel);
    typedModel.on("change:transformation_animation", applyTransformationAnimationFromModel);
    typedModel.on("change:graph_layout", () => void runInitialLayout());
    typedModel.on("change:node_grouping", applyNodeGroupingFromModel);
    typedModel.on("change:edge_grouping", applyEdgeGroupingFromModel);
    typedModel.on("change:_pending_ops", applyPendingOps);
    typedModel.on("change:height", () => {
        applyHeight();
        ogma.view.forceResize();
    });
    typedModel.on("change:event_subscriptions", () =>
        eventBridge.sync(typedModel.get("event_subscriptions") ?? []),
    );
    eventBridge.sync(typedModel.get("event_subscriptions") ?? []);

    // Imperative commands sent via widget.send(...) (e.g. run_layout).
    typedModel.on("msg:custom", (msg: CustomMessage) => {
        if (!msg) return;
        if (msg.type === "run_layout") {
            const { name, options } = msg as RunLayoutMessage;
            void runLayout(ogma, name, options ?? {});
        } else if (msg.type === "highlight") {
            void highlight(ogma, msg as HighlightMessage);
        } else if (msg.type === "trigger_groups_updated") {
            // Queue behind pending grouping changes so the layout sees them.
            void nodeGroupingQueue.then(() => triggerGroupsUpdated(ogma));
        }
    });

    // CRITICAL: Return cleanup function to prevent WebGL context leaks.
    // Browsers limit WebGL contexts to 8-16; without cleanup, older
    // visualizations go blank when the limit is reached.
    return () => {
        resizeObserver.disconnect();
        eventBridge.destroy();
        ogma.destroy();
        el.remove();
    };
};

export default { render };
