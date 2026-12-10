// Pure-SVG Composable Protocol Dependency Graph for Breach Lab Museum v2.
// Zero node:* imports, zero external dependencies, deterministic browser + Node ESM.

const STATUS_STYLE = Object.freeze({
  unbroken: { fill: '#0f2922', stroke: '#22c55e', badge: '#22c55e', text: '#dcfce7', label: 'Unbroken' },
  patched: { fill: '#2a1f0d', stroke: '#f59e0b', badge: '#f59e0b', text: '#fef3c7', label: 'Patched' },
  open: { fill: '#2e1116', stroke: '#ef4444', badge: '#ef4444', text: '#fee2e2', label: 'Open Threat' },
});

function escXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function classifyStatus(contract, exploits, patches) {
  const id = contract.id;
  const latest = contract.latest || (Array.isArray(contract.versions) ? contract.versions[contract.versions.length - 1] : 'v1');
  const patchedExploits = new Set((patches || []).map((p) => p.exploit).filter(Boolean));
  const cExploits = (exploits || []).filter((e) => e.contract === id);
  if (cExploits.length === 0) return 'unbroken';
  const hasUnpatchedOnLatest = cExploits.some((e) => e.version === latest && !patchedExploits.has(e.id));
  if (hasUnpatchedOnLatest) return 'open';
  const hasAnyUnpatched = cExploits.some((e) => !patchedExploits.has(e.id));
  const hasPatchForLatest = (patches || []).some((p) => p.contract === id && p.version === latest);
  if (hasPatchForLatest) return 'patched';
  return hasAnyUnpatched ? 'open' : 'patched';
}

/**
 * Compute deterministic `{ nodes, edges }` from src/data/manifest.mjs exports.
 * @param {{ contracts?: Array<object>, exploits?: Array<object>, patches?: Array<object> }} manifest
 */
export function buildDependencyGraph(manifest = {}) {
  const rawContracts = Array.isArray(manifest.contracts) ? manifest.contracts : [];
  const rawExploits = Array.isArray(manifest.exploits) ? manifest.exploits : [];
  const rawPatches = Array.isArray(manifest.patches) ? manifest.patches : [];

  const sorted = [...rawContracts].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const byId = new Map();
  const edges = [];
  const edgeSeen = new Set();

  for (const c of sorted) {
    const meta = c.meta || {};
    const deps = Array.isArray(meta.dependsOn)
      ? [...new Set(meta.dependsOn.map(String))].sort()
      : [];
    const node = {
      id: String(c.id),
      title: String(meta.title || c.id),
      latest: String(c.latest || (Array.isArray(c.versions) ? c.versions[c.versions.length - 1] : 'v1')),
      versions: Array.isArray(c.versions) ? [...c.versions] : [],
      category: String(meta.category || 'other'),
      status: classifyStatus(c, rawExploits, rawPatches),
      dependsOn: deps,
      dependedBy: [],
      layer: 0,
    };
    byId.set(node.id, node);
  }

  for (const node of byId.values()) {
    for (const dep of node.dependsOn) {
      const key = `${node.id}->${dep}`;
      if (!edgeSeen.has(key)) {
        edgeSeen.add(key);
        edges.push({ from: node.id, to: dep });
      }
      if (byId.has(dep)) {
        byId.get(dep).dependedBy.push(node.id);
      }
    }
  }

  // Deterministic topological depth (0 = base primitive, higher = composes lower layers)
  const memo = new Map();
  function depthOf(id, visiting = new Set()) {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id) || !byId.has(id)) return 0;
    visiting.add(id);
    const deps = byId.get(id).dependsOn.filter((d) => byId.has(d));
    const d = deps.length ? 1 + Math.max(...deps.map((dep) => depthOf(dep, new Set(visiting)))) : 0;
    memo.set(id, d);
    return d;
  }

  for (const node of byId.values()) {
    node.dependedBy.sort();
    node.layer = depthOf(node.id);
  }

  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  return {
    nodes: [...byId.values()],
    edges,
  };
}

/**
 * Render a clean, deterministic pure-SVG diagram of composable & standalone protocols.
 * @param {{ nodes: Array<object>, edges: Array<object> }} graph
 */
export function renderDependencyGraphSvg(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];

  const connectedIds = new Set();
  for (const e of edges) {
    connectedIds.add(e.from);
    connectedIds.add(e.to);
  }

  const connectedNodes = nodes.filter((n) => connectedIds.has(n.id));
  const standaloneNodes = nodes.filter((n) => !connectedIds.has(n.id));

  const layersMap = new Map();
  for (const n of connectedNodes) {
    const arr = layersMap.get(n.layer) || [];
    arr.push(n);
    layersMap.set(n.layer, arr);
  }
  const layerKeys = [...layersMap.keys()].sort((a, b) => a - b);

  const PAD_X = 28;
  const HEADER_H = 58;
  const NODE_W = 208;
  const NODE_H = 54;
  const COL_GAP = 72;
  const ROW_GAP = 22;

  const maxLayerRows = Math.max(1, ...layerKeys.map((k) => layersMap.get(k).length));
  const compCols = Math.max(1, layerKeys.length);
  const compWidth = compCols * NODE_W + (compCols - 1) * COL_GAP;
  const standaloneCols = 4;
  const standaloneGridW = standaloneCols * NODE_W + (standaloneCols - 1) * 18;
  const SVG_W = Math.max(920, PAD_X * 2 + Math.max(compWidth, standaloneGridW));

  const compSectionTop = HEADER_H + 28;
  const compSectionH = maxLayerRows * NODE_H + (maxLayerRows - 1) * ROW_GAP;

  const pos = new Map();
  const compStartX = Math.round((SVG_W - compWidth) / 2);

  layerKeys.forEach((lk, colIdx) => {
    const colNodes = layersMap.get(lk);
    const colH = colNodes.length * NODE_H + (colNodes.length - 1) * ROW_GAP;
    const startY = compSectionTop + Math.round((compSectionH - colH) / 2);
    const x = compStartX + colIdx * (NODE_W + COL_GAP);
    colNodes.forEach((n, rowIdx) => {
      pos.set(n.id, { x, y: startY + rowIdx * (NODE_H + ROW_GAP), w: NODE_W, h: NODE_H });
    });
  });

  const standaloneHeaderY = compSectionTop + compSectionH + 46;
  const standaloneStartY = standaloneHeaderY + 22;
  const standaloneRows = Math.ceil(standaloneNodes.length / standaloneCols);
  const stStartX = Math.round((SVG_W - standaloneGridW) / 2);

  standaloneNodes.forEach((n, idx) => {
    const r = Math.floor(idx / standaloneCols);
    const c = idx % standaloneCols;
    pos.set(n.id, {
      x: stStartX + c * (NODE_W + 18),
      y: standaloneStartY + r * (NODE_H + 14),
      w: NODE_W,
      h: NODE_H,
    });
  });

  const SVG_H = standaloneNodes.length
    ? standaloneStartY + standaloneRows * (NODE_H + 14) + 22
    : compSectionTop + compSectionH + 34;

  const layerLabels = ['Layer 0 · Base Primitives', 'Layer 1 · Composable Modules', 'Layer 2 · Meta Protocols'];

  const edgeMarkup = edges
    .map((e) => {
      const src = pos.get(e.from);
      const dst = pos.get(e.to);
      if (!src || !dst) return '';
      // Draw from dependent (right) -> dependency (left) cleanly with smooth cubic curve
      const fromRight = src.x > dst.x;
      const x1 = fromRight ? src.x : src.x + src.w;
      const y1 = src.y + src.h / 2;
      const x2 = fromRight ? dst.x + dst.w : dst.x;
      const y2 = dst.y + dst.h / 2;
      const dx = Math.max(36, Math.abs(x2 - x1) * 0.48);
      const cx1 = fromRight ? x1 - dx : x1 + dx;
      const cx2 = fromRight ? x2 + dx : x2 - dx;
      return `<path class="dep-edge" data-from="${escXml(e.from)}" data-to="${escXml(e.to)}" d="M${x1},${y1} C${cx1},${y1} ${cx2},${y2} ${x2},${y2}" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-opacity="0.72" marker-end="url(#dep-arrow)" />`;
    })
    .join('\n    ');

  const nodeMarkup = nodes
    .map((n) => {
      const p = pos.get(n.id);
      if (!p) return '';
      const st = STATUS_STYLE[n.status] || STATUS_STYLE.unbroken;
      const depsAttr = escXml((n.dependsOn || []).join(','));
      const byAttr = escXml((n.dependedBy || []).join(','));
      const idText = n.id.length > 23 ? `${n.id.slice(0, 22)}…` : n.id;
      return `<g class="dep-node" tabindex="0" role="button" data-node="${escXml(n.id)}" data-status="${escXml(n.status)}" data-latest="${escXml(n.latest)}" data-category="${escXml(n.category)}" data-deps="${depsAttr}" data-depby="${byAttr}" style="cursor:pointer;">
      <title>${escXml(n.id)}@${escXml(n.latest)} (${escXml(st.label)}) — ${escXml(n.category)}</title>
      <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" fill="${st.fill}" stroke="${st.stroke}" stroke-width="1.4" />
      <circle cx="${p.x + 14}" cy="${p.y + 19}" r="4.2" fill="${st.badge}" />
      <text x="${p.x + 25}" y="${p.y + 23}" fill="${st.text}" font-size="11.5" font-weight="700" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${escXml(idText)}</text>
      <text x="${p.x + 25}" y="${p.y + 41}" fill="#94a3b8" font-size="10" font-family="system-ui, -apple-system, sans-serif">${escXml(n.latest)} · ${escXml(n.category)}</text>
      <text x="${p.x + p.w - 10}" y="${p.y + 41}" text-anchor="end" fill="${st.badge}" font-size="9.5" font-weight="700" font-family="system-ui, -apple-system, sans-serif">${escXml(st.label.toUpperCase())}</text>
    </g>`;
    })
    .join('\n    ');

  const tierHeaders = layerKeys
    .map((lk, colIdx) => {
      const x = compStartX + colIdx * (NODE_W + COL_GAP) + NODE_W / 2;
      const lbl = layerLabels[lk] || `Layer ${lk}`;
      return `<text x="${x}" y="${compSectionTop - 10}" text-anchor="middle" fill="#94a3b8" font-size="10.5" font-weight="700" letter-spacing="0.06em" font-family="system-ui, -apple-system, sans-serif">${escXml(lbl.toUpperCase())}</text>`;
    })
    .join('\n    ');

  const counts = {
    unbroken: nodes.filter((n) => n.status === 'unbroken').length,
    patched: nodes.filter((n) => n.status === 'patched').length,
    open: nodes.filter((n) => n.status === 'open').length,
  };

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG_W} ${SVG_H}" width="100%" role="img" aria-label="Breach Lab Composable Protocol Dependency Graph" style="display:block;max-width:100%;height:auto;background:#0b1120;border-radius:12px;border:1px solid #1e293b;">
  <defs>
    <marker id="dep-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M0,1.5 L9,5 L0,8.5 z" fill="#94a3b8" />
    </marker>
    <marker id="dep-arrow-active" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,1.5 L9,5 L0,8.5 z" fill="#38bdf8" />
    </marker>
  </defs>
  <rect width="${SVG_W}" height="${SVG_H}" rx="12" fill="#0b1120" />
  <text x="${PAD_X}" y="28" fill="#f8fafc" font-size="15" font-weight="800" font-family="system-ui, -apple-system, sans-serif">Composable Protocol Dependency Graph</text>
  <text x="${PAD_X}" y="46" fill="#94a3b8" font-size="11" font-family="system-ui, -apple-system, sans-serif">${nodes.length} protocols · ${edges.length} composable dependencies (arrow points from dependent → dependency)</text>
  <g transform="translate(${SVG_W - 320}, 20)" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="600">
    <circle cx="0" cy="6" r="4.5" fill="#22c55e" /><text x="10" y="10" fill="#dcfce7">Unbroken (${counts.unbroken})</text>
    <circle cx="112" cy="6" r="4.5" fill="#f59e0b" /><text x="122" y="10" fill="#fef3c7">Patched (${counts.patched})</text>
    <circle cx="214" cy="6" r="4.5" fill="#ef4444" /><text x="224" y="10" fill="#fee2e2">Open (${counts.open})</text>
  </g>
  <line x1="${PAD_X}" y1="${HEADER_H}" x2="${SVG_W - PAD_X}" y2="${HEADER_H}" stroke="#1e293b" stroke-width="1" />
  <g class="dep-tier-headers">
    ${tierHeaders}
  </g>
  <g class="dep-edges">
    ${edgeMarkup}
  </g>
  ${standaloneNodes.length ? `<line x1="${PAD_X}" y1="${standaloneHeaderY - 18}" x2="${SVG_W - PAD_X}" y2="${standaloneHeaderY - 18}" stroke="#1e293b" stroke-width="1" stroke-dasharray="4 4" />
  <text x="${PAD_X}" y="${standaloneHeaderY + 2}" fill="#94a3b8" font-size="10.5" font-weight="700" letter-spacing="0.06em" font-family="system-ui, -apple-system, sans-serif">STANDALONE PROTOCOLS (${standaloneNodes.length})</text>` : ''}
  <g class="dep-nodes">
    ${nodeMarkup}
  </g>
</svg>`;
}

/**
 * Mount the interactive pure-SVG Dependency Graph inside a DOM container.
 * Highlights connected dependency chains on hover or click.
 * @param {HTMLElement} container
 * @param {object} manifest
 */
export function renderDependencyGraph(container, manifest) {
  if (!container) return null;
  const graph = buildDependencyGraph(manifest);
  const svgMarkup = renderDependencyGraphSvg(graph);
  const doc = container.ownerDocument || globalThis.document;

  if (!doc || typeof container.appendChild !== 'function') {
    if ('innerHTML' in container) container.innerHTML = svgMarkup;
    return graph;
  }

  container.textContent = '';
  const wrap = doc.createElement('div');
  wrap.className = 'dep-graph-wrap';

  const statusLine = doc.createElement('div');
  statusLine.className = 'dep-graph-status';
  statusLine.style.cssText = 'font-size:0.82rem;color:#94a3b8;margin:0 0 8px;min-height:1.3em;';
  statusLine.textContent = `Hover or click any of the ${graph.nodes.length} protocols to trace its dependency chain.`;

  const stage = doc.createElement('div');
  stage.className = 'dep-graph-stage';
  stage.innerHTML = svgMarkup;

  wrap.appendChild(statusLine);
  wrap.appendChild(stage);
  container.appendChild(wrap);

  let pinnedId = null;
  const nodeEls = Array.from(stage.querySelectorAll('.dep-node'));
  const edgeEls = Array.from(stage.querySelectorAll('.dep-edge'));
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));

  function applyHighlight(activeId) {
    if (!activeId || !byId.has(activeId)) {
      nodeEls.forEach((el) => { el.style.opacity = '1'; });
      edgeEls.forEach((el) => {
        el.style.opacity = '0.72';
        el.setAttribute('stroke', '#94a3b8');
        el.setAttribute('stroke-width', '1.8');
        el.setAttribute('marker-end', 'url(#dep-arrow)');
      });
      statusLine.textContent = `Hover or click any of the ${graph.nodes.length} protocols to trace its dependency chain.`;
      return;
    }

    const active = byId.get(activeId);
    const related = new Set([activeId, ...(active.dependsOn || []), ...(active.dependedBy || [])]);

    nodeEls.forEach((el) => {
      const id = el.getAttribute('data-node');
      el.style.opacity = related.has(id) ? '1' : '0.24';
    });
    edgeEls.forEach((el) => {
      const from = el.getAttribute('data-from');
      const to = el.getAttribute('data-to');
      const hit = from === activeId || to === activeId;
      el.style.opacity = hit ? '1' : '0.12';
      el.setAttribute('stroke', hit ? '#38bdf8' : '#94a3b8');
      el.setAttribute('stroke-width', hit ? '2.6' : '1.4');
      el.setAttribute('marker-end', hit ? 'url(#dep-arrow-active)' : 'url(#dep-arrow)');
    });

    const depsTxt = active.dependsOn.length ? active.dependsOn.join(', ') : 'none';
    const byTxt = active.dependedBy.length ? active.dependedBy.join(', ') : 'none';
    statusLine.textContent = `${active.id}@${active.latest} (${active.status}) · depends on: ${depsTxt} · used by: ${byTxt}`;
  }

  nodeEls.forEach((el) => {
    const id = el.getAttribute('data-node');
    el.addEventListener('mouseenter', () => { if (!pinnedId) applyHighlight(id); });
    el.addEventListener('mouseleave', () => { if (!pinnedId) applyHighlight(null); });
    el.addEventListener('click', () => {
      pinnedId = pinnedId === id ? null : id;
      applyHighlight(pinnedId);
    });
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        pinnedId = pinnedId === id ? null : id;
        applyHighlight(pinnedId);
      }
    });
  });

  return graph;
}
