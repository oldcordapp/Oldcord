import { startPlugins } from '../plugins';
import { patchModule } from '../utils/patch';
import { logger } from '.';
import { getRequire, setRequire } from './require.js';
import { onModuleLoaded } from './search.js';

// In Cordwood, it is exported, not sure how useful this would be
export { getRequire };

// Wrap a factory so waitFor() listeners hear about each module once it has finished running.
function wrapFactory(factory) {
  if (typeof factory !== 'function') return factory;

  const wrapped = function (module) {
    const result = factory.apply(this, arguments);
    try {
      onModuleLoaded(module.exports);
    } catch (e) {
      logger.error('waitFor dispatch failed', e);
    }
    return result;
  };

  // Keep String(factory) intact for anything that inspects module source.
  wrapped.toString = () => Function.prototype.toString.call(factory);
  return wrapped;
}

export function init() {
  /*
    Webpack Require (wreq below in comments) has a prop named .m that existed since 2015.
    Vencord hook Function.prototype (find any function) to find the m property.
    We just use Vencord's method as it is robust and persist throughout Webpack updates, e.g. webpackJsonp to webpackChunkdiscord_app, webpackJsonp from function to array
    Code derived from Vencord.
  */

  Object.defineProperty(Function.prototype, 'm', {
    configurable: true,
    set: function (modules) {
      const potentialWebpackRequire = this;

      /*
        Oldcord turns every file into a blob and for reasons we are not getting of it soon. (We also need to patch the CSS too)
        Vencord's path finding and detecting based of filenames will not work for us here.
      */

      if (!String(potentialWebpackRequire).includes('exports:{}')) {
        return;
      }

      /*
        Despite being turned into a blob, the code itself did not change, and thus in the code it thinks it is running under
        /assets/ on .p, therefore the following code still works under Oldcord.
      */

      Object.defineProperty(potentialWebpackRequire, 'p', {
        configurable: true,
        set: function (bundlePath) {
          // Some 2015 builds load chunks from //d3dsisomax34re.cloudfront.net/assets/ instead of /assets/
          const isAssetsPath = typeof bundlePath === 'string' && bundlePath.endsWith('/assets/');

          Object.defineProperty(potentialWebpackRequire, 'p', {
            value: isAssetsPath ? '/assets/' : bundlePath,
            writable: true,
            configurable: true,
          });

          // The following code is from Vencord

          if (!isAssetsPath || /(?:=>|{return)"[^"]/.exec(String(this.u))) {
            return;
          }

          if (!getRequire() && this.c != null) {
            logger.log('Main Discord Webpack require found!');

            // Now we can patch the code

            setRequire(potentialWebpackRequire);

            /*
              We create a new Proxy that intercepts anything, move the original properties
              to the new Proxy, and then set m to our proxy
            */

            const handler = {
              set(target, property, value, receiver) {
                const patchedModule = wrapFactory(patchModule(value, property));
                return Reflect.set(target, property, patchedModule, receiver);
              },
            };

            const proxy = new Proxy({}, handler);

            for (const id in modules) {
              proxy[id] = modules[id];
              delete modules[id];
            }

            Object.setPrototypeOf(modules, proxy);

            startPlugins('WebpackReady');
          }
        },
      });

      Object.defineProperty(potentialWebpackRequire, 'm', {
        value: modules,
        configurable: true,
        writable: true,
      });
    },
  });
}
