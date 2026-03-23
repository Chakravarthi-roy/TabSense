(function () {
  'use strict';

  // Guard against double-injection
  if (window.__TAB_SENSE_LOADED) return;
  window.__TAB_SENSE_LOADED = true;

  const BLOCKED_DOMAINS = [
    'mail.google.com', 'outlook.live.com', 'outlook.office.com',
    'mail.yahoo.com', 'protonmail.com',
    'accounts.google.com', 'login.microsoftonline.com',
    'bankofamerica.com', 'chase.com', 'wellsfargo.com',
    'paypal.com', 'console.groq.com', 'platform.openai.com',
    'console.anthropic.com', 'console.aws.amazon.com',
    'console.cloud.google.com',
  ];

  function isBlocked() {
    const host = window.location.hostname;
    return BLOCKED_DOMAINS.some(d => host === d || host.endsWith('.' + d));
  }

  /** Strip scripts, styles and sensitive form fields from a cloned document. */
  function sanitizeClone(doc) {
    doc.querySelectorAll('script, style, noscript, head, svg, canvas, iframe').forEach(el => el.remove());

    const sensitiveSelectors = [
      'input[type="password"]', 'input[type="email"]',
      'input[name*="password"]', 'input[name*="card"]',
      'input[name*="cvv"]', 'input[name*="ssn"]',
      'form[action*="login"]', 'form[action*="signin"]',
    ];

    sensitiveSelectors.forEach(sel => {
      try {
        doc.querySelectorAll(sel).forEach(el => {
          const container = el.closest('form') || el.parentElement;
          if (container) container.remove();
        });
      } catch {}
    });

    doc.querySelectorAll('input, textarea, select').forEach(el => el.remove());
    return doc;
  }

  /** Find the element with the most text content — best proxy for main content. */
  function getLargestTextBlock(root) {
    if (!root) return null;
    let best = null;
    let bestLen = 0;

    // Use root's ownerDocument so the walker is bound to the correct document
    const doc = root.ownerDocument || document;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);

    while (walker.nextNode()) {
      const el = walker.currentNode;
      const len = el.textContent?.length || 0;
      if (len > bestLen) { bestLen = len; best = el; }
    }
    return best;
  }

  function extractPageInfo() {
    if (isBlocked()) {
      return { title: document.title, snippet: '', url: window.location.href, blocked: true };
    }

    const clone = document.cloneNode(true);
    sanitizeClone(clone);

    // Prefer semantic content containers
    const main = clone.querySelector('main, article, [role="main"], section')
      || getLargestTextBlock(clone.body);

    const text = main?.textContent || clone.body?.textContent || '';

    return {
      title: document.title,
      snippet: text.trim(),
      url: window.location.href,
    };
  }

  // Respond to background.js extraction requests
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg === 'EXTRACT_PAGE_INFO') {
      sendResponse(extractPageInfo());
    }
    return true; // keep channel open for async
  });

  // Notify background that this page is ready — fire-and-forget
  if (!isBlocked()) {
    chrome.runtime.sendMessage({ type: 'TAB_SENSE_CONTENT_UPDATED' }).catch(() => {});
  }
})();