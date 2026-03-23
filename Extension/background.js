const BACKEND_URL = 'http://localhost:9000';  // single source of truth
const SUMMARY_LIMIT = 2000;
const MIN_TEXT_LENGTH = 80;

/**
 * In-memory maps for this SW session.
 * On SW restart these reset — lineage for pre-existing tabs is lost by design
 * (MV3 service workers are ephemeral; persisting this would require storage churn).
 */
const tabUrls    = new Map();  // tabId → url
const tabLineage = new Map();  // tabId → openerTabId

function cleanText(text) {
  if (!text) return '';
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** POST to backend — non-blocking, logs warning on failure. */
async function sendToBackend(endpoint, payload) {
  try {
    const res = await fetch(`${BACKEND_URL}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) console.warn(`[TabSense] ${endpoint} returned ${res.status}`);
  } catch (err) {
    console.warn(`[TabSense] ${endpoint} unreachable:`, err.message);
  }
}

/**
 * Ask the backend to summarize and extract entities.
 * Groq API key never touches the browser — all handled server-side.
 */
async function summarizeAndExtract(rawText, title) {
  try {
    const res = await fetch(`${BACKEND_URL}/summarize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw_text: rawText, title }),
    });
    if (!res.ok) {
      console.warn(`[TabSense] /summarize returned ${res.status}`);
      return { summary: '', entities: [] };  // degrade gracefully
    }
    return await res.json();
  } catch (err) {
    console.warn('[TabSense] /summarize unreachable:', err.message);
    return { summary: '', entities: [] };
  }
}

/** Remove previous data for a tab when its URL changes. */
async function evictTab(tabId, oldUrl) {
  if (!oldUrl) return;

  // Remove from local storage
  const stored = await chrome.storage.local.get('tabSense_data');
  const data = stored.tabSense_data || {};
  if (data[tabId]) {
    delete data[tabId];
    await chrome.storage.local.set({ tabSense_data: data });
  }

  await sendToBackend('/remove_tab', { url: oldUrl });
}

/**
 * Core processing pipeline for a single tab.
 * forceProcess=true bypasses the already-processed cache check.
 */
async function processTab(tabId, forceProcess = false) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.url?.startsWith('http')) return false;

    const currentUrl  = tab.url;
    const previousUrl = tabUrls.get(tabId);

    // URL changed — remove old data first
    if (previousUrl && previousUrl !== currentUrl) {
      await evictTab(tabId, previousUrl);
    }

    // Skip if already processed and not forced
    if (!forceProcess && previousUrl === currentUrl) {
      const stored = await chrome.storage.local.get('tabSense_data');
      if (stored.tabSense_data?.[tabId]) return true;
    }

    tabUrls.set(tabId, currentUrl);

    // Request page text from content script
    let resp;
    try {
      resp = await chrome.tabs.sendMessage(tabId, 'EXTRACT_PAGE_INFO');
    } catch {
      // Content script not ready — inject it and retry once
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        await new Promise(r => setTimeout(r, 600));
        resp = await chrome.tabs.sendMessage(tabId, 'EXTRACT_PAGE_INFO');
      } catch {
        return false;
      }
    }

    if (!resp?.snippet) return false;

    const cleanedText = cleanText(resp.snippet);
    if (cleanedText.length < MIN_TEXT_LENGTH) return false;

    const truncated = cleanedText.slice(0, SUMMARY_LIMIT);

    // Summarize via backend — key never leaves the server
    const aiResult = await summarizeAndExtract(truncated, resp.title || '');

    // Resolve opener info for lineage
    const openerTabId = tabLineage.get(tabId) || null;
    const openerUrl   = openerTabId ? tabUrls.get(openerTabId) || null : null;

    const tabPayload = {
      title:        resp.title || 'Untitled',
      url:          resp.url || currentUrl,
      summary:      aiResult.summary || '',
      raw_text:     truncated,
      entities:     aiResult.entities || [],
      timestamp:    Date.now(),
      opener_tab_id: openerTabId,
      opener_url:   openerUrl,
    };

    // Persist to local storage for panel to read
    const stored = await chrome.storage.local.get('tabSense_data');
    const data   = stored.tabSense_data || {};
    data[tabId]  = tabPayload;
    await chrome.storage.local.set({ tabSense_data: data });

    // Send to backend graph
    await sendToBackend('/add_tab', tabPayload);
    console.log(`[TabSense] ✅ Processed tab ${tabId}: ${resp.title}`);
    return true;

  } catch (err) {
    console.warn(`[TabSense] processTab(${tabId}) failed:`, err.message);
    return false;
  }
}

// --- Chrome event listeners ---

// Open the side panel when the toolbar icon is clicked
chrome.action.onClicked.addListener((tab) => {
  chrome.sidePanel.open({ tabId: tab.id });
});

// Only record lineage when a new tab is opened by an actual link click
// webNavigation.onCreatedNavigationTarget fires only for real link-initiated tabs
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  tabLineage.set(details.tabId, details.sourceTabId);  // sourceTabId = tab where link was clicked
});

// Process tab when navigation completes
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url?.startsWith('http')) {
    processTab(tabId);
  }
});

// Process when user switches to a tab
chrome.tabs.onActivated.addListener(({ tabId }) => {
  processTab(tabId);
});

// Clean up when a tab is closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const oldUrl = tabUrls.get(tabId);
  tabUrls.delete(tabId);
  tabLineage.delete(tabId);

  // Use stored payload URL as the most reliable source
  const stored = await chrome.storage.local.get('tabSense_data');
  const data   = stored.tabSense_data || {};
  const urlToRemove = data[tabId]?.url || oldUrl;

  if (urlToRemove) {
    await sendToBackend('/remove_tab', { url: urlToRemove });
  }

  delete data[tabId];
  await chrome.storage.local.set({ tabSense_data: data });
});

// Handle messages from content scripts and popup
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'TAB_SENSE_CONTENT_UPDATED' && sender.tab?.id) {
    processTab(sender.tab.id, true);
  }
  if (msg?.type === 'TAB_SENSE_FORCE_PROCESS' && msg.tabId) {
    processTab(msg.tabId, true);
  }
});