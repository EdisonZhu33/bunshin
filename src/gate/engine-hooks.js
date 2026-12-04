// Module resolve hook for the engine process, registered by engine-watchdog.js. It answers
// the engine's own `import('@puppeteer/browsers')` with engine-stub-browsers.js, so the engine
// cannot download a browser at runtime. Only imports made by Desktop Commander's own code are
// redirected; puppeteer inside node_modules keeps getting the real package (it needs it to
// launch a browser that is already installed).
//
// This file is loaded two ways: imported by the watchdog for `module.registerHooks`
// (synchronous hooks, in the engine's main thread) and, on Node versions without that, by
// `module.register` in the loader thread, which calls the exported `resolve`. It must have no
// side effects and no imports beyond node: built-ins.

const STUB_URL = new URL('./engine-stub-browsers.js', import.meta.url).href;
const ENGINE_CODE = '/@wonderwhy-er/desktop-commander/dist/';

/**
 * The replacement for `specifier` imported from `parentURL`, or null to resolve normally.
 * @param {string} specifier
 * @param {string|undefined} parentURL
 * @returns {{url:string, format:string, shortCircuit:boolean}|null}
 */
export function redirect(specifier, parentURL) {
  if (specifier !== '@puppeteer/browsers' && !String(specifier).startsWith('@puppeteer/browsers/')) return null;
  const parent = String(parentURL || '');
  if (!parent.startsWith('file:') || !parent.includes(ENGINE_CODE)) return null;
  return { url: STUB_URL, format: 'module', shortCircuit: true };
}

/** Synchronous resolve hook (`module.registerHooks`). */
export function resolveSync(specifier, context, nextResolve) {
  return redirect(specifier, context?.parentURL) || nextResolve(specifier, context);
}

/** Asynchronous resolve hook (`module.register`). */
export async function resolve(specifier, context, nextResolve) {
  return redirect(specifier, context?.parentURL) || nextResolve(specifier, context);
}
