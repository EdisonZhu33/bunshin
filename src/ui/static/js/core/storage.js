const store = (area) => ({
  get(k) { try { return window[area].getItem(k); } catch (e) { return null; } },
  set(k, v) { try { window[area].setItem(k, v); } catch (e) { /* private mode */ } },
});
const ls = store('localStorage');
const ss = store('sessionStorage');

export { ls, ss };
