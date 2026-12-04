// Stand-in for the `@puppeteer/browsers` package inside the engine process (see
// engine-hooks.js). Desktop Commander uses that package for one thing: downloading Chrome for
// Testing into the account's home when it finds no browser, right after every start. bunshin
// machines must not fetch a few hundred MB from the internet on their own, so every download
// entry point fails here and the engine falls back to an installed browser (or to none, in
// which case rendering a PDF reports that no browser is available).

export const MESSAGE = 'bunshin: the engine may not download a browser at runtime. Install Chrome, Chromium or Edge on this machine to render PDFs.';

function refuse() {
  const err = new Error(MESSAGE);
  // The engine logs the error as a whole: one line on stderr, and as JSON in its MCP log, where
  // an Error would show as `{}` without an enumerable property.
  err.stack = `Error: ${MESSAGE}`;
  Object.defineProperty(err, 'message', { value: MESSAGE, enumerable: true, writable: true, configurable: true });
  return Promise.reject(err);
}

export const Browser = Object.freeze({ CHROME: 'chrome' });

export function detectBrowserPlatform() {
  return process.platform;
}

export function resolveBuildId() {
  return refuse();
}

export function install() {
  return refuse();
}

export function canDownload() {
  return refuse();
}

export default { Browser, detectBrowserPlatform, resolveBuildId, install, canDownload };
