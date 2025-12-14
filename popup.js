const API_URL = 'https://app.parallellives.ai/api/detect';
const SITE_URL = 'https://app.parallellives.ai/detect';

const textArea = document.getElementById('text');
const wordCountEl = document.getElementById('wordCount');
const detectBtn = document.getElementById('detectBtn');
const pasteBtn = document.getElementById('pasteBtn');
const resultEl = document.getElementById('result');
const errorEl = document.getElementById('error');

// Paste button - uses clipboard API explicitly
pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    textArea.value = text;
    const words = text.split(/\s+/).filter(w => w.length > 0);
    wordCountEl.textContent = words.length;
  } catch (err) {
    // Fallback: try execCommand
    textArea.focus();
    document.execCommand('paste');
    setTimeout(() => {
      const words = textArea.value.split(/\s+/).filter(w => w.length > 0);
      wordCountEl.textContent = words.length;
    }, 10);
  }
});

// Update word count
textArea.addEventListener('input', () => {
  const words = textArea.value.split(/\s+/).filter(w => w.length > 0);
  wordCountEl.textContent = words.length;
});

// Explicit paste handling for browsers that block clipboard in extensions
textArea.addEventListener('paste', (e) => {
  // Let default paste happen first
  setTimeout(() => {
    const words = textArea.value.split(/\s+/).filter(w => w.length > 0);
    wordCountEl.textContent = words.length;
  }, 10);
});

// Auto-trigger paste button when Cmd+V / Ctrl+V is pressed
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
    // Small delay to see if native paste worked
    setTimeout(() => {
      const words = textArea.value.split(/\s+/).filter(w => w.length > 0);
      // If textarea is still empty or unchanged, trigger paste button
      if (words.length === 0 || wordCountEl.textContent === '0') {
        pasteBtn.click();
      } else {
        wordCountEl.textContent = words.length;
      }
    }, 50);
  }
});

// Check for selected text from context menu
chrome.storage.local.get(['selectedText'], (result) => {
  if (result.selectedText) {
    textArea.value = result.selectedText;
    const words = result.selectedText.split(/\s+/).filter(w => w.length > 0);
    wordCountEl.textContent = words.length;
    // Clear storage after using
    chrome.storage.local.remove('selectedText');
    // Auto-detect
    detectAI();
  }
});

detectBtn.addEventListener('click', detectAI);

async function detectAI() {
  const text = textArea.value.trim();
  const wordCount = text.split(/\s+/).filter(w => w.length > 0).length;

  if (wordCount < 7) {
    showError('Please enter at least 7 words');
    return;
  }

  // Show loading state
  detectBtn.disabled = true;
  detectBtn.innerHTML = '<div class="spinner"></div> Analyzing...';
  resultEl.style.display = 'none';
  errorEl.style.display = 'none';

  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });

    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || 'Detection failed');
    }

    const data = await response.json();
    showResult(data);
  } catch (err) {
    showError(err.message || 'Failed to analyze text. Please try again.');
  } finally {
    detectBtn.disabled = false;
    detectBtn.innerHTML = `
      <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/>
      </svg>
      Detect AI
    `;
  }
}

function showResult(data) {
  const humanScore = 100 - data.score;
  const grade = getGrade(humanScore);
  const gradeClass = grade.toLowerCase();

  let scoreClass = 'low';
  if (humanScore >= 61) scoreClass = 'high';
  else if (humanScore >= 41) scoreClass = 'medium';

  resultEl.innerHTML = `
    <div class="result-header">
      <div class="grade ${gradeClass}">${grade}</div>
      <div class="score-info">
        <div class="score-value ${scoreClass}">${humanScore}% Human</div>
        <div class="score-label">${getScoreLabel(humanScore)}</div>
      </div>
    </div>
    <div class="progress-bar">
      <div class="progress-marker" style="left: ${humanScore}%"></div>
    </div>
    <span class="confidence ${data.confidence}">${capitalize(data.confidence)} confidence</span>
  `;
  resultEl.style.display = 'block';
}

function showError(message) {
  errorEl.textContent = message;
  errorEl.style.display = 'block';
  resultEl.style.display = 'none';
}

// Thresholds calibrated from 10k sample benchmark
function getGrade(humanScore) {
  if (humanScore >= 80) return 'A';
  if (humanScore >= 61) return 'B';
  if (humanScore >= 41) return 'C';
  if (humanScore >= 20) return 'D';
  return 'F';
}

function getScoreLabel(humanScore) {
  if (humanScore >= 80) return 'Very likely human';
  if (humanScore >= 61) return 'Likely human';
  if (humanScore >= 41) return 'Mixed or uncertain';
  if (humanScore >= 20) return 'Likely AI-generated';
  return 'Very likely AI-generated';
}

function capitalize(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

// Open full version link with text
document.getElementById('fullVersionLink').addEventListener('click', (e) => {
  e.preventDefault();
  const text = textArea.value.trim();
  let url = SITE_URL;
  if (text) {
    // Encode text as base64 to handle special characters
    const encoded = btoa(encodeURIComponent(text));
    url += `?text=${encoded}`;
  }
  chrome.tabs.create({ url });
});

// Floating popup toggle
const floatingToggle = document.getElementById('floatingToggle');

// Load saved setting
chrome.storage.local.get(['floatingEnabled'], (result) => {
  floatingToggle.checked = result.floatingEnabled !== false; // Default to true
});

// Save setting on change
floatingToggle.addEventListener('change', () => {
  chrome.storage.local.set({ floatingEnabled: floatingToggle.checked });
});
