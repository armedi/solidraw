/** Brand keys the proxy answers directly (never user data). */
const $TRACK = Symbol(0), $TARGET = Symbol(0), $PROXY = Symbol(0), $RECORD = Symbol(0);

// ---------------------------------------------------------------------------
// raw marking (R42 / RUL-12: a value is never both wrapped and raw)
const rawValues = new WeakSet;

let rawValuesUsed = false;

/** The store engine's target brand. */ const $STORE = Symbol(0);

/** A store record's keys as its `ownKeys` trap answers them (store/store.ts),
 * for utils.ts's merge and omit views to call without the Proxy's invariant
 * checks. Installed by the store engine, so a view over plain objects
 * carries none of it. */ let storeKeys = null;

function installStoreKeys(e) {
    storeKeys = e;
}

function isRawValue(e) {
    return rawValuesUsed && rawValues.has(e);
}

/** Keep a value out of store wrapping: every store serves it as is. Pass a
 * class to keep all instances of it and its subclasses raw. */ function markRaw(e) {
    if (typeof e === "function") {
        if (e.prototype) wrappableProtos.set(e.prototype, false);
    } else if (isWrappable(e)) {
        rawValuesUsed = true;
        rawValues.add(e);
    }
    return e;
}

/** A shallow store's ingested record: raw by contract (values served
 * verbatim, slots replaced by reference). */ function markRawOne(e) {
    if (isWrappable(e)) {
        if (e[$STORE] !== undefined) return;
        rawValuesUsed = true;
        rawValues.add(e);
    }
}

function markRawIngest(e) {
    if (Array.isArray(e)) {
        for (let r = 0, a = e.length; r < a; r++) markRawOne(e[r]);
    } else {
        for (const r in e) markRawOne(e[r]);
    }
}

// ---------------------------------------------------------------------------
// wrappability
const OBJECT_PROTO = Object.prototype;

const wrappableProtos = new WeakMap;

function isWrappable(e) {
    if (e == null || typeof e !== "object") return false;
    const r = Object.getPrototypeOf(e);
    if (r === OBJECT_PROTO || r === null) return true;
    if (Array.isArray(e)) return true;
    let a = wrappableProtos.get(r);
    if (a === undefined) {
        a = Object.prototype.toString.call(e) === "[object Object]" && (typeof Node === "undefined" || !(e instanceof Node)) && isWrappable(r);
        wrappableProtos.set(r, a);
    }
    return a;
}

function ownEnumerableKeys(e) {
    return Reflect.ownKeys(e).filter(r => Object.prototype.propertyIsEnumerable.call(e, r));
}

// ---------------------------------------------------------------------------
// write override: a projection's draft ops carry it (the derive is the
// author — its writes must land outside the sync setter scope too, in a
// continuation after an `await`/`yield`). Projections return in S3; the
// traps already honour it.
let writeOverride = false;

function setWriteOverride(e) {
    writeOverride = e;
}

export { $PROXY, $RECORD, $STORE, $TARGET, $TRACK, installStoreKeys, isRawValue, isWrappable, markRaw, markRawIngest, markRawOne, ownEnumerableKeys, rawValuesUsed, setWriteOverride, storeKeys, writeOverride };