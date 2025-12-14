// Content script - runs on all pages
// Context-aware AI detection: shows tips for editable fields, score-only for read-only

const API_URL = 'https://app.parallellives.ai/api';

let popup = null;
let currentSelection = '';
let currentElement = null;
let currentRange = null; // Store the selection range for later use
let isEditable = false;
let isCode = false;
let floatingEnabled = true;
let aiProvider = 'huggingface'; // 'huggingface' or 'copyscape'
let isPinned = false; // Whether popup is pinned open
let isDragging = false;
let wasDragged = false; // Track if user manually dragged popup
let dragOffset = { x: 0, y: 0 };

// User status for Pro features
let userStatus = {
  authenticated: false,
  plan: 'free',
  canDetect: true,
  remainingToday: 10,
  userId: null
};
let lastDetectionResult = null; // Store for feedback

// Check user status on load
async function checkUserStatus() {
  try {
    const response = await fetch(`${API_URL}/detector/user`, {
      credentials: 'include'
    });
    if (response.ok) {
      userStatus = await response.json();
      // If user is Pro, allow copyscape provider
      if (userStatus.plan === 'pro') {
        aiProvider = 'copyscape';
        chrome.storage.local.set({ aiProvider: 'copyscape' });
      }
    }
  } catch (err) {
    console.log('Could not fetch user status:', err.message);
  }
}

// Track detection usage
async function trackDetection(text, score, confidence, provider) {
  try {
    await fetch(`${API_URL}/detector/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        text,
        wordCount: text.split(/\s+/).filter(w => w.length > 0).length,
        score,
        confidence,
        provider,
        siteUrl: window.location.href
      })
    });
  } catch (err) {
    console.log('Could not track detection:', err.message);
  }
}

// Check cache for existing result
async function checkCache(text) {
  try {
    const response = await fetch(`${API_URL}/detector/cache?text=${encodeURIComponent(text)}`, {
      credentials: 'include'
    });
    if (response.ok) {
      const data = await response.json();
      if (data.cached) {
        return data.result;
      }
    }
  } catch (err) {
    console.log('Cache check failed:', err.message);
  }
  return null;
}

// Store result in cache
async function cacheResult(text, result) {
  try {
    await fetch(`${API_URL}/detector/cache`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ text, result })
    });
  } catch (err) {
    console.log('Could not cache result:', err.message);
  }
}

// Submit feedback
async function submitFeedback(feedbackType, comment = null) {
  if (!lastDetectionResult) return;
  try {
    const response = await fetch(`${API_URL}/detector/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        text: currentSelection,
        feedbackType,
        originalScore: lastDetectionResult.score,
        comment
      })
    });
    if (response.ok) {
      return true;
    }
  } catch (err) {
    console.log('Could not submit feedback:', err.message);
  }
  return false;
}

// Attach feedback button handlers
function attachFeedbackHandlers(container) {
  container.querySelectorAll('.feedback-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const feedbackType = btn.dataset.type;
      const feedbackDiv = container.querySelector('.ai-detector-feedback');

      // Show loading
      feedbackDiv.innerHTML = '<span>Sending...</span>';

      const success = await submitFeedback(feedbackType);

      if (success) {
        feedbackDiv.innerHTML = '<span style="color: #22c55e;">Thanks for your feedback!</span>';
      } else {
        feedbackDiv.innerHTML = '<span style="color: #ef4444;">Failed to send</span>';
      }

      // Fade out after 2 seconds
      setTimeout(() => {
        feedbackDiv.style.opacity = '0.5';
      }, 2000);
    });
  });
}

// Initialize user status
checkUserStatus();

// Detect if text is code
function detectIfCode(text) {
  // Check if on a code-related site
  const codeHosts = ['github.com', 'gitlab.com', 'bitbucket.org', 'codepen.io', 'replit.com', 'codesandbox.io', 'stackoverflow.com'];
  if (codeHosts.some(host => window.location.hostname.includes(host))) {
    // On a code site - check for code patterns
    const codePatterns = [
      /\bfunction\s+\w+\s*\(/,
      /\bconst\s+\w+\s*=/,
      /\blet\s+\w+\s*=/,
      /\bvar\s+\w+\s*=/,
      /\bdef\s+\w+\s*\(/,
      /\bclass\s+\w+/,
      /\bimport\s+[\w{]/,
      /\breturn\s+/,
      /=>\s*[{(]/,
      /\bif\s*\([^)]+\)\s*{/,
      /\bfor\s*\([^)]+\)\s*{/,
      /console\.(log|error|warn)/,
      /print\s*\(/,
      /^\s*(\/\/|#|\/\*)/m,
    ];
    const matches = codePatterns.filter(p => p.test(text)).length;
    return matches >= 2;
  }
  return false;
}

// Load saved settings
chrome.storage.local.get(['floatingEnabled', 'aiProvider'], (result) => {
  floatingEnabled = result.floatingEnabled !== false;
  // Force huggingface - Pro (copyscape) requires subscription
  aiProvider = 'huggingface';
  // Clear any old copyscape setting
  if (result.aiProvider === 'copyscape') {
    chrome.storage.local.set({ aiProvider: 'huggingface' });
  }
});

// Listen for setting changes from popup
chrome.storage.onChanged.addListener((changes) => {
  if (changes.floatingEnabled) {
    floatingEnabled = changes.floatingEnabled.newValue;
    if (!floatingEnabled) hidePopup();
  }
  if (changes.aiProvider) {
    // Block Pro (copyscape) - requires subscription
    if (changes.aiProvider.newValue !== 'copyscape') {
      aiProvider = changes.aiProvider.newValue;
      updateProviderToggle();
    }
  }
});

// Check if we're in Google Docs
function isGoogleDocs() {
  return window.location.hostname === 'docs.google.com';
}

// Check if element is editable
function checkIfEditable(element) {
  if (!element) return false;

  // Google Docs is always editable (canvas-based)
  if (isGoogleDocs()) {
    return true;
  }

  // Direct editable elements
  if (element.matches('textarea, input[type="text"], input:not([type]), [contenteditable="true"]')) {
    return true;
  }

  // Check parent contenteditable
  if (element.closest('[contenteditable="true"]')) {
    return true;
  }

  // Check if inside a known editable container (for rich text editors)
  const editableSelectors = [
    '.ProseMirror', // Notion, Tiptap
    '.ql-editor', // Quill
    '.tox-edit-area', // TinyMCE
    '.cke_editable', // CKEditor
    '[role="textbox"]', // ARIA textbox
    '.public-DraftEditor-content', // Draft.js
    '.docs-texteventtarget-iframe', // Google Docs iframe
  ];

  for (const selector of editableSelectors) {
    if (element.closest(selector)) {
      return true;
    }
  }

  return false;
}

// Create the floating popup element
function createPopup() {
  // If popup exists but might be stale, check if it's still in DOM
  if (popup) {
    if (document.body.contains(popup)) {
      return popup;
    }
    // Popup was removed from DOM, recreate it
    popup = null;
  }

  popup = document.createElement('div');
  popup.id = 'ai-detector-popup';
  popup.innerHTML = `
    <div class="ai-detector-header" id="ai-detector-header">
      <div class="ai-detector-drag-hint">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" opacity="0.5">
          <circle cx="9" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="19" r="1"/>
          <circle cx="15" cy="5" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="19" r="1"/>
        </svg>
      </div>
      <button class="ai-detector-pin-btn" id="ai-detector-pin" title="Pin popup open">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 2v8M12 22v-4M8 12a4 4 0 018 0M5 12h14"/>
        </svg>
      </button>
    </div>
    <div class="ai-detector-content">
      <div class="ai-detector-provider-toggle">
        <button class="provider-btn active" data-provider="huggingface" title="Free AI detection">Free</button>
        <button class="provider-btn" data-provider="copyscape" title="Pro requires subscription">Pro</button>
      </div>
      <div class="ai-detector-buttons">
        <button class="ai-detector-btn ai-detector-btn-primary ai-detector-btn-full" id="ai-detector-check">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
          </svg>
          <span id="ai-detector-check-text">Check AI</span>
        </button>
        <div class="ai-detector-buttons-row" style="display: none;">
          <!-- Plagiarism disabled for Chrome extension - requires paid account on web app -->
          <!--
          <button class="ai-detector-btn ai-detector-btn-secondary" id="ai-detector-plagiarism">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>
              <path d="M12 12h4M12 16h4M8 12h.01M8 16h.01"/>
            </svg>
            Plagiarism
          </button>
          -->
          <button class="ai-detector-btn ai-detector-btn-facts" id="ai-detector-facts">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M9 12l2 2 4-4"/>
              <circle cx="12" cy="12" r="10"/>
            </svg>
            Facts
          </button>
        </div>
      </div>
      <div class="ai-detector-result" id="ai-detector-result" style="display: none;"></div>
      <div class="ai-detector-tips" id="ai-detector-tips" style="display: none;"></div>
      <div class="ai-detector-loading" id="ai-detector-loading" style="display: none;">
        <div class="ai-detector-spinner"></div>
        <span id="ai-detector-loading-text">Analyzing...</span>
      </div>
    </div>
  `;
  document.body.appendChild(popup);

  // Add click handlers (stop propagation to prevent document click from hiding popup)
  popup.querySelector('#ai-detector-check').addEventListener('click', (e) => {
    e.stopPropagation();
    if (isCode) {
      checkCode();
    } else {
      checkSelection();
    }
  });
  // Plagiarism disabled - requires paid account on web app
  // popup.querySelector('#ai-detector-plagiarism')?.addEventListener('click', (e) => {
  //   e.stopPropagation();
  //   checkPlagiarism();
  // });
  popup.querySelector('#ai-detector-facts').addEventListener('click', (e) => {
    e.stopPropagation();
    checkFacts();
  });

  // Provider toggle handlers
  popup.querySelectorAll('.provider-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const newProvider = e.currentTarget.dataset.provider;
      if (newProvider) {
        // Pro requires subscription - show message instead of switching
        if (newProvider === 'copyscape') {
          showProMessage();
          return;
        }
        aiProvider = newProvider;
        chrome.storage.local.set({ aiProvider: newProvider });
        updateProviderToggle();
      }
    });
  });

  // Pin button handler
  const pinBtn = popup.querySelector('#ai-detector-pin');
  if (pinBtn) {
    pinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePin();
    });
  }

  // Drag functionality
  const header = popup.querySelector('#ai-detector-header');
  if (header) {
    header.addEventListener('mousedown', (e) => {
      // Don't drag if clicking on the pin button
      if (e.target.closest('#ai-detector-pin')) return;

      isDragging = true;
      const rect = popup.getBoundingClientRect();
      dragOffset.x = e.clientX - rect.left;
      dragOffset.y = e.clientY - rect.top;
      popup.classList.add('dragging');
      e.preventDefault();
    });
  }

  return popup;
}

// Global mouse move handler for dragging (only added once)
document.addEventListener('mousemove', (e) => {
  if (!isDragging || !popup) return;

  let newLeft = e.clientX - dragOffset.x;
  let newTop = e.clientY - dragOffset.y;

  // Keep popup within viewport
  const popupWidth = popup.offsetWidth;
  const popupHeight = popup.offsetHeight;

  if (newLeft < 0) newLeft = 0;
  if (newTop < 0) newTop = 0;
  if (newLeft + popupWidth > window.innerWidth) newLeft = window.innerWidth - popupWidth;
  if (newTop + popupHeight > window.innerHeight) newTop = window.innerHeight - popupHeight;

  popup.style.left = newLeft + 'px';
  popup.style.top = newTop + 'px';
});

// Global mouse up handler for dragging (only added once)
document.addEventListener('mouseup', () => {
  if (isDragging && popup) {
    isDragging = false;
    wasDragged = true; // Remember user manually positioned it
    popup.classList.remove('dragging');
  }
});

// Close when clicking outside (only if not pinned) - only added once
document.addEventListener('click', (e) => {
  if (popup && !popup.contains(e.target) && !isPinned) {
    hidePopup();
  }
});

// Toggle pin state
function togglePin() {
  isPinned = !isPinned;
  updatePinState();
}

// Update pin button visual state
function updatePinState() {
  if (!popup) return;
  const pinBtn = popup.querySelector('#ai-detector-pin');
  if (pinBtn) {
    if (isPinned) {
      pinBtn.classList.add('pinned');
      pinBtn.title = 'Unpin popup';
    } else {
      pinBtn.classList.remove('pinned');
      pinBtn.title = 'Pin popup open';
    }
  }
  // Add/remove pinned class on popup itself
  if (isPinned) {
    popup.classList.add('is-pinned');
  } else {
    popup.classList.remove('is-pinned');
  }
}

function showPopup(x, yTop, yBottom) {
  const p = createPopup();
  if (!p) return;

  // If pinned or user dragged it, don't reset content or reposition
  if (isPinned || wasDragged) {
    p.style.display = 'block';
    return;
  }

  // Reset state (only when not pinned)
  const resultEl = p.querySelector('#ai-detector-result');
  const tipsEl = p.querySelector('#ai-detector-tips');
  const loadingEl = p.querySelector('#ai-detector-loading');

  if (resultEl) resultEl.style.display = 'none';
  if (tipsEl) tipsEl.style.display = 'none';
  if (loadingEl) loadingEl.style.display = 'none';
  p.classList.remove('expanded');

  // Update button text based on content type
  const checkBtn = p.querySelector('#ai-detector-check');
  const checkText = p.querySelector('#ai-detector-check-text');
  if (checkBtn && checkText) {
    if (isCode) {
      checkText.textContent = 'Check Code';
      checkBtn.classList.add('code-mode');
    } else {
      checkText.textContent = 'Check AI';
      checkBtn.classList.remove('code-mode');
    }
  }

  // Position popup BELOW the selection (not covering text)
  const popupWidth = 220;
  const popupHeight = 120; // Estimate for expanded state

  let left = x - popupWidth / 2;
  let top = yBottom + 10; // Position below selection

  // Keep in viewport horizontally
  if (left < 10) left = 10;
  if (left + popupWidth > window.innerWidth - 10) left = window.innerWidth - popupWidth - 10;

  // If not enough room below, position above
  if (top + popupHeight > window.innerHeight) {
    top = yTop - popupHeight - 10;
  }

  p.style.left = left + 'px';
  p.style.top = top + 'px';
  p.style.display = 'block';
}

function hidePopup() {
  if (popup) {
    popup.style.display = 'none';
    // Reset states when popup is hidden
    isPinned = false;
    wasDragged = false;
    updatePinState();
  }
}

function updateProviderToggle() {
  if (!popup) return;
  popup.querySelectorAll('.provider-btn').forEach(btn => {
    if (btn.dataset.provider === aiProvider) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });
}

// Show Pro subscription message
function showProMessage() {
  if (!popup) return;

  const result = popup.querySelector('#ai-detector-result');
  if (result) {
    result.innerHTML = `
      <div class="ai-detector-pro-message">
        <div class="pro-header">✨ Pro Feature</div>
        <div class="pro-text">Subscribe for Pro AI detection with higher accuracy.</div>
        <a href="https://humanproof.ai" target="_blank" class="pro-link">Get Pro →</a>
      </div>
    `;
    result.style.display = 'block';
    popup.classList.add('expanded');
  }
}

async function checkSelection() {
  if (!popup) return;

  const btn = popup.querySelector('#ai-detector-check');
  const result = popup.querySelector('#ai-detector-result');
  const tips = popup.querySelector('#ai-detector-tips');

  if (!btn || !result || !tips) return;

  // Show loading state on the button itself
  btn.disabled = true;
  btn.classList.add('loading');
  btn.innerHTML = `
    <div class="ai-detector-spinner"></div>
    <span>Scanning...</span>
  `;
  result.style.display = 'none';
  tips.style.display = 'none';

  const wordCount = currentSelection.split(/\s+/).filter(w => w.length > 0).length;
  const isShortText = wordCount < 50;

  try {
    // Check cache first
    const cached = await checkCache(currentSelection);
    if (cached) {
      const humanScore = 100 - cached.score;
      const grade = getGrade(humanScore);
      let colorClass = 'red';
      if (humanScore >= 61) colorClass = 'green';
      else if (humanScore >= 41) colorClass = 'yellow';

      lastDetectionResult = cached;
      result.innerHTML = `
        <div class="ai-detector-score ${colorClass}">
          <span class="grade">${grade}</span>
          <span class="percent">${humanScore}% Human</span>
        </div>
        <div class="ai-detector-label">${getLabel(humanScore)}</div>
        <div class="ai-detector-provider-label">Cached result</div>
        ${isShortText ? '<div class="ai-detector-warning">⚠️ Short text – results may be unreliable</div>' : ''}
        <div class="ai-detector-feedback">
          <span>Accurate?</span>
          <button class="feedback-btn" data-type="accurate" title="Yes, accurate">👍</button>
          <button class="feedback-btn" data-type="false_positive" title="False positive (it's human)">🙋</button>
          <button class="feedback-btn" data-type="false_negative" title="False negative (it's AI)">🤖</button>
        </div>
      `;
      result.style.display = 'block';
      attachFeedbackHandlers(result);
      btn.disabled = false;
      btn.classList.remove('loading');
      btn.innerHTML = `
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
        </svg>
        <span>Check AI</span>
      `;
      return;
    }

    // PHASE 1: Quick scan (instant, no API calls)
    const quickResponse = await fetch(`${API_URL}/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: currentSelection, mode: 'quick' })
    });

    if (!quickResponse.ok) throw new Error('Detection failed');

    const quickData = await quickResponse.json();
    const quickHumanScore = 100 - quickData.score;
    const quickGrade = getGrade(quickHumanScore);

    let colorClass = 'red';
    if (quickHumanScore >= 61) colorClass = 'green';
    else if (quickHumanScore >= 41) colorClass = 'yellow';

    // Show quick result immediately with "refining" indicator
    result.innerHTML = `
      <div class="ai-detector-score ${colorClass} refining">
        <span class="grade">${quickGrade}</span>
        <span class="percent">${quickHumanScore}% Human</span>
      </div>
      <div class="ai-detector-label">${getLabel(quickHumanScore)}</div>
      <div class="ai-detector-provider-label">Quick scan</div>
      <div class="ai-detector-refining">
        <div class="ai-detector-spinner"></div>
        <span>Running ML models for accuracy...</span>
      </div>
      ${isShortText ? '<div class="ai-detector-warning">⚠️ Short text – results may be unreliable</div>' : ''}
    `;
    result.style.display = 'block';

    // Update button to show deep scan in progress
    btn.innerHTML = `
      <div class="ai-detector-spinner"></div>
      <span>Analyzing...</span>
    `;

    // PHASE 2: Full ML scan (no humanize tips for free users - Pro only)
    // Always use ML models for AI detection (Copyscape is only for plagiarism)
    const fullResponse = await fetch(`${API_URL}/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: currentSelection, mode: 'full' })
    });

    // Humanize suggestions disabled for Chrome extension (Pro feature)
    // const humanizeResponse = await fetch(`${API_URL}/humanize`, {
    //   method: 'POST',
    //   headers: { 'Content-Type': 'application/json' },
    //   body: JSON.stringify({ text: currentSelection, score: quickData.score })
    // });

    // Update with full results
    if (fullResponse.ok) {
      const fullData = await fullResponse.json();
      const humanScore = 100 - fullData.score;
      const grade = getGrade(humanScore);

      colorClass = 'red';
      if (humanScore >= 61) colorClass = 'green';
      else if (humanScore >= 41) colorClass = 'yellow';

      const providerLabel = fullData.provider === 'copyscape' ? '✨ Copyscape' : 'ML Models';
      const costLabel = fullData.cost ? ` • $${fullData.cost.toFixed(2)}` : '';

      // Store result for feedback and caching
      lastDetectionResult = fullData;

      // Track and cache in background
      trackDetection(currentSelection, fullData.score, fullData.confidence, fullData.provider || 'huggingface');
      cacheResult(currentSelection, { score: fullData.score, confidence: fullData.confidence, provider: fullData.provider });

      result.innerHTML = `
        <div class="ai-detector-score ${colorClass}">
          <span class="grade">${grade}</span>
          <span class="percent">${humanScore}% Human</span>
        </div>
        <div class="ai-detector-label">${getLabel(humanScore)}</div>
        <div class="ai-detector-provider-label">${providerLabel}${costLabel}</div>
        ${isShortText ? '<div class="ai-detector-warning">⚠️ Short text – results may be unreliable</div>' : ''}
        <div class="ai-detector-feedback">
          <span>Accurate?</span>
          <button class="feedback-btn" data-type="accurate" title="Yes, accurate">👍</button>
          <button class="feedback-btn" data-type="false_positive" title="False positive (it's human)">🙋</button>
          <button class="feedback-btn" data-type="false_negative" title="False negative (it's AI)">🤖</button>
        </div>
      `;
      attachFeedbackHandlers(result);
    }

    // Humanize tips disabled for Chrome extension (Pro feature)
    // Show upgrade prompt instead of tips
    const freshTips = popup?.querySelector('#ai-detector-tips');
    if (freshTips) {
      freshTips.innerHTML = `
        <div class="ai-detector-upgrade-prompt">
          <span>✨ <a href="https://humanproof.ai" target="_blank" style="color: #6366f1; text-decoration: none;">Upgrade to Pro</a> for humanization tips</span>
        </div>
      `;
      freshTips.style.display = 'block';
    }

  } catch (err) {
    result.innerHTML = `<div class="ai-detector-error">Error: ${err.message}</div>`;
    result.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.classList.remove('loading');
    btn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
      </svg>
      Check again
    `;
  }
}

// Check for plagiarism - DISABLED (requires paid account on web app)
/*
async function checkPlagiarism() {
  const btn = popup.querySelector('#ai-detector-plagiarism');
  const result = popup.querySelector('#ai-detector-result');
  const tips = popup.querySelector('#ai-detector-tips');

  btn.disabled = true;
  btn.innerHTML = `<div class="ai-detector-spinner"></div> Checking...`;
  result.style.display = 'none';
  tips.style.display = 'none';

  try {
    const response = await fetch(`${API_URL}/plagiarism`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: currentSelection })
    });

    if (!response.ok) throw new Error('Plagiarism check failed');

    const data = await response.json();

    if (data.demo) {
      result.innerHTML = `
        <div class="ai-detector-plagiarism-result">
          <div class="plagiarism-header">🔒 Premium Feature</div>
          <div class="plagiarism-message">Plagiarism check requires a Pro subscription.</div>
        </div>
      `;
    } else if (data.isPlagiarized) {
      result.innerHTML = `
        <div class="ai-detector-plagiarism-result plagiarized">
          <div class="plagiarism-score">${data.percentOriginal}% Original</div>
          <div class="plagiarism-matches">${data.totalMatches} source(s) found</div>
          ${data.matches.slice(0, 3).map(m => `
            <div class="plagiarism-match">
              <a href="${m.url}" target="_blank">${m.title || m.url}</a>
              <span class="match-percent">${m.percentMatched}% match</span>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      result.innerHTML = `
        <div class="ai-detector-plagiarism-result original">
          <div class="plagiarism-score">✓ 100% Original</div>
          <div class="plagiarism-message">No matching sources found.</div>
        </div>
      `;
    }
    result.style.display = 'block';
    popup.classList.add('expanded');

  } catch (err) {
    result.innerHTML = `<div class="ai-detector-error">Error: ${err.message}</div>`;
    result.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>
        <path d="M12 12h4M12 16h4M8 12h.01M8 16h.01"/>
      </svg>
      Plagiarism
    `;
  }
}
*/

// Check code for AI patterns
async function checkCode() {
  const btn = popup.querySelector('#ai-detector-check');
  const result = popup.querySelector('#ai-detector-result');
  const tips = popup.querySelector('#ai-detector-tips');

  btn.disabled = true;
  btn.classList.add('loading');
  btn.innerHTML = `<div class="ai-detector-spinner"></div> Analyzing code...`;
  result.style.display = 'none';
  tips.style.display = 'none';

  try {
    const response = await fetch(`${API_URL}/detect-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: currentSelection })
    });

    if (!response.ok) throw new Error('Code analysis failed');

    const data = await response.json();
    const humanScore = 100 - data.score;
    const grade = getGrade(humanScore);

    let colorClass = 'red';
    if (humanScore >= 61) colorClass = 'green';
    else if (humanScore >= 41) colorClass = 'yellow';

    result.innerHTML = `
      <div class="ai-detector-score ${colorClass}">
        <span class="grade">${grade}</span>
        <span class="percent">${humanScore}% Human</span>
      </div>
      <div class="ai-detector-label">${data.language.toUpperCase()} • ${data.lineCount} lines</div>
      <div class="ai-detector-confidence">${data.confidence} confidence</div>
    `;
    result.style.display = 'block';

    // Show code patterns
    if (data.patterns && data.patterns.length > 0) {
      let patternsHtml = '<div class="ai-tips-header">Code Patterns Detected:</div>';
      patternsHtml += '<div class="ai-tips-list">';
      data.patterns.forEach(pattern => {
        patternsHtml += `
          <div class="ai-tip-item ${pattern.isAIIndicator ? 'phrase' : 'filler'}">
            <div class="ai-tip-content">
              <strong>${pattern.pattern}</strong>
              <p style="margin:4px 0 0;font-size:11px;opacity:0.8">${pattern.description}</p>
            </div>
          </div>
        `;
      });
      patternsHtml += '</div>';

      if (data.suggestions && data.suggestions.length > 0) {
        patternsHtml += '<div class="ai-tips-overall">' + data.suggestions.join(' ') + '</div>';
      }

      tips.innerHTML = patternsHtml;
      tips.style.display = 'block';
      popup.classList.add('expanded');
    }

  } catch (err) {
    result.innerHTML = `<div class="ai-detector-error">Error: ${err.message}</div>`;
    result.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.classList.remove('loading');
    btn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
      </svg>
      Check Code
    `;
  }
}

// Check facts in the text
async function checkFacts() {
  const btn = popup.querySelector('#ai-detector-facts');
  const result = popup.querySelector('#ai-detector-result');
  const tips = popup.querySelector('#ai-detector-tips');

  btn.disabled = true;
  btn.innerHTML = `<div class="ai-detector-spinner"></div> Checking...`;
  result.style.display = 'none';
  tips.style.display = 'none';

  try {
    const response = await fetch(`${API_URL}/fact-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: currentSelection })
    });

    if (!response.ok) throw new Error('Fact-check failed');

    const data = await response.json();

    if (data.demo) {
      result.innerHTML = `
        <div class="ai-detector-fact-result">
          <div class="fact-header">🔒 Premium Feature</div>
          <div class="fact-message">Fact-checking requires a Pro subscription.</div>
        </div>
      `;
    } else if (data.claims.length === 0) {
      result.innerHTML = `
        <div class="ai-detector-fact-result verified">
          <div class="fact-score">✓ No Claims</div>
          <div class="fact-message">No verifiable factual claims found in the text.</div>
        </div>
      `;
    } else {
      let reliabilityClass = 'red';
      if (data.overallReliability >= 70) reliabilityClass = 'green';
      else if (data.overallReliability >= 40) reliabilityClass = 'yellow';

      result.innerHTML = `
        <div class="ai-detector-fact-result">
          <div class="fact-score ${reliabilityClass}">${data.overallReliability}% Reliable</div>
          <div class="fact-stats">${data.verifiedCount} verified • ${data.falseCount} false • ${data.totalClaims} total claims</div>
        </div>
      `;
      result.style.display = 'block';

      // Show individual claims
      if (data.claims.length > 0) {
        let claimsHtml = '<div class="ai-tips-header">Fact Check Results:</div>';
        claimsHtml += '<div class="ai-tips-list">';

        data.claims.forEach(claim => {
          let verdictIcon = '❓';
          let verdictClass = 'unverified';
          if (claim.verdict === 'true') { verdictIcon = '✓'; verdictClass = 'verified'; }
          else if (claim.verdict === 'false') { verdictIcon = '✗'; verdictClass = 'false'; }
          else if (claim.verdict === 'partially-true') { verdictIcon = '~'; verdictClass = 'partial'; }

          claimsHtml += `
            <div class="ai-tip-item fact-claim ${verdictClass}">
              <div class="fact-verdict">${verdictIcon} ${claim.verdict.toUpperCase()}</div>
              <div class="fact-claim-text">"${escapeHtml(claim.claim.substring(0, 100))}${claim.claim.length > 100 ? '...' : ''}"</div>
              <div class="fact-explanation">${escapeHtml(claim.explanation)}</div>
              ${claim.sources && claim.sources.length > 0 ? `
                <div class="fact-sources">
                  ${claim.sources.slice(0, 2).map(s => `<a href="${s}" target="_blank">${new URL(s).hostname}</a>`).join(' ')}
                </div>
              ` : ''}
            </div>
          `;
        });

        claimsHtml += '</div>';
        tips.innerHTML = claimsHtml;
        tips.style.display = 'block';
        popup.classList.add('expanded');
      }
    }
    result.style.display = 'block';
    popup.classList.add('expanded');

  } catch (err) {
    result.innerHTML = `<div class="ai-detector-error">Error: ${err.message}</div>`;
    result.style.display = 'block';
  } finally {
    btn.disabled = false;
    btn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M9 12l2 2 4-4"/>
        <circle cx="12" cy="12" r="10"/>
      </svg>
      Facts
    `;
  }
}

function renderTips(tipsData, container, canApply = true) {
  const inGoogleDocs = isGoogleDocs();
  const isPro = aiProvider === 'copyscape'; // Pro mode

  // Add "Fix All" button at the top if Pro, there are suggestions, and we can apply
  let html = '';
  if (isPro && canApply && !inGoogleDocs && tipsData.suggestions && tipsData.suggestions.length > 0) {
    html += `
      <button class="ai-detector-btn ai-detector-btn-fixall" id="ai-detector-fixall">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
        </svg>
        <span>HumanProof</span>
      </button>
    `;
  } else if (!isPro && canApply && !inGoogleDocs && tipsData.suggestions && tipsData.suggestions.length > 0) {
    // Show upgrade prompt for Free users
    html += `
      <div class="ai-detector-upgrade-prompt">
        <span>🔒 Upgrade to Pro for HumanProof</span>
      </div>
    `;
  }

  html += '<div class="ai-tips-header">Suggestions to sound more human:</div>';
  html += '<div class="ai-tips-list">';

  tipsData.suggestions.slice(0, 5).forEach((suggestion, index) => {
    const isManualFix = suggestion.type === 'phrase' || suggestion.suggestion === '[rewrite in your voice]';
    const showApplyBtn = canApply && !isManualFix && !inGoogleDocs;
    const showCopyBtn = canApply && !isManualFix && inGoogleDocs;

    html += `
      <div class="ai-tip-item ${suggestion.type}">
        <div class="ai-tip-content">
          <span class="ai-tip-original">"${escapeHtml(suggestion.original.substring(0, 40))}${suggestion.original.length > 40 ? '...' : ''}"</span>
          <span class="ai-tip-arrow">→</span>
          <span class="ai-tip-suggestion">${!isManualFix ? escapeHtml(suggestion.suggestion) : 'Rewrite yourself'}</span>
        </div>
        ${showApplyBtn ? `<button class="ai-tip-apply" data-index="${index}" data-original="${escapeHtml(suggestion.original)}" data-replacement="${escapeHtml(suggestion.suggestion)}">Apply</button>` : ''}
        ${showCopyBtn ? `<button class="ai-tip-copy" data-replacement="${escapeHtml(suggestion.suggestion)}">Copy</button>` : ''}
      </div>
    `;
  });

  html += '</div>';

  if (tipsData.overallTips && tipsData.overallTips.length > 0) {
    html += `<div class="ai-tips-overall">${escapeHtml(tipsData.overallTips[0])}</div>`;
  }

  if (!canApply) {
    html += '<div class="ai-tips-readonly">📋 Copy text to an editor to apply these changes</div>';
  }

  if (inGoogleDocs) {
    html += '<div class="ai-tips-gdocs">💡 Use Ctrl+H (Find & Replace) in Google Docs to apply changes</div>';
  }

  container.innerHTML = html;

  // Add click handlers for Apply buttons (regular editors)
  if (canApply && !inGoogleDocs) {
    container.querySelectorAll('.ai-tip-apply').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const original = e.target.dataset.original;
        const replacement = e.target.dataset.replacement;
        applyReplacement(original, replacement, e.target);
      });
    });

    // Add click handler for Fix All button
    const fixAllBtn = container.querySelector('#ai-detector-fixall');
    if (fixAllBtn) {
      fixAllBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        rewriteAll(fixAllBtn);
      });
    }
  }

  // Add click handlers for Copy buttons (Google Docs)
  if (inGoogleDocs) {
    container.querySelectorAll('.ai-tip-copy').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const replacement = e.target.dataset.replacement;
        try {
          await navigator.clipboard.writeText(replacement);
          e.target.textContent = '✓';
          e.target.classList.add('applied');
          setTimeout(() => {
            e.target.textContent = 'Copy';
            e.target.classList.remove('applied');
          }, 2000);
        } catch (err) {
          e.target.textContent = '✗';
        }
      });
    });
  }
}

function applyReplacement(original, replacement, button) {
  if (!currentElement) {
    button.textContent = '✗';
    return;
  }

  try {
    // Handle different element types
    if (currentElement.matches && currentElement.matches('textarea, input')) {
      const currentValue = currentElement.value;
      // Case-insensitive replace
      const regex = new RegExp(escapeRegex(original), 'gi');
      const newValue = currentValue.replace(regex, replacement);
      if (newValue !== currentValue) {
        currentElement.value = newValue;
        currentElement.dispatchEvent(new Event('input', { bubbles: true }));
        button.textContent = '✓';
        button.disabled = true;
        button.classList.add('applied');
      } else {
        button.textContent = '✗';
      }
    } else if (currentElement.isContentEditable || currentElement.closest?.('[contenteditable="true"]')) {
      // For contenteditable, walk through text nodes
      const editableEl = currentElement.closest?.('[contenteditable="true"]') || currentElement;
      const replaced = replaceInTextNodes(editableEl, original, replacement);
      if (replaced) {
        // Trigger input event for frameworks that listen
        editableEl.dispatchEvent(new Event('input', { bubbles: true }));
        button.textContent = '✓';
        button.disabled = true;
        button.classList.add('applied');
      } else {
        button.textContent = '✗';
      }
    } else {
      button.textContent = '✗';
    }
  } catch (err) {
    console.error('Failed to apply replacement:', err);
    button.textContent = '✗';
  }
}

// Helper to escape regex special characters
function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Rewrite all selected text using Claude API
async function rewriteAll(button) {
  if (!currentElement || !currentSelection) {
    button.innerHTML = '<span>✗ No text selected</span>';
    setTimeout(() => {
      button.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
        </svg>
        <span>HumanProof</span>
      `;
    }, 2000);
    return;
  }

  // Show loading state
  button.disabled = true;
  button.innerHTML = `
    <div class="ai-detector-spinner"></div>
    <span>Rewriting...</span>
  `;

  try {
    const response = await fetch(`${API_URL}/rewrite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: currentSelection })
    });

    if (!response.ok) {
      throw new Error('Rewrite failed');
    }

    const data = await response.json();

    if (data.rewritten) {
      // Replace the entire selected text with rewritten version
      const success = replaceFullSelection(data.rewritten);

      if (success) {
        button.innerHTML = `
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
          <span>Fixed!</span>
        `;
        button.classList.add('applied');

        // Update current selection to the new text
        currentSelection = data.rewritten;

        // Hide the tips/suggestions since they've all been applied
        const tipsEl = popup?.querySelector('#ai-detector-tips');
        if (tipsEl) {
          tipsEl.style.display = 'none';
        }
      } else {
        throw new Error('Could not apply changes');
      }
    } else {
      throw new Error('No rewritten text returned');
    }
  } catch (err) {
    console.error('Rewrite error:', err);
    button.innerHTML = `<span>✗ ${err.message}</span>`;
    setTimeout(() => {
      button.disabled = false;
      button.classList.remove('applied');
      button.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 20h9"/>
          <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/>
        </svg>
        <span>HumanProof</span>
      `;
    }, 2000);
  }
}

// Replace the full selected text with new content
function replaceFullSelection(newText) {
  if (!currentElement) return false;

  try {
    // For textarea/input
    if (currentElement.matches && currentElement.matches('textarea, input')) {
      // For textarea, we need to find and replace the original text
      const value = currentElement.value;
      const index = value.indexOf(currentSelection);
      if (index !== -1) {
        currentElement.focus();
        currentElement.setSelectionRange(index, index + currentSelection.length);
        document.execCommand('insertText', false, newText);
        currentElement.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      return false;
    }

    // For contenteditable (including React editors)
    const editableEl = currentElement.closest?.('[contenteditable="true"]') || currentElement;
    if (editableEl.isContentEditable || editableEl.getAttribute('contenteditable') === 'true') {
      // Restore the saved selection range
      if (currentRange) {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(currentRange);
      }

      // Focus the element first
      editableEl.focus();

      // Use execCommand to replace (works with React state)
      document.execCommand('insertText', false, newText);

      return true;
    }

    return false;
  } catch (err) {
    console.error('Replace full selection failed:', err);
    return false;
  }
}

// Walk through text nodes and replace text using execCommand (works with React editors like Twitter)
function replaceInTextNodes(element, original, replacement) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, null, false);
  const regex = new RegExp(escapeRegex(original), 'i'); // Case insensitive, first match only
  let replaced = false;

  let node;
  while (node = walker.nextNode()) {
    const match = node.textContent.match(regex);
    if (match) {
      // Found the text - use Selection + execCommand to replace it properly
      const range = document.createRange();
      const startOffset = match.index;
      const endOffset = startOffset + match[0].length;

      try {
        range.setStart(node, startOffset);
        range.setEnd(node, endOffset);

        // Select the range
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);

        // Use execCommand to replace (triggers proper React state updates)
        element.focus();
        document.execCommand('insertText', false, replacement);

        replaced = true;
        break; // Only replace first occurrence
      } catch (e) {
        console.error('Range replacement failed:', e);
        // Fallback: direct text modification
        node.textContent = node.textContent.replace(regex, replacement);
        replaced = true;
        break;
      }
    }
  }

  return replaced;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Thresholds calibrated from 10k sample benchmark
function getGrade(score) {
  if (score >= 80) return 'A';
  if (score >= 61) return 'B';
  if (score >= 41) return 'C';
  if (score >= 20) return 'D';
  return 'F';
}

function getLabel(score) {
  if (score >= 61) return 'Likely human';
  if (score >= 41) return 'Uncertain';
  return 'Likely AI';
}

// Handle text selection (shared logic for mouse and keyboard)
function handleSelection() {
  if (!floatingEnabled) return;

  const selection = window.getSelection();
  const text = selection.toString().trim();

  // Need at least 7 words
  const wordCount = text.split(/\s+/).filter(w => w.length > 0).length;

  if (wordCount >= 7 || (text.split('\n').length >= 3)) {
    currentSelection = text;

    // Get the element where selection started
    const anchorNode = selection.anchorNode;
    currentElement = anchorNode?.nodeType === Node.TEXT_NODE ? anchorNode.parentElement : anchorNode;

    // Check if it's editable
    isEditable = checkIfEditable(currentElement);

    // Check if it's code
    isCode = detectIfCode(text);

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    // Store the range for later use (e.g., Fix All button)
    currentRange = range.cloneRange();

    // Position popup below selection (pass both top and bottom for fallback positioning)
    showPopup(
      rect.left + rect.width / 2 + window.scrollX,
      rect.top + window.scrollY,
      rect.bottom + window.scrollY
    );
  } else if (!isPinned) {
    // Only hide if not pinned
    hidePopup();
  }
}

// Listen for mouse text selection
document.addEventListener('mouseup', (e) => {
  // Don't trigger if clicking inside the popup (would clear selection and hide)
  if (popup && popup.contains(e.target)) return;
  setTimeout(handleSelection, 10);
});

// Listen for selection changes (covers keyboard selection like Cmd+A, Shift+arrows, etc.)
let selectionTimeout = null;
let ignoreSelectionChange = false;

document.addEventListener('selectionchange', () => {
  // Don't trigger if we're ignoring (e.g., during popup interaction)
  if (ignoreSelectionChange) return;

  // Debounce to avoid rapid firing
  clearTimeout(selectionTimeout);
  selectionTimeout = setTimeout(handleSelection, 100);
});

// Ignore selection changes while interacting with popup
document.addEventListener('mousedown', (e) => {
  if (popup && popup.contains(e.target)) {
    ignoreSelectionChange = true;
    // Re-enable after a short delay
    setTimeout(() => { ignoreSelectionChange = false; }, 500);
  }
});

// Listen for messages from background script
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'getSelectedText') {
    const selectedText = window.getSelection().toString();
    sendResponse({ text: selectedText });
  }
});
