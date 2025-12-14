// const API_URL = 'https://parallellives.vercel.app/api/detect';
const API_URL = 'http://localhost:3000/api/detect'; // For local testing

// Create context menu item on install
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'detectAI',
    title: 'Check for AI with AI Detector',
    contexts: ['selection']
  });

  // Warm up the models with a dummy request
  warmUpModels();
});

// Also warm up when browser starts
chrome.runtime.onStartup.addListener(() => {
  warmUpModels();
});

// Warm up function - sends a small request to pre-load models
async function warmUpModels() {
  try {
    await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'This is a warm up request to load the AI detection models into memory for faster responses.' })
    });
    console.log('AI Detector: Models warmed up');
  } catch (e) {
    console.log('AI Detector: Warm up failed (will retry on first use)');
  }
}

// Handle context menu click
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'detectAI' && info.selectionText) {
    // Store selected text and open popup
    chrome.storage.local.set({ selectedText: info.selectionText }, () => {
      // Open the popup
      chrome.action.openPopup();
    });
  }
});
