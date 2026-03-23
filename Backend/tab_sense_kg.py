import hashlib
import time
import networkx as nx


class TabSenseKG:

    def __init__(self):
        self.graph = nx.DiGraph()
        self.last_modified = time.time()

    @staticmethod
    def _hash(text: str) -> str:
        """Short deterministic hash for node IDs."""
        return hashlib.sha1(text.encode()).hexdigest()[:12]

    def _make_tab_id(self, url: str = "", title: str = "") -> str:
        """Build a stable tab ID — prefer URL, fall back to title, never collide."""
        key = url.strip() if url and url.strip() else (title.strip() if title and title.strip() else "unknown")
        return f"tab::{self._hash(key)}"

    def _make_entity_id(self, label: str) -> str:
        """Stable entity ID based on normalised label."""
        return f"entity::{self._hash(label.lower().strip())}"

    def add_tab(self, tab: dict) -> None:
        """Add or refresh a tab node and its entity edges."""
        title = tab.get("title") or "Untitled"
        url = tab.get("url") or ""
        summary = tab.get("summary") or ""
        opener_url = tab.get("opener_url") or None
        timestamp = tab.get("timestamp") or time.time()

        tab_id = self._make_tab_id(url, title)

        # Remove stale entity edges before re-adding so no duplicates accumulate
        stale_edges = [
            (u, v) for u, v, d in self.graph.out_edges(tab_id, data=True)
            if d.get("relation") == "contains"
        ] if self.graph.has_node(tab_id) else []
        self.graph.remove_edges_from(stale_edges)

        # Upsert tab node
        self.graph.add_node(
            tab_id,
            label=title,
            type="Tab",
            url=url,
            summary=summary,
            opener_url=opener_url,
            timestamp=timestamp,
        )

        # Tab lineage edge (opener → this tab)
        if opener_url:
            opener_id = self._make_tab_id(opener_url)
            if self.graph.has_node(opener_id):
                self.graph.add_edge(opener_id, tab_id, relation="opened_from", weight=1.0)

        # Entity nodes and edges
        for ent in tab.get("entities", []):
            if not isinstance(ent, dict):
                continue
            label = ent.get("name") or ent.get("text") or ""
            if not label.strip():
                continue

            entity_id = self._make_entity_id(label)
            entity_type = ent.get("type") or "concept"

            # Always upsert entity so type stays current
            self.graph.add_node(entity_id, label=label, type="Entity", entity_type=entity_type)
            self.graph.add_edge(tab_id, entity_id, relation="contains", weight=1.0)

        self.last_modified = time.time()

    def remove_tab(self, url: str = "", title: str = "") -> bool:
        """Remove a tab node by URL (preferred) or title. Returns True if removed."""
        if not url and not title:
            return False

        tab_id = self._make_tab_id(url, title)

        if not self.graph.has_node(tab_id):
            return False

        self.graph.remove_node(tab_id)  # NetworkX auto-removes connected edges
        self._cleanup_orphans()
        self.last_modified = time.time()
        return True

    def _cleanup_orphans(self) -> None:
        """Remove entity nodes with no remaining tab connections."""
        orphans = [
            n for n, d in self.graph.nodes(data=True)
            if d.get("type") == "Entity" and self.graph.in_degree(n) == 0
        ]
        self.graph.remove_nodes_from(orphans)

    def reset(self) -> None:
        """Clear the entire graph."""
        self.graph.clear()
        self.last_modified = time.time()

    def export_json(self) -> dict:
        """Serialize graph to JSON-safe dict."""
        nodes = [{"id": n, **d} for n, d in self.graph.nodes(data=True)]
        edges = [{"source": u, "target": v, **d} for u, v, d in self.graph.edges(data=True)]
        return {
            "nodes": nodes,
            "edges": edges,
            "last_modified": self.last_modified,
        }