// Unique visitor counts. A visitor is a random id made up by this browser.
(() => {
  const API = 'https://www.yashdingar.in/api/visitors/speed-combine';
  const KEY = 'speed-combine-visitor';
  let id;
  try {
    id = localStorage.getItem(KEY);
    if (!id) localStorage.setItem(KEY, (id = crypto.randomUUID()));
  } catch {
    return; // Storage is blocked, and without it every page load would look like a new person.
  }
  const format = new Intl.NumberFormat('en-IN');

  async function ping() {
    if (document.visibilityState !== 'visible') return;
    try {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) return;
      const stats = await res.json();
      for (const el of document.querySelectorAll('[data-v]')) {
        const value = stats[el.dataset.v];
        if (typeof value === 'number') el.textContent = format.format(value);
      }
    } catch {
      // Offline or blocked: the dashes stay.
    }
  }
  ping();
  setInterval(ping, 45_000);
  document.addEventListener('visibilitychange', ping);
})();
