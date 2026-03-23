'use strict';

const BACKEND_URL = 'http://localhost:9000';  // matches background.js

// ── DOM refs ──────────────────────────────────────────────────
const summaryList    = document.getElementById('summaryList');
const summariesView  = document.getElementById('summariesView');
const graphView      = document.getElementById('graphView');
const graphCanvas    = document.getElementById('graphCanvas');
const btnSummaries   = document.getElementById('btnSummaries');
const btnGraph       = document.getElementById('btnGraph');

const drawer         = document.getElementById('drawer');
const drawerBackdrop = document.getElementById('drawerBackdrop');
const drawerTitle    = document.getElementById('drawerTitle');
const drawerSummary  = document.getElementById('drawerSummary');
const drawerGoBtn    = document.getElementById('drawerGoBtn');
const drawerClose    = document.getElementById('drawerClose');

// ── State ─────────────────────────────────────────────────────
let graphInterval      = null;
let currentDrawerUrl   = null;
let lastGraphModified  = null;  // track last_modified to skip unnecessary redraws

// ── Helpers ───────────────────────────────────────────────────
function escapeHtml(str = '') {
  return str.replace(/[&<>"']/g, c =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c])
  );
}

function truncate(str = '', max = 140) {
  return str.length > max ? str.slice(0, max) + '…' : str;
}

// ── Drawer ────────────────────────────────────────────────────
function openDrawer(info) {
  drawerTitle.textContent   = info.title || 'Untitled';
  drawerSummary.textContent = info.summary || info.raw_text || 'No summary available.';
  currentDrawerUrl          = info.url;


  drawer.classList.remove('hidden');
}

function closeDrawer() {
  drawer.classList.add('hidden');
  currentDrawerUrl = null;
}

drawerClose.addEventListener('click', closeDrawer);
drawerBackdrop.addEventListener('click', closeDrawer);

drawerGoBtn.addEventListener('click', () => {
  if (!currentDrawerUrl) return;
  chrome.tabs.query({}, tabs => {
    const target = tabs.find(t => t.url === currentDrawerUrl);
    if (target) { chrome.tabs.update(target.id, { active: true }); closeDrawer(); }
  });
});

// ── Summary cards ─────────────────────────────────────────────
function createCard(tabId, info) {
  const card = document.createElement('div');
  card.className    = 'card';
  card.dataset.tabId = tabId;

  card.innerHTML = `
    <div class="card-header">
      <div class="card-title">${escapeHtml(info.title || 'Untitled')}</div>
      <button class="card-dismiss" title="Dismiss">✕</button>
    </div>
    <div class="card-summary">${escapeHtml(truncate(info.summary || ''))}</div>
    ${info.opener_url ? '<div class="card-lineage">↳ child tab</div>' : ''}
  `;

  // Click card body → open detail drawer
  card.addEventListener('click', e => {
    if (!e.target.classList.contains('card-dismiss')) openDrawer(info);
  });

  // Dismiss → close the actual browser tab and remove from panel
  card.querySelector('.card-dismiss').addEventListener('click', async e => {
    e.stopPropagation();
    card.remove();
    try { await chrome.tabs.remove(Number(tabId)); } catch {}
    const stored = await chrome.storage.local.get('tabSense_data');
    const data   = stored.tabSense_data || {};
    delete data[tabId];
    await chrome.storage.local.set({ tabSense_data: data });
  });

  return card;
}

function renderSummaries(data) {
  summaryList.innerHTML = '';
  const entries = Object.entries(data || {});

  if (entries.length === 0) {
    summaryList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">◌</div>
        <p>Browse some pages to see summaries appear.</p>
      </div>`;
    return;
  }

  // Most recent first
  entries
    .sort((a, b) => (b[1].timestamp || 0) - (a[1].timestamp || 0))
    .forEach(([id, info]) => summaryList.appendChild(createCard(id, info)));
}

async function loadSummaries() {
  const stored = await chrome.storage.local.get('tabSense_data');
  renderSummaries(stored.tabSense_data || {});
}

// Live-update when background writes new tab data
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.tabSense_data) {
    renderSummaries(changes.tabSense_data.newValue || {});
  }
});

// ── Graph ─────────────────────────────────────────────────────
async function fetchGraph() {
  const res = await fetch(`${BACKEND_URL}/graph`);
  if (!res.ok) throw new Error(`Graph fetch failed: ${res.status}`);
  return res.json();
}

/** Returns true if backend graph has changed since last render. */
function graphHasChanged(data) {
  if (lastGraphModified === null) return true;  // first load always renders
  return data.last_modified !== lastGraphModified;
}

function renderGraph(rawData) {
  graphCanvas.innerHTML = '';

  if (!rawData?.nodes?.length) {
    graphCanvas.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">◌</div>
        <p>No graph data yet.</p>
      </div>`;
    return;
  }

  // Deep-clone so D3 simulation never mutates the original objects across re-renders
  const data   = JSON.parse(JSON.stringify(rawData));
  const width  = graphCanvas.clientWidth  || 400;
  const height = graphCanvas.clientHeight || 500;

  const svg = d3.select(graphCanvas)
    .append('svg')
    .attr('width', width)
    .attr('height', height);

  const g = svg.append('g');

  // Zoom + pan
  svg.call(d3.zoom().scaleExtent([0.15, 5]).on('zoom', e => g.attr('transform', e.transform)));

  // Arrowhead for lineage edges
  svg.append('defs').append('marker')
    .attr('id', 'arrow')
    .attr('viewBox', '0 -5 10 10')
    .attr('refX', 22).attr('refY', 0)
    .attr('markerWidth', 6).attr('markerHeight', 6)
    .attr('orient', 'auto')
    .append('path')
    .attr('d', 'M0,-5L10,0L0,5')
    .attr('fill', '#c4622d');

  // Only show meaningful edges
  const edges = data.edges.filter(e => e.relation === 'contains' || e.relation === 'opened_from');

  // Count how many entities each tab has — used to scale tab-to-tab distance
  const entityCountByTab = {};
  data.edges.forEach(e => {
    const src = e.source?.id || e.source;
    const tgt = e.target?.id || e.target;
    const srcNode = data.nodes.find(n => n.id === src);
    if (srcNode?.type === 'Tab') {
      entityCountByTab[src] = (entityCountByTab[src] || 0) + 1;
    }
  });

  const ENTITY_ORBIT = 38;   // base distance: tab → its entity nodes
  const TAB_MULTIPLIER = 2.0; // tab-to-tab distance = multiplier × entity orbit

  const simulation = d3.forceSimulation(data.nodes)
    .force('link', d3.forceLink(edges).id(d => d.id).distance(d => {
      const src = d.source?.id || d.source;
      const tgt = d.target?.id || d.target;
      if (d.relation === 'opened_from') {
        // lineage edge: space tabs apart based on their combined entity cloud sizes
        const srcCount = entityCountByTab[src] || 1;
        const tgtCount = entityCountByTab[tgt] || 1;
        return ENTITY_ORBIT * TAB_MULTIPLIER + (srcCount + tgtCount) * 2;
      }
      return ENTITY_ORBIT;  // entity orbit stays tight and consistent
    }))
    .force('charge',    d3.forceManyBody().strength(d => d.type === 'Tab' ? -180 : -30))
    .force('center',    d3.forceCenter(width / 2, height / 2))
    .force('collision', d3.forceCollide().radius(d => d.type === 'Tab' ? 20 : 12));

  const link = g.append('g')
    .selectAll('line').data(edges).enter().append('line')
    .attr('stroke',           d => d.relation === 'opened_from' ? '#c4622d' : '#9cad8a')
    .attr('stroke-width',     d => d.relation === 'opened_from' ? 2 : 1.2)
    .attr('stroke-dasharray', d => d.relation === 'semantically_related' ? '5,4' : null)
    .attr('stroke-opacity',   0.7)
    .attr('marker-end',       d => d.relation === 'opened_from' ? 'url(#arrow)' : null);

  const node = g.append('g')
    .selectAll('.node').data(data.nodes).enter().append('g')
    .attr('class', 'node')
    .style('cursor', d => d.type === 'Tab' ? 'pointer' : 'default')
    .call(d3.drag()
      .on('start', (e, d) => { if (!e.active) simulation.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag',  (e, d) => { d.fx = e.x; d.fy = e.y; })
      .on('end',   (e, d) => { if (!e.active) simulation.alphaTarget(0); d.fx = null; d.fy = null; })
    );

  node.append('circle')
    .attr('r',            d => d.type === 'Tab' ? 14 : 8)
    .attr('fill',         d => d.type === 'Tab' ? '#4a6741' : '#dde8d8')
    .attr('stroke',       d => d.type === 'Tab' ? '#2e4229' : '#9cad8a')
    .attr('stroke-width', d => d.type === 'Tab' ? 2 : 1.5);

  node.append('text')
    .text(d => truncate(d.label, d.type === 'Tab' ? 18 : 14))
    .attr('dy',           d => d.type === 'Tab' ? 28 : 20)
    .attr('text-anchor',  'middle')
    .attr('font-size',    d => d.type === 'Tab' ? '10px' : '8.5px')
    .attr('font-family',  'DM Mono, monospace')
    .attr('fill',         '#1e1c18')
    .attr('pointer-events', 'none');

  node.append('title').text(d => d.label);

  // Click a Tab node → navigate to that tab
  node.on('click', (e, d) => {
    if (d.type !== 'Tab' || !d.url) return;
    chrome.tabs.query({}, tabs => {
      const target = tabs.find(t => t.url === d.url);
      if (target) chrome.tabs.update(target.id, { active: true });
    });
  });

  simulation.on('tick', () => {
    link
      .attr('x1', d => d.source.x).attr('y1', d => d.source.y)
      .attr('x2', d => d.target.x).attr('y2', d => d.target.y);
    node.attr('transform', d => `translate(${d.x},${d.y})`);
  });
}

async function refreshGraph() {
  try {
    const data = await fetchGraph();
    if (!graphHasChanged(data)) return;  // skip redraw — nothing new
    lastGraphModified = data.last_modified;
    renderGraph(data);
  } catch {
    graphCanvas.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚠</div>
        <p>Backend not reachable.</p>
      </div>`;
  }
}

// ── Navigation ────────────────────────────────────────────────
function showSummaries() {
  summariesView.classList.remove('hidden');
  graphView.classList.add('hidden');
  btnSummaries.classList.add('active');
  btnGraph.classList.remove('active');
  if (graphInterval) { clearInterval(graphInterval); graphInterval = null; }
}

async function showGraph() {
  summariesView.classList.add('hidden');
  graphView.classList.remove('hidden');
  btnGraph.classList.add('active');
  btnSummaries.classList.remove('active');
  lastGraphModified = null;  // force a fresh render on first show
  await refreshGraph();
  graphInterval = setInterval(refreshGraph, 5000);  // poll every 5s — only redraws if changed
}

btnSummaries.addEventListener('click', showSummaries);
btnGraph.addEventListener('click', showGraph);



// ── Init ──────────────────────────────────────────────────────
loadSummaries();