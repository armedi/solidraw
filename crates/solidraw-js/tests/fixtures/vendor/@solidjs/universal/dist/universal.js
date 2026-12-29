import { createComponent, merge, createRoot, flush, flatten, untrack, runRefCallback, createMemo, createRenderEffect, $PROXY } from 'solid-js';
import { hasStaticKeys, viewOf, OmitView, sourceHas, SOURCE_OMIT, sourceGet, resolvedTable, SOURCE_MEMO, sourceKeys, SOURCE_PROXY, SOURCE_PLAIN } from 'solid-js/internal';

const transparentOptions = {
  transparent: true,
  sync: true
};
const syncOptions = {
  sync: true
};
const effect = (fn, effectFn, options) => createRenderEffect(fn, effectFn, options ? {
  sync: true,
  ...options,
  transparent: !options.scope
} : transparentOptions);
const memo = fn => createMemo(() => fn(), syncOptions);
const named = (options, fallback) => options;
const INNER_OWNED = {};
function createRenderer({
  createElement,
  createTextNode,
  createSentinel = () => createTextNode(""),
  isTextNode,
  replaceText,
  insertNode,
  removeNode,
  cleanupNodes,
  setProperty,
  getParentNode,
  getFirstChild,
  getNextSibling
}) {
  function insert(parent, accessor, marker, initial, options) {
    const onUpdate = options && options.onUpdate;
    let effectOptions = options;
    if (onUpdate) {
      const {
        onUpdate,
        ...rest
      } = options;
      effectOptions = rest;
    }
    effectOptions = named(effectOptions);
    const multi = marker !== undefined;
    if (multi && !initial) initial = [];
    if (typeof accessor !== "function") {
      accessor = normalize(accessor, multi, true);
      if (typeof accessor !== "function") {
        insertExpression(parent, accessor, initial, marker);
        onUpdate && onUpdate(accessor);
        return;
      }
    }
    if (multi && initial.length === 0) {
      const sentinel = createSentinel();
      insertNode(parent, sentinel, marker);
      initial = [sentinel];
    }
    let current = initial;
    effect(prev => {
      const value = normalize(accessor(), multi, true);
      if (typeof value !== "function") return value;
      effect(() => normalize(value, multi), inner => {
        insertExpression(parent, inner, current, marker);
        current = inner;
        onUpdate && onUpdate(current);
      }, prev !== undefined && !(options && options.schedule) ? {
        ...effectOptions,
        schedule: true
      } : effectOptions);
      return INNER_OWNED;
    }, value => {
      if (value === INNER_OWNED) return;
      insertExpression(parent, value, current, marker);
      current = value;
      onUpdate && onUpdate(current);
    }, effectOptions);
  }
  function insertExpression(parent, value, current, marker) {
    if (value === current) return;
    const t = typeof value,
      multi = marker !== undefined;
    if (t === "string" || t === "number") {
      const tc = typeof current;
      if (tc === "string" || tc === "number") {
        replaceText(getFirstChild(parent), value);
      } else {
        cleanChildren(parent, current, marker, createTextNode(value));
      }
    } else if (value == null) {
      cleanChildren(parent, current, marker);
    } else if (Array.isArray(value)) {
      if (value.length === 0) {
        cleanChildren(parent, current, marker);
      } else {
        if (Array.isArray(current)) {
          if (current.length === 0) {
            appendNodes(parent, value, marker);
          } else reconcileArrays(parent, current, value);
        } else if (current == null) {
          appendNodes(parent, value);
        } else {
          reconcileArrays(parent, multi && current || [getFirstChild(parent)], value);
        }
      }
    } else {
      if (Array.isArray(current)) {
        cleanChildren(parent, current, multi ? marker : null, value);
      } else if (current == null || !getFirstChild(parent)) {
        insertNode(parent, value);
      } else replaceNode(parent, value, getFirstChild(parent));
    }
  }
  function normalize(value, multi, doNotUnwrap) {
    value = flatten(value, {
      skipNonRendered: true,
      doNotUnwrap
    });
    if (doNotUnwrap && typeof value === "function") return value;
    if (multi && !Array.isArray(value)) value = [value != null ? value : ""];
    else if (multi && !value.length) value = [createSentinel()];
    if (Array.isArray(value)) {
      for (let i = 0, len = value.length; i < len; i++) {
        const item = value[i],
          t = typeof item;
        if (t === "string" || t === "number") value[i] = createTextNode(item);
      }
    }
    return value;
  }
  function reconcileArrays(parentNode, a, b) {
    let bLength = b.length,
      aEnd = a.length,
      bEnd = bLength,
      aStart = 0,
      bStart = 0,
      after = getNextSibling(a[aEnd - 1]),
      map = null;
    const isLive = n => n && getParentNode(n) === parentNode;
    while (aStart < aEnd || bStart < bEnd) {
      if (a[aStart] === b[bStart] && isLive(a[aStart])) {
        aStart++;
        bStart++;
        continue;
      }
      while (a[aEnd - 1] === b[bEnd - 1] && isLive(a[aEnd - 1])) {
        aEnd--;
        bEnd--;
      }
      if (aEnd === aStart) {
        const node = bEnd < bLength ? bStart ? getNextSibling(b[bStart - 1]) : b[bEnd - bStart] : after;
        while (bStart < bEnd) insertNode(parentNode, b[bStart++], node);
      } else if (bEnd === bStart) {
        while (aStart < aEnd) {
          if (!map || !map.has(a[aStart])) removeNode(parentNode, a[aStart]);
          aStart++;
        }
      } else if (a[aStart] === b[bEnd - 1] && b[bStart] === a[aEnd - 1]) {
        const anchor = a[aStart];
        do {
          insertNode(parentNode, a[--aEnd], anchor);
          bStart++;
          if (aStart >= aEnd - 1 || bStart >= bEnd) break;
        } while (a[aStart] === b[bEnd - 1] && b[bStart] === a[aEnd - 1]);
      } else {
        if (!map) {
          map = new Map();
          let i = bStart;
          while (i < bEnd) map.set(b[i], i++);
        }
        const index = map.get(a[aStart]);
        if (index != null) {
          if (bStart < index && index < bEnd) {
            let i = aStart,
              sequence = 1,
              t;
            while (++i < aEnd && i < bEnd) {
              if ((t = map.get(a[i])) == null || t !== index + sequence) break;
              sequence++;
            }
            if (sequence > index - bStart) {
              const node = a[aStart];
              while (bStart < index) insertNode(parentNode, b[bStart++], node);
            } else replaceNode(parentNode, b[bStart++], a[aStart++]);
          } else aStart++;
        } else removeNode(parentNode, a[aStart++]);
      }
    }
  }
  function cleanChildren(parent, current, marker, replacement) {
    if (marker === undefined) {
      let removed;
      while (removed = getFirstChild(parent)) removeNode(parent, removed);
      replacement && insertNode(parent, replacement);
      return "";
    }
    if (current.length) {
      let inserted = false;
      for (let i = current.length - 1; i >= 0; i--) {
        const el = current[i];
        if (replacement !== el) {
          const isParent = getParentNode(el) === parent;
          if (replacement && !inserted && !i) isParent ? replaceNode(parent, replacement, el) : insertNode(parent, replacement, marker);else isParent && removeNode(parent, el);
        } else inserted = true;
      }
    } else if (replacement) insertNode(parent, replacement, marker);
  }
  function appendNodes(parent, array, marker) {
    for (let i = 0, len = array.length; i < len; i++) insertNode(parent, array[i], marker);
  }
  function replaceNode(parent, newNode, oldNode) {
    insertNode(parent, newNode, oldNode);
    removeNode(parent, oldNode);
  }
  function collectNodes(value, nodes) {
    if (Array.isArray(value)) {
      for (let i = 0, len = value.length; i < len; i++) collectNodes(value[i], nodes);
    } else if (value != null && typeof value !== "string" && typeof value !== "number") {
      nodes.push(value);
    }
    return nodes;
  }
  function collectMounted(parent, value) {
    const nodes = collectNodes(value, []);
    if (!nodes.length && (typeof value === "string" || typeof value === "number")) {
      const node = getFirstChild(parent);
      if (node) nodes.push(node);
    }
    return nodes;
  }
  function defaultCleanupNodes(parent, nodes) {
    for (let i = 0, len = nodes.length; i < len; i++) {
      const node = nodes[i];
      if (getParentNode(node) === parent) removeNode(parent, node);
    }
  }
  function spread(node, props, skipChildren, options) {
    const prevProps = {};
    const apply = newProps => {
      for (const prop in prevProps) {
        if (prop in newProps) continue;
        if (prop !== "ref") setProperty(node, prop, undefined, prevProps[prop]);
        delete prevProps[prop];
      }
      for (const prop in newProps) {
        const value = newProps[prop];
        if (value === prevProps[prop]) continue;
        if (prop === "ref") {
          (typeof value === "function" || Array.isArray(value)) && ref(() => value, node);
        } else setProperty(node, prop, value, prevProps[prop]);
        prevProps[prop] = value;
      }
    };
    const childrenOptions = () => named(options);
    if (Array.isArray(props)) {
      if (!skipChildren) insert(node, () => {
        for (let i = props.length - 1; i >= 0; i--) {
          const s = resolveSource(props[i]);
          if (s != null && entryHas(s, "children")) return entryGet(s, "children");
        }
      }, undefined, undefined, childrenOptions());
      effect(() => collectSources({}, props, undefined), apply, named(options));
      return prevProps;
    }
    if (!skipChildren) {
      if (typeof props !== "function" && props != null && hasStaticKeys(props)) {
        const desc = Object.getOwnPropertyDescriptor(props, "children");
        if (desc !== undefined) {
          if (desc.get === undefined) insert(node, desc.value, undefined, undefined, childrenOptions());else insert(node, () => props.children, undefined, undefined, childrenOptions());
        }
      } else insert(node, () => {
        const s = resolveSource(props);
        return s != null ? entryGet(s, "children") : undefined;
      }, undefined, undefined, childrenOptions());
    }
    effect(() => {
      const s = resolveSource(props);
      const newProps = {};
      const table = resolvedTable(s);
      if (table !== undefined) {
        for (const [prop, leaf] of table) {
          if (typeof prop !== "string" || prop === "children") continue;
          newProps[prop] = leaf[prop];
        }
        return newProps;
      }
      if (s != null) {
        const view = viewOf(s);
        if (view instanceof OmitView) collectProps(newProps, view, SOURCE_OMIT);else if (view !== undefined) collectSources(newProps, view.sources, view.kinds);else collectProps(newProps, s, $PROXY in s ? SOURCE_PROXY : SOURCE_PLAIN);
      }
      return newProps;
    }, apply, named(options));
    return prevProps;
  }
  function resolveSource(s) {
    return typeof s === "function" ? s() : s;
  }
  function entryHas(s, key) {
    const view = viewOf(s);
    return view instanceof OmitView ? sourceHas(view, SOURCE_OMIT, key) : key in s;
  }
  function entryGet(s, key) {
    const view = viewOf(s);
    return view instanceof OmitView ? sourceGet(view, SOURCE_OMIT, key) : s[key];
  }
  function collectSources(out, sources, kinds) {
    const resolved = [];
    const resolvedKinds = [];
    for (let i = 0; i < sources.length; i++) pushEntry(resolved, resolvedKinds, sources[i], kinds !== undefined ? kinds[i] : SOURCE_MEMO);
    for (let i = 0; i < resolved.length; i++) collectProps(out, resolved[i], resolvedKinds[i], resolved, resolvedKinds, i + 1);
    return out;
  }
  function pushEntry(resolved, kinds, s, kind) {
    if (kind !== SOURCE_MEMO) {
      resolved.push(s);
      kinds.push(kind);
      return;
    }
    s = resolveSource(s);
    if (s == null) return;
    const view = viewOf(s);
    if (view instanceof OmitView) {
      resolved.push(view);
      kinds.push(SOURCE_OMIT);
    } else if (view !== undefined) {
      const f = view.sources,
        k = view.kinds;
      for (let j = 0; j < f.length; j++) pushEntry(resolved, kinds, f[j], k[j]);
    } else {
      resolved.push(s);
      kinds.push($PROXY in s ? SOURCE_PROXY : SOURCE_PLAIN);
    }
  }
  function collectProps(out, s, kind, later, laterKinds, from) {
    const keys = sourceKeys(s, kind);
    outer: for (let i = 0; i < keys.length; i++) {
      const prop = keys[i];
      if (typeof prop !== "string" || prop === "children") continue;
      if (later !== undefined) for (let j = from; j < later.length; j++) if (sourceHas(later[j], laterKinds[j], prop)) continue outer;
      out[prop] = sourceGet(s, kind, prop);
    }
    return out;
  }
  function applyRef(r, element) {
    Array.isArray(r) ? r.flat(Infinity).forEach(f => f && f(element)) : r(element);
  }
  function ref(fn, element) {
    const resolved = untrack(fn);
    runRefCallback(() => applyRef(resolved, element));
  }
  return {
    render(code, element) {
      let disposer,
        disposed = false,
        mounted = [];
      const cleanup = cleanupNodes || defaultCleanupNodes;
      try {
        createRoot(dispose => {
          disposer = dispose;
          const tree = code();
          const renderOptions = {
            schedule: true,
            onUpdate(value) {
              mounted = collectMounted(element, value);
            }
          };
          if (false) ;
          insert(element, () => tree, undefined, undefined, renderOptions);
        });
        flush();
      } catch (err) {
        if (disposer) disposer();
        cleanup(element, mounted);
        throw err;
      }
      return () => {
        if (disposed) return;
        disposed = true;
        disposer();
        cleanup(element, mounted);
        mounted = [];
      };
    },
    insert,
    spread,
    createElement,
    createTextNode,
    insertNode,
    setProp(node, name, value, prev) {
      setProperty(node, name, value, prev);
      return value;
    },
    mergeProps: merge,
    effect,
    memo,
    createComponent,
    applyRef,
    ref
  };
}

export { createRenderer };
