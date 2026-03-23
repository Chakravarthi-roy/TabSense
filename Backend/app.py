from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional, List
import os
import httpx
from dotenv import load_dotenv

from tab_sense_kg import TabSenseKG
from local_graph_store import save_graph, load_graph

# Load API key from .env file — never hardcoded
load_dotenv()
GROQ_API_KEY = os.getenv("GROQ_API_KEY")
GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"
GROQ_MODEL   = "llama-3.1-8b-instant"

kg = TabSenseKG()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Load persisted graph on startup using the modern lifespan pattern."""
    data = load_graph()
    if data:
        for node in data.get("nodes", []):
            kg.graph.add_node(node["id"], **{k: v for k, v in node.items() if k != "id"})
        for edge in data.get("edges", []):
            kg.graph.add_edge(
                edge["source"], edge["target"],
                relation=edge.get("relation"),
                weight=edge.get("weight", 1.0),
            )
        # Restore saved timestamp so clients don't see a false "modified" on restart
        if "last_modified" in data:
            kg.last_modified = data["last_modified"]
        print(f"[TabSense] Loaded {len(data.get('nodes', []))} nodes, {len(data.get('edges', []))} edges")
    yield  # server runs here


app = FastAPI(title="TabSense API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Request models ---

class SummarizePayload(BaseModel):
    raw_text: str
    title: str = ""


class TabPayload(BaseModel):
    title: str
    url: str
    summary: str = ""
    raw_text: str = ""
    entities: List[dict] = []
    timestamp: Optional[float] = None
    opener_tab_id: Optional[int] = None
    opener_url: Optional[str] = None


class RemovePayload(BaseModel):
    url: Optional[str] = None
    title: Optional[str] = None


# --- Routes ---

@app.get("/ping")
def ping():
    """Health check."""
    return {"status": "ok"}


@app.post("/summarize")
async def summarize(payload: SummarizePayload):
    """Call Groq API to summarize text and extract entities. Key stays server-side."""
    if not GROQ_API_KEY or GROQ_API_KEY == "your_groq_api_key_here":
        raise HTTPException(status_code=500, detail="GROQ_API_KEY not set in .env file.")

    if not payload.raw_text or len(payload.raw_text.strip()) < 50:
        return { "summary": "No readable content found.", "entities": [] }

    prompt = f"""Analyze this webpage and return JSON only.

TITLE: {payload.title}

CONTENT:
{payload.raw_text[:2000]}

Return this exact JSON format:
{{
  "summary": "2-3 sentence summary of the main content",
  "entities": [
    {{"name": "Entity Name", "type": "type"}}
  ]
}}

Rules:
- Entities: Extract 3-5 entities that best describe what this entire webpage is about
- These entities should work like tags that define the website's core purpose and topic
- Ask yourself — if someone saw only these entities, would they understand what this page is about?
- Think topic-level not word-level, prefer specific meaningful concepts over generic words
- Do NOT extract: country names, dates, years, abbreviations, people names unless they are the main subject
- Do NOT extract words that appear once in passing
- Minimum 2, maximum 5 — quality over quantity
- Return valid JSON only, no markdown"""

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.post(
                GROQ_API_URL,
                headers={
                    "Authorization": f"Bearer {GROQ_API_KEY}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": GROQ_MODEL,
                    "messages": [
                        { "role": "system", "content": "Respond with valid JSON only. No markdown, no explanation." },
                        { "role": "user",   "content": prompt },
                    ],
                    "temperature": 0.2,
                    "max_tokens": 500,
                },
            )

        # Invalid key
        if response.status_code == 401:
            raise HTTPException(status_code=401, detail="Invalid Groq API key. Check your .env file.")

        if not response.is_success:
            raise HTTPException(status_code=502, detail=f"Groq API error: {response.status_code}")

        content = response.json()["choices"][0]["message"]["content"]
        return _parse_groq_response(content)

    except httpx.TimeoutException:
        return _text_fallback(payload.raw_text)  # degrade gracefully on timeout
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Summarization failed: {str(e)}")


def _parse_groq_response(content: str) -> dict:
    """Parse JSON from model response, tolerating markdown code fences."""
    import json, re
    try:
        return json.loads(content)
    except json.JSONDecodeError:
        match = re.search(r'\{[\s\S]*\}', content)
        if match:
            try: return json.loads(match.group())
            except: pass
    return { "summary": content[:200], "entities": [] }


def _text_fallback(raw_text: str) -> dict:
    """Best-effort summary from raw text when Groq is unavailable."""
    sentences = [s.strip() for s in raw_text.replace('\n', ' ').split('.') if len(s.strip()) > 30]
    summary = '. '.join(sentences[:2]) + '.' if sentences else raw_text[:150] + '...'
    return { "summary": summary, "entities": [] }


@app.get("/graph")
def get_graph():
    """Return the full graph as JSON."""
    return kg.export_json()


@app.post("/add_tab")
def add_tab(payload: TabPayload):
    """Add or refresh a tab in the knowledge graph."""
    try:
        kg.add_tab(payload.dict())
        save_graph(kg.export_json())
        return {"status": "ok"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to add tab: {str(e)}")


@app.post("/remove_tab")
def remove_tab(payload: RemovePayload):
    """Remove a tab from the graph by URL or title."""
    if not payload.url and not payload.title:
        raise HTTPException(status_code=400, detail="Provide url or title to remove.")
    try:
        removed = kg.remove_tab(url=payload.url or "", title=payload.title or "")
        if removed:
            save_graph(kg.export_json())
        return {"removed": removed}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to remove tab: {str(e)}")


@app.post("/reset_graph")
def reset_graph():
    """Clear all nodes and edges."""
    try:
        kg.reset()
        save_graph(kg.export_json())
        return {"status": "ok"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to reset graph: {str(e)}")