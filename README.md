# Tab Sense

Real-time tab summarization + knowledge graph browser extension.

## Features

- 🧠 AI-powered tab summarization (Groq / Llama 3.1)
- 🔗 Knowledge graph connecting tabs through shared entities
- 🌳 Tab lineage tracking (parent → child relationships)
- 🔒 Privacy-first: blocks sensitive sites, strips passwords/credit cards
- 📊 Interactive D3.js graph visualization
- 🌐 Cross-browser: Chrome, Brave, Edge, Firefox

## Quick Start

### 1. Backend

```bash
cd backend
pip install -r requirements.txt
uvicorn app:app --port 9000

# Without semantic links (no torch required, much lighter):
TABSENSE_SEMANTIC_LINKS=false uvicorn app:app --port 9000
```

### 2. Extension

**Prerequisites** (place in `extension/` folder):
- `Readability.js` — [Mozilla's Readability](https://github.com/nicholasgalante1997/readability/blob/master/Readability.js)
- `libs/d3.v7.min.js` — [D3.js v7](https://d3js.org/)
- `icons/icon48.png` and `icons/icon128.png` — your extension icons

**Build:**
```bash
node build.js
```

**Install:**

| Browser | Steps |
|---------|-------|
| Chrome | `chrome://extensions` → Developer mode → Load unpacked → `build/chrome/` |
| Brave | `brave://extensions` → Developer mode → Load unpacked → `build/chrome/` |
| Edge | `edge://extensions` → Developer mode → Load unpacked → `build/chrome/` |
| Firefox | `about:debugging` → This Firefox → Load Temporary Add-on → `build/firefox/manifest.json` |

### 3. Set API Key

1. Click the Tab Sense icon (or open side panel)
2. Click ⚙ Settings
3. Enter your [Groq API key](https://console.groq.com)
4. Click Save

## Architecture

```
Browser Tab
    │
    ├── content.js ─── Extracts page text (Readability.js)
    │
    ├── background.js ─── Orchestrates processing
    │       ├── summarizer.js ─── Groq API (Llama 3.1 8B)
    │       └── POST /add_tab ──→ Backend
    │
    └── popup.js ─── UI (summary cards + D3 graph)
            └── GET /graph ──→ Backend

Backend (localhost:9000)
    ├── app.py ─── FastAPI server
    ├── tab_sense_kg.py ─── NetworkX knowledge graph
    └── local_graph_store.py ─── JSON persistence
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TABSENSE_SEMANTIC_LINKS` | `true` | Enable entity similarity links |
| `TABSENSE_SIMILARITY_THRESHOLD` | `0.82` | Cosine similarity threshold |

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/ping` | Health check |
| GET | `/graph` | Full knowledge graph |
| GET | `/stats` | Graph statistics |
| POST | `/add_tab` | Add/update a tab |
| POST | `/remove_tab` | Remove a tab |
| POST | `/reset_graph` | Clear graph |