import { GlobalQueue, releaseMarksHook } from "../core/scheduler.js";

import { installAffectsHooks } from "./hooks.js";

import { $STORE } from "./types.js";

/**
 * Store — the store half of `affects()` (plan sec. 29, plan sec. 37; A24 (4), #2882,
 * #2893, #2904).
 *
 * A mark on a store is a mark on nodes (affects.ts: a count on the node, a
 * dependency walk at probe time): `affects(record, key)` marks the slot's
 * leaf; `affects(record)` marks a carrier (the record's `$AFFECTS` leaf)
 * and every live node in the record's subtree — the edges existing readers
 * subscribed through. Coverage is by RAW IDENTITY, not read path (#2882: a
 * captured row proxy, a derived store sharing the source's raw, never read
 * through the declaration's proxy): the identities reachable at the
 * declaration are the mark's `scope`, so a node born inside the window on
 * a covered record inherits the mark (released with the carrier's last),
 * and an untracked probe through a record with no nodes is witnessed into
 * the verdict. A mark declared on a draft (inside a setter) or over an
 * optimistic family walks the view the writer sees.
 *
 * Imported by `affects()`, which installs it on its first store target
 * (#3891, after #3912): a program with stores that never declares a mark
 * carries none of it. It never imports the engine (store.ts), so a program
 * declaring marks without stores carries this module alone: the store's
 * nodes and records come through `GlobalQueue._storeEngine`, and node birth and the
 * untracked traps reach back through `affectsHooks` (hooks.ts).
 */
/** The keyless mark's carrier key: a leaf of the record no read serves. */ const $AFFECTS = Symbol(0);

const scopes = new Map;

function scopeOf(e, o) {
    let n = scopes.get(e);
    if (n === undefined) scopes.set(e, n = {
        oo: new Set,
        no: [],
        Xe: o
    });
    return n;
}

/** The nodes an `affects(store[, key])` declaration marks (affects.ts
 * registers each). */ function storeMarks(e, o) {
    const n = GlobalQueue.so;
    const s = n.node(e, o === undefined ? $AFFECTS : o);
    const f = scopeOf(s, o);
    if (o !== undefined) return f.oo.add(e.v), [ s ];
    const t = [ s ];
    const r = new Set;
    // Untracked by construction: raws and nodes, never traps; the writer's
    // view (a draft's or an optimistic family's guesses) is what is walked.
        const walk = (e, o) => {
        let s = n.target(e, o);
        // Another store inside this family's value: the family's own view of
        // it is marked, never that store's data (#4914, A24 (4)).
                let c;
        if (o && s !== undefined && s.rr !== o) c = s, s = o.map.get(e);
        const i = c ? e : s !== undefined ? s.v : e;
        if (i === null || typeof i !== "object" || r.has(i)) return;
        r.add(i);
        f.oo.add(i);
        if (s !== undefined) {
            // Another mark's carrier is its own channel: counting it here would
            // extend that scope's lifetime to this declaration's.
            if (s.n !== null) for (const e of Reflect.ownKeys(s.n)) if (e !== $AFFECTS) t.push(s.n[e]);
            if (s.h !== null) for (const e of Reflect.ownKeys(s.h)) t.push(s.h[e]);
            if (s.k !== null) t.push(s.k);
            if (s.c) for (const e of n.sub(s)) walk(e.p, o);
        }
        if (c) for (const e of n.keys(c)) {
            const s = n.target(n.value(c, e), c.rr);
            if (s !== undefined) walk(s.p, o);
        } else if (s !== undefined) {
            if (!s.c) for (const e of n.keys(s)) walk(n.value(s, e), s.rr ?? o);
        } else for (const e of Reflect.ownKeys(i)) {
            const n = Object.getOwnPropertyDescriptor(i, e);
            if (n.get === undefined) walk(n.value, o);
        }
    };
    n.view(true);
    try {
        walk(e.p, e.rr);
    } finally {
        n.view(false);
    }
    return t;
}

/** A live scope covering `t`'s identity (keyed: for `key`). */ function covering(e, o, n) {
    for (const [s, f] of scopes) {
        if (s === n || f.Xe !== undefined && f.Xe !== o) continue;
        if (f.oo.has(e.v)) return s;
        // A chained target is covered through the store it reads.
                const t = e.c;
        if (t && f.oo.has(t[$STORE].v)) return s;
        // A view of another store born in the window is covered through the
        // row it was read from.
                for (let o = e; (o.c || o.v[$STORE]) && (o = o.u) !== null; ) if (f.oo.has(o.v)) return s;
    }
    return null;
}

/** The store's side: node birth and the untracked traps call it (store.ts,
 * through `affectsHooks`) — with no live mark too: an empty scope map is
 * no work. */ const hooks = {
    // A node born on a record a live mark covers inherits it (released with
    // the carrier's last registration).
    ro(e, o, n) {
        if (scopes.size === 0 || n === $AFFECTS) return;
        const s = covering(e, n, o);
        if (!s) return;
        GlobalQueue.N(o);
        scopes.get(s).no.push(o);
    },
    // An untracked probe (`isPending(() => s.x)` with no observer) reading a
    // record a live mark covers: no node carries the mark for it — the
    // verdict is told directly.
    io(e, o) {
        if (e.n?.[$AFFECTS]?.T?.I || covering(e, o)) GlobalQueue.rt();
    }
};

/** `affects()` calls it before a store-targeted declaration (idempotent). */ function installStoreAffects() {
    installAffectsHooks(hooks);
}

/** The carrier's last mark released (affects.ts): its scope dies, and the
 * nodes that inherited the mark release theirs. */ function releaseMarkScope(e) {
    const o = scopes.get(e);
    if (o === undefined) return;
    scopes.delete(e);
    releaseMarksHook(o.no);
}

export { installStoreAffects, releaseMarkScope, storeMarks };