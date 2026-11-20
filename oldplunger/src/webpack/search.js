/*
  Code from Cordwood, I think these are for on-demand searching that Vencord also have, Cordwood is simple so we use here,
  might want to impelment the ones from Vencord as well:

  - findBulk
  - findModuleId
  - findModuleFactory
  - findLazy
  - findByPropsLazy
  - findComponentByCodeLazy
  - findExportedComponentLazy

  And probably many more from https://github.com/Vendicated/Vencord/blob/main/src/webpack/webpack.ts

  Reminder: find* only access modules currently loaded into the cache. Use waitFor for ones that aren't yet.
*/

import { getRequire } from './require.js';

// Returns the matching export (default first), or undefined. Filters can throw on weird exports, so guard them.
function matchExports(exports, filter) {
  if (!exports) return;
  try {
    if (exports.default && exports.__esModule && filter(exports.default)) return exports.default;
    if (filter(exports)) return exports;
  } catch {}
}

const filterModules =
  (modules, single = false) =>
  (filter) => {
    const foundModules = [];

    for (const mod in modules) {
      if (modules.hasOwnProperty(mod)) {
        const found = matchExports(modules[mod].exports, filter);
        if (found === undefined) continue;
        if (single) return found;
        foundModules.push(found);
      }
    }
    if (!single) return foundModules;
  };

const getModules = () => getRequire()?.c ?? {};

export const find = (filter) => filterModules(getModules(), true)(filter);
export const findAll = (filter) => filterModules(getModules())(filter);

const fnSource = (fn) => {
  try {
    return Function.prototype.toString.call(fn);
  } catch {
    return '';
  }
};

export const propsFilter = (props) => (m) => props.every((p) => m[p] !== undefined);
export const dNameFilter = (name, defaultExp) => defaultExp ? (m) => m.displayName === name : (m) => m?.default?.displayName === name;

// Matches functions/classes whose source (or prototype.render source, for class & createClass components) contains every string.
export const codeFilter = (codes) => (m) => {
  if (typeof m !== 'function') return false;
  const src =
    fnSource(m) + (typeof m.prototype?.render === 'function' ? fnSource(m.prototype.render) : '');
  return codes.every((c) => src.includes(c));
};

export const findByProps = (...props) => find(propsFilter(props));
export const findByPropsAll = (...props) => findAll(propsFilter(props));
export const findByDisplayName = (name, defaultExp = true) => find(dNameFilter(name, defaultExp));
export const findByDisplayNameAll = (name, defaultExp = true) =>
  findAll(dNameFilter(name, defaultExp));
export const findByCode = (...codes) => find(codeFilter(codes));

// waitFor: run callback once a module matching filter is loaded (immediately if it already is).

const listeners = new Set();

export function waitFor(filter, callback) {
  const existing = find(filter);
  if (existing !== undefined) {
    callback(existing);
    return () => {};
  }

  const listener = { filter, callback };
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Called by init.js after each webpack module factory finishes.
export function onModuleLoaded(exports) {
  if (!listeners.size || !exports) return;

  for (const listener of listeners) {
    const found = matchExports(exports, listener.filter);
    if (found === undefined) continue;

    listeners.delete(listener);
    try {
      listener.callback(found);
    } catch (e) {
      console.error('[Oldplunger] waitFor callback threw', e);
    }
  }
}
