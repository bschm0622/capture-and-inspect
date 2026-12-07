// Toolbar popup: opening it starts the full-page capture of the current tab
// and shows its progress, streamed from the service worker. (Opening the
// popup is the click that grants activeTab for the tab.)

const $ = (id) => document.getElementById(id);

function setBar(fraction, indeterminate) {
  const track = $('track');
  if (indeterminate) {
    track.classList.add('indet');
    $('pct').textContent = '';
  } else {
    track.classList.remove('indet');
    $('fill').style.width = Math.max(6, Math.round(fraction * 100)) + '%';
    $('pct').textContent = Math.round(fraction * 100) + '%';
  }
}

function render(msg) {
  switch (msg.phase) {
    case 'prepare':
      $('sub').textContent = 'Loading the whole page…';
      setBar(0, true);
      break;
    case 'tile':
      $('sub').textContent = `Section ${msg.index + 1} of ${msg.total}`;
      setBar((msg.index + 1) / msg.total, false);
      break;
    case 'encode':
      $('sub').textContent = 'Saving the image…';
      setBar(msg.fraction, false);
      break;
    case 'done':
      $('ico').classList.add('done');
      $('title').textContent = 'Done';
      $('sub').textContent = 'Opening the editor…';
      $('pct').classList.add('done');
      $('fill').classList.add('done');
      $('foot').textContent = 'Saved as ' + (msg.filename || 'screenshot.png');
      setBar(1, false);
      break;
    case 'error':
      $('ico').classList.add('err');
      $('title').textContent = "Couldn't capture";
      $('sub').textContent = msg.error || 'Something went wrong.';
      $('fill').classList.add('err');
      $('foot').textContent = 'Try a normal web page and reload it first.';
      setBar(1, false);
      break;
  }
}

// Listen before starting so we don't miss the first update.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'capture-progress') render(msg);
});

function activeTab() {
  return new Promise((resolve) =>
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => resolve(tab)));
}

(async () => {
  const tab = await activeTab();
  setBar(0, true);
  chrome.runtime.sendMessage({ type: 'startCapture', tabId: tab && tab.id }, (resp) => {
    void chrome.runtime.lastError;
    if (resp && resp.error === 'A capture is already running.') {
      // (The popup was closed and opened again mid-capture: its progress
      // messages keep coming, so only say so if none does.)
      $('sub').textContent = 'Still capturing…';
    } else if (resp && resp.error === 'not-capturable') {
      render({ phase: 'error', error: "This page can't be captured (try a normal http/https page)." });
    }
  });
})();
