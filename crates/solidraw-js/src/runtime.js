import { createRenderer } from "@solidjs/universal";
import { For, Show, Switch, Match, Repeat, flush } from "solid-js";

const host = globalThis.__solidraw_host;
const handleToNode = new Map();
const strongNodeCache = new Map();
let nextWrapToken = 1;
const hasWeakRefs =
  typeof WeakRef === "function" &&
  typeof FinalizationRegistry === "function";
const finalizer = hasWeakRefs
  ? new FinalizationRegistry(function (record) {
      const current = handleToNode.get(record.handle);
      if (current && current.token === record.token) {
        host.releaseHandle(record.handle);
      }
    })
  : null;

function wrap(handle) {
  if (handle === null || handle === undefined) return null;
  if (!hasWeakRefs) {
    let node = strongNodeCache.get(handle);
    if (node === undefined) {
      node = { __solidrawNodeId: handle };
      strongNodeCache.set(handle, node);
    }
    return node;
  }
  let entry = handleToNode.get(handle);
  if (entry !== undefined) {
    const existing = entry.ref.deref();
    if (existing !== undefined) return existing;
  }
  const node = { __solidrawNodeId: handle };
  const token = nextWrapToken++;
  handleToNode.set(handle, { ref: new WeakRef(node), token: token });
  finalizer.register(node, { handle: handle, token: token });
  host.retainHandle(handle);
  return node;
}

function unwrap(node, where) {
  if (node !== null && typeof node === "object" && "__solidrawNodeId" in node) {
    return node.__solidrawNodeId;
  }
  throw new TypeError(
    where + ": expected a host node wrapper, got " + String(node)
  );
}

// Solid's bound handler form: `onClick={[fn, data]}` calls `fn(data, event)`.
function hostPropValue(name, value) {
  if (
    name.startsWith("on") &&
    Array.isArray(value) &&
    typeof value[0] === "function"
  ) {
    const [handler, data] = value;
    return (event) => handler(data, event);
  }
  return value;
}

function applyStaticProps(handle, staticProps) {
  if (!staticProps) return;
  const keys = Object.keys(staticProps);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    host.setProperty(
      handle,
      key,
      hostPropValue(key, staticProps[key]),
      undefined
    );
  }
}

const renderer = createRenderer({
  createElement(tag, staticProps, location) {
    const handle = host.createElement(
      String(tag),
      location === null || location === undefined
        ? "runtime:1:1:0:0"
        : String(location)
    );
    applyStaticProps(handle, staticProps);
    return wrap(handle);
  },
  createTextNode(value) {
    return wrap(host.createTextNode(String(value)));
  },
  createSentinel() {
    return wrap(host.createTextNode(""));
  },
  isTextNode(node) {
    return host.isTextNode(unwrap(node, "isTextNode"));
  },
  replaceText(node, value) {
    host.replaceText(unwrap(node, "replaceText"), String(value));
  },
  setProperty(node, name, value, prev) {
    host.setProperty(
      unwrap(node, "setProperty"),
      String(name),
      hostPropValue(String(name), value),
      prev
    );
  },
  insertNode(parent, node, anchor) {
    host.insertNode(
      unwrap(parent, "insertNode.parent"),
      unwrap(node, "insertNode.node"),
      anchor === null || anchor === undefined
        ? null
        : unwrap(anchor, "insertNode.anchor")
    );
  },
  removeNode(parent, node) {
    host.removeNode(
      unwrap(parent, "removeNode.parent"),
      unwrap(node, "removeNode.node")
    );
  },
  getParentNode(node) {
    return wrap(host.getParentNode(unwrap(node, "getParentNode")));
  },
  getFirstChild(node) {
    return wrap(host.getFirstChild(unwrap(node, "getFirstChild")));
  },
  getNextSibling(node) {
    return wrap(host.getNextSibling(unwrap(node, "getNextSibling")));
  },
});

export const render = renderer.render;
export const effect = renderer.effect;
export const memo = renderer.memo;
export const createComponent = renderer.createComponent;
export const createElement = renderer.createElement;
export const createTextNode = renderer.createTextNode;
export const insertNode = renderer.insertNode;
export const insert = renderer.insert;
export const spread = renderer.spread;
export const setProp = renderer.setProp;
export const mergeProps = renderer.mergeProps;
export const applyRef = renderer.applyRef;
export const ref = renderer.ref;

export function createHostNode(tag, location) {
  if (String(tag) === "#root") {
    return wrap(host.rootNode());
  }
  const handle = host.createElement(String(tag), String(location));
  return wrap(handle);
}

globalThis.__solidraw_flush = flush;
globalThis.__solidraw_wrap_handle = wrap;

globalThis.__solidraw_make_event = function (type, targetHandle, payloadJson) {
  let payload = {};
  if (payloadJson) {
    const parsed = JSON.parse(payloadJson);
    if (parsed !== null && typeof parsed === "object") payload = parsed;
  }
  const event = {};
  const keys = Object.keys(payload);
  for (let i = 0; i < keys.length; i++) {
    event[keys[i]] = payload[keys[i]];
  }
  const target = wrap(targetHandle);
  const targetNodeId = host.nodeId(targetHandle);
  event.type = type;
  event.target = target;
  event.currentTarget = target;
  event.targetNodeId = targetNodeId;
  event.currentTargetNodeId = targetNodeId;
  event.defaultPrevented = false;
  event.propagationStopped = false;
  event.preventDefault = function () {
    event.defaultPrevented = true;
  };
  event.stopPropagation = function () {
    event.propagationStopped = true;
  };
  return event;
};

globalThis.__solidraw_set_event_target = function (event, handle, nodeId) {
  event.currentTarget = wrap(handle);
  event.currentTargetNodeId = nodeId;
  return event;
};

export { flush, For, Show, Switch, Match, Repeat };
