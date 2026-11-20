// Runtime monkey patching: wrap a method on an object (e.g. Component.prototype.render).
// Every function returns an `unpatch()`.

import { Logger } from './logger.js';

const logger = new Logger('MonkeyPatch');

function wrap(obj, name, makePatched) {
  const original = obj[name];

  if (typeof original !== 'function') {
    throw new TypeError(`Cannot patch "${String(name)}": not a function`);
  }

  const patched = makePatched(original);

  // Keep statics (displayName etc.) and make String(fn) still look like the original.
  Object.assign(patched, original);
  patched.__oldplunger_original = original;
  patched.toString = () => Function.prototype.toString.call(original);

  obj[name] = patched;

  return () => {
    if (obj[name] === patched) obj[name] = original;
    else logger.warn(`"${String(name)}" was re-patched by someone else, not restoring`);
  };
}

// cb(args, result) runs after the original, with `this` = the instance.
// Return a value to replace the result, or undefined to keep it.
export function after(obj, name, cb) {
  return wrap(
    obj,
    name,
    (original) =>
      function (...args) {
        const result = original.apply(this, args);
        try {
          const replaced = cb.call(this, args, result);
          return replaced === undefined ? result : replaced;
        } catch (e) {
          logger.error(`after-patch on "${String(name)}" threw, using original result`, e);
          return result;
        }
      },
  );
}

// cb(args) runs before the original and may mutate args. Return an array to replace them.
export function before(obj, name, cb) {
  return wrap(
    obj,
    name,
    (original) =>
      function (...args) {
        try {
          const replaced = cb.call(this, args);
          if (Array.isArray(replaced)) args = replaced;
        } catch (e) {
          logger.error(`before-patch on "${String(name)}" threw`, e);
        }
        return original.apply(this, args);
      },
  );
}

// cb(args, original) replaces the original entirely.
export function instead(obj, name, cb) {
  return wrap(
    obj,
    name,
    (original) =>
      function (...args) {
        return cb.call(this, args, original.bind(this));
      },
  );
}
