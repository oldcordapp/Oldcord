import { Logger } from '../../utils/logger.js';
import { after } from '../../utils/monkeyPatch.js';
import { replaceInTree } from '../../utils/reactTree.js';
import { codeFilter, dNameFilter, findByProps, waitFor } from '../../webpack/search.js';
import SELECTOR_SVG from "./logo2017.svg.js";

const logger = new Logger('Open Selector');
const ITEM_KEY = 'oldplunger-open-selector';

let unpatchRender;
let stopWaiting;
let stopWaiting2016;

const byName = dNameFilter('UserSettingsCogContextMenu', true);
const byName2016 = dNameFilter('UserSettingsModal', true);
const byName2015 = dNameFilter('UserSettings', true);
const byCodeNew = codeFilter(['this.renderMenuItem', 'getUserSettingsSections']);
const byCodeOld = codeFilter(['this.renderMenuItem', 'getUserSettingsModalSections']);
const isCogMenu = (m) => typeof m === 'function' && (byName(m) || byCodeNew(m) || byCodeOld(m));
const isSettingsMenu = (m) => typeof m === 'function' && (byName2016(m) || byName2015(m));

function openSelector() {
  window.location.assign('/selector');
}

function patchCogMenu(CogMenu) {
  const React = findByProps('createElement', 'cloneElement');
  if (!React) return logger.error('React not found, not patching');

  unpatchRender = after(CogMenu.prototype, 'render', (_args, tree) => {
    if (!React.isValidElement(tree)) return;

    const children = tree.props.children;
    const items = (Array.isArray(children) ? children : [children]).filter(Boolean);

    if (items.some((c) => c?.key === ITEM_KEY)) return;

    const template = items[0];

    const item = React.createElement(template.type, {
      key: ITEM_KEY,
      label: 'Open Selector',
      action: openSelector,
    });

    return React.cloneElement(tree, null, [...items, item]);
  });

  logger.log('Patched UserSettingsCogContextMenu');
}

const STYLE_ID = 'oldplunger-open-selector-style';
const SELECTOR_ICON = `url("data:image/svg+xml,${encodeURIComponent(SELECTOR_SVG)}")`;

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .settings-actions .btn.oldplunger-selector-btn { background-image: ${SELECTOR_ICON}; background-size: 28px 28px; transition: 0.5s all; }
    .settings-actions .btn.oldplunger-selector-btn:hover { background-color: #cbcaca; background-image: ${SELECTOR_ICON}; background-size: 40px 30px;}
  `;
  document.head.appendChild(style);
}

function patchSettingsMenu(SettingsMenu) {
  const React = findByProps('createElement', 'cloneElement');

  if (!React) return logger.error('React not found, not patching');

  unpatchRender = after(SettingsMenu.prototype, 'render', (_args, tree) => {
    if (!React.isValidElement(tree)) return;

    const hasLogout = (n) => [].concat(n.props.children).some((c) => c?.props?.icon === 'logout');

    return replaceInTree(React, tree, hasLogout, (actions) => {
      const kids = [].concat(actions.props.children);
      if (kids.some((c) => c?.key === ITEM_KEY)) return actions;
      const logoutIndex = kids.findIndex((c) => c?.props?.icon === 'logout');
      const Logout = kids[logoutIndex].type;
      const selectorButton = React.createElement(Logout, {
        key: ITEM_KEY,
        hasConfirmation: false,
        title: 'Open Selector',
        className: 'btn icon oldplunger-selector-btn',
        onClick: openSelector,
      });

      kids.splice(logoutIndex + 1, 0, selectorButton);
      return React.cloneElement(actions, null, ...kids);
    });
  });

  logger.log('Patched Settings Menu');
}

export default {
  target: 'client',
  name: 'Open Selector',
  description: 'Adds an "Open Selector" option to the settings cog right-click menu.',
  authors: ['Oldcord Team'],
  mandatory: false,
  configurable: true,
  defaultEnabled: false,
  compatibleBuilds: 'all',
  incompatiblePlugins: [],
  debug: false,

  start() {
    injectStyle();
    stopWaiting = waitFor(isCogMenu, patchCogMenu);
    stopWaiting2016 = waitFor(isSettingsMenu, patchSettingsMenu);
  },

  stop() {
    stopWaiting?.();
    stopWaiting2016?.();
    unpatchRender?.();
    unpatchRender = stopWaiting = undefined;
  },
};
