let webpackRequire;

export const getRequire = () => webpackRequire;

export function setRequire(wreq) {
  webpackRequire = wreq;
}