import { $STORE } from "./types.js";

export { $PROXY, $RECORD, $TARGET, $TRACK, isWrappable, markRaw } from "./types.js";

import { makeStore, isStoreProxy, storeDeep, reconcileStore, storeSnapshot } from "./store.js";

import { makeProjection, makeDerivedStore } from "./projection.js";

import { makeOptimisticStore } from "./optimistic.js";

import "../core/verdict.js";

import "../core/core.js";

import "../core/scheduler.js";

import "../core/effect.js";

import "../core/guesses.js";

/** True when `proxy` is a SHALLOW store (children served verbatim, slots
 * replaced by reference — #2932). */ function storeIsShallow(e) {
    return isStoreProxy(e) && e[$STORE].s === true;
}

/** True when `proxy` belongs to a projection family (S3). */ function storeHasFamily(e) {
    return isStoreProxy(e) && e[$STORE].rr != null;
}

/** True when `proxy` belongs to an OPTIMISTIC family (S4). */ function storeHasOptimisticFamily(e) {
    return isStoreProxy(e) && !!e[$STORE].rr?.opt;
}

function createOptimisticStore(e, r, t) {
    return makeOptimisticStore(e, r, t);
}

function createProjection(e, r, t) {
    return makeProjection(e, r, t);
}

function createStore(e, r, t) {
    if (typeof e === "function") {
        return makeDerivedStore(e, r, t);
    }
    return makeStore(e, r?.shallow);
}

// One key function per name: the optimizer's code for the merge depends on
// its shape, which a collection reclaims once no function of it is alive.
const keyFns = new Map;

const named = e => {
    let r = keyFns.get(e);
    if (r === undefined) keyFns.set(e, r = Object.assign(r => r?.[e], {
        k: e
    }));
    return r;
};

/**
 * A setter transform that reconciles `value` into the store by key
 * (`"id"` by default; `null` positional), preserving store identity for
 * surviving rows. It mutates the given state in place and returns nothing.
 */ function reconcile(e, r = "id") {
    return t => {
        if (isStoreProxy(t)) {
            const o = r;
            reconcileStore(t, e, o === null ? null : typeof o === "string" ? named(o) : o, 2);
            return;
        }
        if (t == null) throw new Error("");
        throw new Error("");
    };
}

/** Non-tracking snapshot of a store's current value (source identity for
 * unmodified subtrees). */ function snapshot(e) {
    return isStoreProxy(e) ? storeSnapshot(e) : e;
}

/** Tracking snapshot: subscribes to every reachable record. */ function deep(e) {
    return isStoreProxy(e) ? storeDeep(e) : e;
}

export { createOptimisticStore, createProjection, createStore, deep, reconcile, snapshot, storeHasFamily, storeHasOptimisticFamily, storeIsShallow };