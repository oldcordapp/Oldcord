export function replaceInTree(React, node, predicate, replace) {
  let found = false;

  const walk = (n) => {
    if (found || !React.isValidElement(n)) return n;
    if (predicate(n)) {
      found = true;
      return replace(n);
    }

    const kids = n.props.children;

    if (kids == null) return n;

    if (Array.isArray(kids)) {
      const next = kids.map(walk);

      return next.some((k, i) => k !== kids[i]) ? React.cloneElement(n, null, ...next) : n;
    }

    const next = walk(kids);
    
    return next !== kids ? React.cloneElement(n, null, next) : n;
  };

  return walk(node);
}