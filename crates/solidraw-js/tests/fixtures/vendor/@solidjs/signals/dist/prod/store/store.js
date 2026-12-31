import { forEachDependent } from "../core/async.js";

import { NOT_PENDING, CONFIG_GUESS, CONFIG_HELD, CONFIG_OVERRIDE, CONFIG_NO_SNAPSHOT, STATUS_UNINITIALIZED, $REFRESH, CONFIG_MANUAL_WRITE, STATUS_PENDING, STATUS_ERROR, CONFIG_STAGED_ERROR, EFFECT_RENDER, CONFIG_VERDICT, REACTIVE_RECOMPUTING_DEPS, REACTIVE_ZOMBIE, REACTIVE_LANE_DIRTY, REACTIVE_DIRTY, REACTIVE_CHECK, REACTIVE_DISPOSED } from "../core/constants.js";

import { untrack, writeHook, read, context, tracking, verdict, isEqual, setSignal, slotSignal, pullComputed } from "../core/core.js";

import { emitDiagnostic } from "../core/dev.js";

import { link, setSlotUnobserved } from "../core/graph.js";

import { getObserver } from "../core/owner.js";

import { insertIntoHeap } from "../core/heap.js";

import { txOf, list, queuePendingNode, question, flushTransaction, holdNode, joinFuture, observeFlightHook, staleReader, laneStageHook, passLane, installStoreHooks, GlobalQueue, dirtyQueue, schedule } from "../core/scheduler.js";

import { storeParents } from "./parents.js";

import { signalHook } from "../core/identities.js";

import { affectsHooks } from "./hooks.js";

import { $STORE, isWrappable, markRaw, writeOverride, isRawValue, $PROXY, $TRACK, $TARGET, $RECORD, installStoreKeys } from "./types.js";

/**
 * The store engine: a signal per touched key.
 *
 * The raw object is the seed and the identity; it is never mutated. Every key
 * that is tracked or written gets one core signal, and that signal is the
 * key's whole state: committed value, staging, holds and lanes are core's.
 */
/** The proxy shell's back-reference to its target (one shared handler). */ const $S = Symbol();

/** The key of a plain target's deep() node (`dv`). */ const $DEEP = Symbol();

setSlotUnobserved(release);

let staged = null;

// The commit seam (core `storeCommitHook`, once per flush): the nodes a
// staged write kept try again; one still uncommitted goes back in the set.
// A store build has a park hook too: core asks a derived store's family of
// a status that reached its derive by propagation (`_fam.st`).
installStoreHooks(() => {}, () => {
    const e = staged;
    staged = null;
    if (e !== null) for (const n of e) release(n);
});

/** A node whose last reader let go leaves its target when the raw already
 * says what it says (#3351): nothing is lost, the next read re-creates it
 * from the seed. A target with no node leaves its family's live index. A
 * written node, or one a frame still carries, stays. */ function release(e, n) {
    if (e.o !== null) return;
    // A staged write or a guess the node still carries: released at its
    // commit.
        if (e.ue !== NOT_PENDING || e.l & (CONFIG_OVERRIDE | CONFIG_HELD | CONFIG_GUESS)) return void (staged ??= new Set).add(e);
    // One a lane carried may come back while anything is still out (a
    // revert's kept guess, #4336): released once everything settled (S7).
        if (e.T !== null && !n) return void (laneCarried ??= new Set).add(e);
    const t = e.O;
    const r = e.Xe;
    if (r === $TRACK) {
        if (t.k !== e || t.l && e.le !== t.v) return;
        t.k = null;
    } else if (r === $DEEP) {
        if (t.dv !== e) return;
        t.dv = null;
    } else if (t.n?.[r] === e) {
        if (!Object.is(e.le, seed(t, r))) return;
        delete t.n[r];
        t.q--;
    } else if (t.h?.[r] === e) {
        // A chained target's presence is the chain's: not released here.
        if (t.c !== null || e.le !== (valueOf(t, r) !== ABSENT)) return;
        delete t.h[r];
        t.q--;
    } else return;
    // A count, not an enumeration: a wide map deleted key by key goes
    // dictionary-mode, and a `for…in` per release was quadratic (clear).
        if (t.q === 0) {
        // Emptied dictionaries are dropped (#5024): the target outlives its
        // readers while the app holds the raw.
        t.n = t.h = null;
        if (t.rr !== null && t.k === null) t.rr.live.delete(t);
    }
}

let laneCarried = null;

/** At a commit: release the lane-carried nodes nobody reads that no live
 * transaction or lane still lists (optimistic.ts). A derive's family
 * keeps them: its re-run can bring a displaced guess back (#4336). */ function releaseSettled(e) {
    const n = laneCarried;
    if (n !== null) {
        laneCarried = null;
        for (const t of n) {
            const n = t.O.rr?.node;
            e(t) || n && !(n.R & REACTIVE_DISPOSED) ? (laneCarried ??= new Set).add(t) : release(t, true);
        }
    }
}

const ABSENT = Symbol(0);

/** A chained target's key with no own value reads the chained store. */ const DELEGATE = {};

const targets = new WeakMap;

const hasOwn = Object.prototype.hasOwnProperty;

const lookupGetter = Object.prototype.__lookupGetter__;

const propertyIsEnumerable = Object.prototype.propertyIsEnumerable;

let writing = 0;

/** Optimistic families' guess hooks (optimistic.ts installs them), so a
 * bundle without optimistic stores carries no guess engine. */ let guess = null;

let guessed = null;

let under = null;

let echo = null;

function installGuesses(e, n, t, r) {
    echo = r;
    guess = e;
    guessed = n;
    under = t;
}

/** The open setter is a user's (not the derive's draft or landing). */ let userWrite = false;

/** A derive's first, synchronous pass: its writes are the seed. */ let directCommit = false;

/** A store proxy of this engine (asked without a trap: another engine's proxy would
 * answer a symbol read with a node). */ const isStoreProxy = e => e !== null && typeof e === "object" && e[$STORE] !== undefined;

function wrapStore(e, n = null, t = null) {
    const r = n?.map ?? targets;
    let o = r.get(e);
    if (o === undefined) {
        // A store a plain store holds is that store: one identity everywhere
        // (CS-R2; a derived store's view of it is its own, `chainSlot`).
        if (isStoreProxy(e)) {
            // A proxy inside a written value: this family's own row is itself;
            // another store's is this family's chained view of it (CS-R3).
            const r = e[$STORE].rr;
            if (n === null || r === n || t === null) return e;
            return n.map.get(chainSlot(t, e, false)).p;
        }
        const i = Array.isArray(e);
        o = {
            v: e,
            n: null,
            h: null,
            k: null,
            p: null,
            r: i,
            rr: n,
            dk: null,
            gone: false,
            pl: undefined,
            mk: null,
            dv: null,
            s: false,
            c: null,
            cv: null,
            hd: null,
            // Every field up front: one hidden class for every target.
            w: false,
            ws: 0,
            rt: null,
            x: false,
            q: 0,
            o: null,
            l: i && !!n?.opt,
            da: null,
            ks: null,
            over: false,
            lg: null,
            u: t,
            d: false,
            sv: null
        };
        const l = i ? [] : {};
        l[$S] = o;
        o.rt = t === null ? o : t.rt;
        o.p = new Proxy(l, BASE);
        r.set(e, o);
    }
    return o.p;
}

const wrap = wrapStore;

/** What a slot of `t` holds for `v`: a plain store's proxy as its raw
 * (the raw resolves to that one proxy again); a derived store's proxy in a
 * plain store stays the proxy. */ const held = (e, n) => !isStoreProxy(n) ? n : e.rr === null ? n[$STORE].rr === null ? n[$STORE].v : n : n[$STORE].rr === e.rr ? n[$STORE].v : chainSlot(e, n);

/** A plain row the open setter reached is its draft's. */ function reach(e, n) {
    if (writing !== 0 && e.rr === null && e.ws === session) {
        const e = n[$STORE];
        if (e) e.ws = session;
    }
    return n;
}

function child(e, n) {
    if (e.s) {
        // A shallow slot serves verbatim; a store placed in it is served
        // through the slot's chain to it (#2932: each level its own proxies).
        // A derived store's seed that holds a store is its view of it too (CS-R3).
        const t = e.rr === null || !isWrappable(n) ? undefined : e.rr.map.get(isStoreProxy(n) && n[$STORE].rr !== e.rr ? chainSlot(e, n, false) : n);
        return t !== undefined && t.c !== null ? t.p : n;
    }
    if (!isWrappable(n) || isRawValue(n)) return n;
    const t = wrap(n, e.rr, e);
    reach(e, t);
    return t;
}

/** The scopes with an open setter: a family, or a plain store's root. A
 * read of a store outside the open scopes is an ordinary read (a derive
 * reading another store tracks it). */ let scopes = [];

/** The innermost open setter. Plain stores share one raw-to-target map, so
 * a row another plain store reached first is in the draft by reach: read
 * through the setter's own draft. */ let session = 0, sessions = 0;

const scopeOf = e => e.rr ?? e.rt;

function inDraft(e) {
    if (writing !== 0) {
        const n = scopeOf(e);
        if (scopes[0] === n || scopes.includes(n) || e.rr === null && e.ws === session) return true;
        // A store with a setter is written from any store's open setter; an
        // optimistic setter's writes are its own store's guesses.
                if (userWrite && e.rr?.ow && !scopes[scopes.length - 1].opt) return true;
    }
    return writeOverride && e.rr !== null;
}

const unwrapStore = e => isStoreProxy(e) ? e[$STORE].v : e;

/** The reader's frame of a node: the draft reads its own staging; everyone
 * else reads through core (tracked or not: a pass joins a hold either way). */
/** The `affects()` walk reads the writer's view (the tick's guesses too). */ let writerView = false;

/** A row a list guess put where the truth has another (or none), with the
 * list's node and the row it replaced: reading the index is navigation;
 * what the setter reads of the row says whether its write is computed from
 * the guess (D-33). */ const placed = new WeakMap;

/** A hold whose staging the open user setter read from its draft. */ let draftRead = null;

function peek(e, n, t = 0) {
    if (writerView && guessed !== null && n.rr?.opt) return guessed(e);
    // An optimistic family's user draft composes on what the user sees.
        if (guessed !== null && n.rr?.opt && inDraft(n)) {
        if (userWrite) {
            // An action's read of a live guess is noted (#4788, D-33): core's
            // read does it outside a computation.
            // A presence read (mode 2) notes only a guess that changed presence (#4812).
            const r = guessed(e);
            if (t && context === null) {
                const o = t === 1 ? placed.get(n.v) : undefined;
                if (o !== undefined) {
                    const n = isWrappable(o[1]) ? o[1][e.Xe] : undefined;
                    if (isWrappable(r)) r !== n && placed.set(r, [ o[0], n ]); else if (!Object.is(r, n)) read(o[0]);
                }
                if (e.l & CONFIG_GUESS && (t === 1 || r === ABSENT !== (under(e) === ABSENT))) read(e);
            }
            return r;
        }
        // The derive writes the truth: it composes on the truth beneath a guess.
                if (e.l & CONFIG_GUESS) return under(e);
    }
    if (inDraft(n)) {
        if (e.ue === NOT_PENDING) return e.le;
        // A user setter that reads a held write joins its hold at its exit (D-33).
                if (t === 1 && userWrite && (e.l & (CONFIG_HELD | CONFIG_OVERRIDE)) === CONFIG_HELD) draftRead = txOf(e);
        return e.ue;
    }
    // A pass standing in for a refresh's re-ask (D-34) sees the committed value
    // of a held node in its untracked reads too (e.g. mapArray's row lookup),
    // matching `frameRead` so length and slots never tear (F-1).
        if (standing !== null && stoodIn(e, context)) return e.le;
    // Dev: a read after an await is reported by the trap, once per store
    // (core's per-node report is skipped under untrack).
        return tracking || false ? untrack(() => read(e)) : read(e);
}

function seed(e, n) {
    return e.c !== null ? DELEGATE : hasOwn.call(e.v, n) ? e.v[n] : ABSENT;
}

/** A chained target's node compares a read-through as the chain's value:
 * a guess the chain now says ends silently (A17, #3672). */ const chainEq = (e, n) => (t, r) => {
    const through = t => t === DELEGATE ? untrack(() => innerValue(e, n)) : t;
    return Object.is(through(t), through(r));
};

/** The chained store's raw value of `key` (ABSENT when not own). */ const innerValue = (e, n) => inner(e, () => valueOf(e.c[$STORE], n));

function nodeOf(e, n, t = seed(e, n)) {
    const r = e.n ??= Object.create(null);
    let o = r[n];
    if (o === undefined) {
        // The store's one-literal slot node (px/pxv wrap cache pre-shaped).
        o = r[n] = slot(e, t, e.c !== null ? chainEq(e, n) : Object.is, n);
        e.q = (e.q || 0) + 1;
        if (!hasOwn.call(e.v, n)) e.x = true;
        if (e.rr !== null) e.rr.live.add(e);
    }
    return o;
}

/** The reader linked the key-set node in this pass (store.ts
 * `observerHoldsContainer`). */ function holdsKeys(e) {
    const n = e.k;
    const t = getObserver();
    if (n === null || t === null || inDraft(e)) return false;
    const r = n.Ze;
    return r !== null && r.u === t && (!(t.R & REACTIVE_RECOMPUTING_DEPS) || r.Ne === t.de);
}

/** A target's node. A derived store's are the derive's own work: a write
 * to one during hydration's capture is no client write to hold (core
 * `captureWriteSnapshot`; the deep engine's leaves never reach it). */
// Observe: a target's first parent and key (the path attribution names it
// by), the root's declared name and loc.
const obsParent = storeParents;

function rootOf(e) {
    for (let n; (n = obsParent.get(e)) !== undefined; ) e = n[0];
    return e;
}

function noteParent(e, n, t) {
    const r = e?.[$STORE];
    if (r !== undefined && r !== n && !obsParent.has(r) && rootOf(n) !== r) obsParent.set(r, [ n, t ]);
}

function slot(e, n, t, r) {
    for (let n = e; n !== null && !n.d; n = n.u) n.d = true;
    const o = slotSignal(n, t, e, r, false);
    if (e.rr !== null) o.l |= CONFIG_NO_SNAPSHOT;
    // A node born on a record a live `affects()` mark covers inherits it.
        if (affectsHooks !== null) affectsHooks.ro(e, o, r);
    return o;
}

/** The engine's half of `affects(store)`: store/affects.ts walks with it,
 * so a program with stores that declares no mark carries no walk. A Box
 * value is not wrappable, so `target` drops it. */ GlobalQueue.so = {
    node: (e, n) => e.l && L.ix(n) !== -2 ? keyNode(e) : nodeOf(e, n),
    target: (e, n) => isStoreProxy(e) ? e[$STORE] : isWrappable(e) ? (n?.map ?? targets).get(e) : undefined,
    keys: keysOf,
    value: valueOf,
    sub: e => subChains.get(e)?.values() ?? [],
    view: e => void (writerView = e)
};

/** The logical value of `key` in the reader's frame (ABSENT when not own). */ function valueOf(e, n, t = 0) {
    if (e.l) {
        const r = L.ix(n);
        if (r !== -2) return L.value(e, r, t);
    }
    const r = e.n?.[n];
    const o = r !== undefined ? peek(r, e, t) : seed(e, n);
    return o === DELEGATE ? innerValue(e, n) : o;
}

function keysOf(e) {
    const n = e.n;
    if (e.r) {
        // Unwritten, no node off the raw: the raw's keys are the keys.
        if (!e.w && !e.x && e.c === null && e.k === null) return ownOf(e.v);
        const t = valueOf(e, "length");
        const r = [];
        for (let n = 0; n < t; n++) if (valueOf(e, n) !== ABSENT) r.push("" + n);
        r.push("length");
        // Non-index metadata (symbols, named keys) of the array.
                const meta = e => e !== "length" && !isIndex(e);
        for (const n of e.mk ??= Reflect.ownKeys(e.v).filter(meta)) if (valueOf(e, n) !== ABSENT) r.push(n);
        if (n !== null) for (const t of Reflect.ownKeys(n)) if (meta(t) && !hasOwn.call(e.v, t) && peek(n[t], e, 2) !== ABSENT) r.push(t);
        return r;
    }
    if (e.c !== null) {
        const t = keysOf(e.c[$STORE]).filter(n => valueOf(e, n) !== ABSENT);
        if (n !== null) for (const r of Reflect.ownKeys(n)) if (!t.includes(r) && valueOf(e, r) !== ABSENT) t.push(r);
        return t;
    }
    const t = ownOf(e.v);
    if (n === null || !(e.gone || e.x)) return t;
    const r = e.gone ? t.filter(t => n[t] === undefined || peek(n[t], e, 2) !== ABSENT) : t;
    const o = r.length;
    if (e.x) for (const t of Reflect.ownKeys(n)) if (!hasOwn.call(e.v, t) && peek(n[t], e, 2) !== ABSENT) r.push(t);
    return ordered(r, o);
}

/** A chained list's rows are the chain's while nothing of its own covers them. */ const CHAINED = [];

/** An optimistic family's lists (list.ts; optimistic.ts installs
 * it, so a bundle without optimistic stores carries none of it). */ let L = null;

const installList = e => void (L = e);

function keyNode(e) {
    if (e.k === null) {
        e.k = e.l ? slot(e, e.c !== null ? CHAINED : e.v, L.eq(e), $TRACK) : slot(e, 0, isEqual, $TRACK);
        if (e.rr !== null) e.rr.live.add(e);
    }
    return e.k;
}

/** An index (>= 0), "length" (-1), or neither (-2). */ function track(e) {
    if (!inDraft(e) && getObserver() !== null) {
        read(keyNode(e));
        if (e.ks) for (const [n, t] of e.ks) t.l & (CONFIG_GUESS | CONFIG_OVERRIDE) || n === question ? read(t) : e.ks.delete(n);
    }
}

/** One node write: core stages it. A derive's own write is its derive's
 * (held with it, or a lane's work) — `holdWithDerive`, as in store.ts. */ function put(e, n, t) {
    for (let n = e; n !== null && n.sv !== null; n = n.u) n.sv = null;
    if (directCommit) {
        n.le = typeof t === "function" ? t(n.le) : t;
        return;
    }
    // An optimistic family's user write is a guess (core's, per node: two
    // actions writing different keys never entangle); the derive's writes are
    // the truth beneath.
        if (guess !== null && userWrite && e.rr?.opt) {
        guess(n, t);
        (e.rr.g ??= new Set).add(n);
    } else {
        // A34 (3), #3612: a user write to a derivation another transaction
        // holds is the draft's prior state; the hold re-derives over it.
        if (userWrite && e.rr?.node && (n.l & (CONFIG_HELD | CONFIG_MANUAL_WRITE)) === CONFIG_HELD && txOf(n) !== flushTransaction) heldHit = e.rr.node;
        setSignal(n, t);
        if (e.dv !== null && n !== e.dv) setSignal(e.dv, e => e + 1);
        // The derive's write is a derivation; a user setter's a proposal.
                if (e.rr !== null) userWrite ? n.l |= CONFIG_MANUAL_WRITE : (n.l &= ~CONFIG_MANUAL_WRITE, 
        holdWithDerive(e, n));
        if (holdIn !== null && n.ue !== NOT_PENDING && !(n.l & (CONFIG_HELD | CONFIG_OVERRIDE))) holdNode(n, holdIn);
        // A continuation's write held with the derive: its readers re-run in
        // the hold's flush, staged with it (F-10; store.ts `notifyContainer`).
                if (!userWrite && !e.rr?.opt && flushTransaction === null && n.l & CONFIG_HELD) joinFuture(txOf(n));
    }
}

/** The hold a landing's writes into a guess-made row wait in. */ let holdIn = null;

// A plain store list's reconcile pass bumps its structure node once, at the
// end, not once per slot it writes (`reconcileTarget`).
let bumpFor = null;

let bumped = false;

// `cur`: the caller's draft read of the key (`curOf`), on a plain store.
function write(e, n, t, r = write) {
    // A user's write on a view of another store: remembered for the
    // derive's next answer; a list becomes the view's own.
    if (userWrite && e.c !== null && e.rr !== null && !e.rr.opt) e.r ? privatize(e) : overlays(e.rr).has(e) || overlays(e.rr).set(e, null);
    if (e.l) {
        const r = L.ix(n);
        if (r !== -2) return L.write(e, r, t);
    }
    // No write has moved this target off its raw: every node holds the seed.
        const o = e.n?.[n];
    if ((!e.w || o === undefined) && Object.is(seed(e, n), t)) return;
    if (t === ABSENT) e.gone = true;
    const i = o ?? nodeOf(e, n);
    let l = r !== write ? r : peek(i, e);
    if (l === DELEGATE) l = innerValue(e, n);
    // A guess of an object the truth beneath echoes is that object (#3672):
    // its end compares against the truth's live value, not a copy's identity.
        if (echo !== null && userWrite && e.rr?.opt && isWrappable(t)) {
        const e = i.l & CONFIG_GUESS ? under(i) : i.le;
        if (e !== t && echo(e, t)) t = e;
    }
    // A derive's landing on a guess is its truth even when the truth beneath
    // was already this (A18): the guess is judged with the rest of the
    // landing, not left over a key set the landing moved.
        if (Object.is(l, t) && (userWrite || !(i.l & CONFIG_GUESS))) {
        // A user write another action's guess already made is a read of that
        // guess: the setter depends on it landing (D-33).
        if (userWrite && guessed !== null && i.l & CONFIG_GUESS && context === null) read(i);
        return;
    }
    // A function value is set as itself, not run as an updater.
        put(e, i, typeof t === "function" ? () => t : t);
    e.w = true;
    const s = e.h?.[n];
    if (s !== undefined) put(e, s, t !== ABSENT);
    // Structure: membership for records; position is content for arrays.
        if (e.k !== null && !e.l && (e.r ? n !== "length" : l === ABSENT || t === ABSENT)) {
        if (bumpFor === e) return void (bumped = true);
        // A key a guess adds to or takes from a record is that key's slot (point
        // of write): the key node another action's guess carries is not a slot
        // the two share (D-33). This action's bump goes to a key node of its
        // own, which the readers read beside it.
                let n = e.k;
        if (userWrite && guess !== null && !e.r && e.rr?.opt && n.l & CONFIG_GUESS && n.T.ce !== question) {
            const t = e.ks ??= new Map;
            let r = t.get(question);
            if (r === undefined) {
                t.set(question, r = slot(e, 0, isEqual, $TRACK));
                forEachDependent(n, e => link(r, e));
            }
            n = r;
        }
        put(e, n, e => e + 1);
    }
}

// ---------------------------------------------------------------------------
// derived stores: ported from store.ts as-is (they speak core nodes only)
function linkedTo(e, n) {
    for (let t = n.o; t !== null; t = t.t) if (t.u === e) return true;
    return false;
}

/** Does `n` read `c`, through any chain of computations? Only a chain of
 * nodes above `c` can reach it, so the walk stops at `c`'s height (a signal
 * has no height and ends it too). */ function feeds(e, n) {
    for (let t = e.C; t; t = t.G) {
        const e = t.S;
        if (e === n || e.he > n.he && feeds(e, n)) return true;
    }
    return false;
}

/** store.ts `pullFamily`: bring the derive up to date before serving. */
/** The optimistic engine's judgement (optimistic.ts): the family's
 * guesses stand in for its flight (A17). */ let stands = () => false;

/** A pass in a frame's hold served a list guess's values like lane work
 * (#4561): its reads of guessed leaves this pass are the guess. */ let serving = null;

let standing = null;

/** optimistic.ts: `node` is a held leaf the pass `c` reads as committed,
 * standing in for a refresh's re-ask (D-34). Asked only while `standing`. */ let stoodIn;

function installStands(e, n) {
    stands = e;
    stoodIn = n;
}

function pullFamily(e) {
    const n = e.rr.node;
    if (n === null || inDraft(e)) return;
    // A reader the derive itself reads through (its row handed back into its
    // own source, #4970 / #4972) is the derive's input, not its reader: it
    // reads the leaves as the derive last wrote them, like any signal. Pulling
    // or linking the derive from it would be a cycle.
        const t = context;
    if (t?.o && feeds(n, t)) return;
    if (n.m & (STATUS_PENDING | STATUS_ERROR) || n.l & CONFIG_STAGED_ERROR) {
        // Guesses that stand in for the flight (A17) are the display: a reader
        // is served the leaves and does not suspend on the derive.
        if (verdict === null && n.m & STATUS_PENDING) {
            const n = stands(e);
            if (n) return void (n === 2 ? serving = context : n === 3 && (standing = context));
        }
        if (t !== null && t.i === EFFECT_RENDER && n.m & STATUS_PENDING && n.l & CONFIG_HELD && flushTransaction !== txOf(n) && !linkedTo(t, n)) return;
        if (t?.C !== undefined && n.l & CONFIG_STAGED_ERROR) link(n, t);
        if (observeFlightHook && n.l & CONFIG_VERDICT && !(n.R & EFFECT_RENDER << 21) && tracking) for (let e = n.C; e; e = e.G) if (e.S.m & STATUS_PENDING) read(e.S);
        read(n);
    } else {
        let t = context;
        if (t?.Qe) t = t.Ke;
        if (t) pullComputed(n, t);
        untrack(() => read(n));
        if (observeFlightHook && n.l & CONFIG_VERDICT && !(n.R & EFFECT_RENDER << 21) && tracking) {
            const t = e.rr;
            t.w = 0;
            for (let e = n.C; e; e = e.G) if (e.S.m & STATUS_PENDING) t.w = 1, read(e.S);
        }
    }
}

/** store.ts `holdWithDerive`: a derive's staging is its derive's. */ function holdWithDerive(e, n) {
    const t = e.rr.node;
    if (laneStageHook && passLane !== null && n.ue !== NOT_PENDING && !(n.l & CONFIG_OVERRIDE)) {
        const t = passLane;
        list(n, t);
        n.l |= CONFIG_OVERRIDE;
        // A leaf's notified readers re-derive as the lane's work, as `laneDirty` marks them.
                if (n !== e.k) for (let e = n.o; e !== null; e = e.t) {
            const n = e.u;
            const r = n.T?.Re;
            if (r?.P ? r === t || r.nn !== null && r.nn === t.nn || n.R & REACTIVE_ZOMBIE : n.i) n.R |= REACTIVE_LANE_DIRTY;
        }
        return;
    }
    if (t !== null && t.l & CONFIG_HELD && n.ue !== NOT_PENDING && !(n.l & (CONFIG_HELD | CONFIG_OVERRIDE))) {
        holdNode(n, txOf(t));
        n.T.Ve = t.T.Ve;
    }
}

/** A held adoption's slot whose old and new values are the same row that
 * nothing had proxied when the adoption ran: paired at its first read, as
 * the adoption would have paired it (#3712, store.ts `adoptChild`). One
 * target over the old raw, the new raw's differing leaves staged on it
 * under the same hold; the slot reads as unchanged, so the row's own
 * leaves decide (`id` the same in both frames holds no one, #3706). */ function pairLate(e, n) {
    const t = n.le;
    const r = n.ue;
    const o = e.rr;
    const i = e.r ? o.key : null;
    if (e.s || i === undefined || !isWrappable(t) || !isWrappable(r) || Array.isArray(t) !== Array.isArray(r) || protoOf(t) !== protoOf(r) || i !== null && i(t) !== i(r) || o.map.has(t) || o.map.has(r)) return;
    // A raw in both frames (rows swapped or reordered) is its own row.
        for (const n of Reflect.ownKeys({
        ...e.v,
        ...e.n
    })) {
        const o = e.n[n];
        const i = o ? o.le : e.v[n];
        if (i === r || (o && o.ue !== NOT_PENDING ? o.ue : i) === t) return;
    }
    if (!stageRow(o, t, r, n)) return;
    // The slot itself is unchanged: no longer held.
        n.ue = NOT_PENDING;
    n.l &= ~CONFIG_HELD;
}

/** One target over the old raw, the new raw's differing leaves staged on it
 * under `node`'s hold. Another store's row is not this store's to stage on:
 * the write stays in the view (CS-R4). */ function stageRow(e, n, t, r) {
    const o = wrap(n, e)[$STORE];
    if (o.rr !== e) return false;
    const i = r.T;
    for (const e of Reflect.ownKeys({
        ...n,
        ...t
    })) {
        const r = hasOwn.call(t, e) ? t[e] : ABSENT;
        if (!Object.is(hasOwn.call(n, e) ? n[e] : ABSENT, r)) {
            const n = nodeOf(o, e);
            n.ue = r;
            holdNode(n, i.Re);
            n.T.Ve = i.Ve;
        }
    }
    o.w = o.gone = true;
    return true;
}

function storeRunDirect(e) {
    const n = directCommit;
    directCommit = true;
    try {
        e();
    } finally {
        directCommit = n;
    }
}

/** A draft assignment: an array's length follows its indices. */ function writeSlot(e, n, t) {
    if (e.r) {
        const r = valueOf(e, "length");
        if (n === "length") {
            for (let n = t; n < r; n++) write(e, n, ABSENT);
        } else if (isIndex(n)) {
            if (+n >= r) write(e, "length", +n + 1);
        }
    }
    write(e, n, t);
}

/** An optimistic family with a guess out. */ function famGuessing(e) {
    if (e.g) for (const n of e.g) if (carries(n)) return true;
    return false;
}

/** A property defined through a draft with a getter or non-default attributes. */ class Box {
    d;
    constructor(e) {
        this.d = e;
    }
}

const carries = e => e != null && (e.l & CONFIG_OVERRIDE) !== 0;

function hasGuess(e) {
    if (carries(e.k)) return true;
    if (e.n !== null) for (const n of Reflect.ownKeys(e.n)) if (carries(e.n[n])) return true;
    return false;
}

/** Pollution guard; `constructor` withheld from drafts only (#4670). */ const polluting = (e, n) => n === "__proto__" || n === "prototype" || n === "constructor" && inDraft(e);

const protoOf = Object.getPrototypeOf;

const arraySlice = Array.prototype.slice;

/** A whole-list copy (`mapArray`'s `slice(0)`) reads each slot once: the
 * spec's `slice` asks presence (`has`) first, a second read per slot. */ function storeSlice(e, n) {
    if (e || n !== undefined) return arraySlice.call(this, e, n);
    const t = this[$STORE], r = this.length, o = new Array(r), 
    // A plain list: a slot with a node is the get trap's read, without the
    // trap (its other arms are a family's, a draft's, or an observer-less
    // read's witness and dev checks).
    i = tracking && context !== null, l = t.rr === null && t.c === null && (!i || standing === null) && (getObserver() !== null || (verdict === null || affectsHooks === null) && true) && !inDraft(t);
    for (let e = 0, n, s; e < r; e++) {
        if (l && (s = t.n?.[e]) !== undefined) {
            n = i ? read(s) : peek(s, t, 1);
            if (n === null || typeof n !== "object") {
                if (n !== ABSENT) {
                    o[e] = n;
                    continue;
                }
            } else if (s.pxv === n) {
                o[e] = s.px;
                continue;
            } else if (!(n instanceof Box)) {
                const r = child(t, n);
                if (signalHook !== null) noteParent(r, t, e);
                o[e] = s.px = r;
                s.pxv = n;
                continue;
            }
        }
        if ((n = this[e]) !== undefined || e in this) o[e] = n;
    }
    return o;
}

function frameRead(e, n, t) {
    let r;
    // A pass a refresh's re-ask holds while guesses stand in (D-34 ¶3, A17)
    // sees the screen plus the guesses: a leaf another write holds is its
    // committed value, read as a stale reader of that hold (A15, #4887).
        if (standing !== null && t && stoodIn(n, context)) link(n, context), staleReader(context, txOf(n)), 
    r = n.le; else r = t ? read(n) : peek(n, e, 1);
    if (serving !== null && serving === context && n.l & CONFIG_GUESS) r = guessed(n);
    return r;
}

/** `Reflect.ownKeys` of a plain raw, several times faster on a fast-mode
 * object (same order: names, then symbols). */ const ownOf = e => {
    const n = Object.getOwnPropertyNames(e), t = Object.getOwnPropertySymbols(e);
    return t.length ? n.concat(t) : n;
};

const NONE = Object.create(null);

const isIndex = e => typeof e === "string" && "" + (+e >>> 0) === e;

/** Keys appended at `at` come from a node record, so its index keys come
 * first; when there are any, they belong among or before the raw's keys,
 * so list the keys as a plain object does (`Reflect.ownKeys` order). */ const ordered = (e, n) => isIndex(e[n]) ? Reflect.ownKeys(Object.fromEntries(e.map(e => [ e, 0 ]))) : e;

/** A record's prototype in the reader's frame: a node once a reader of a
 * class member tracks it or a reconcile swaps it (A29, #3706). */ const protoNode = e => e.o ??= slot(e, protoOf(e.v), Object.is, "[[Prototype]]");

const protoNow = e => e.o ? peek(e.o, e) : protoOf(e.v);

/** The record's keys as the `ownKeys` trap answers them; a merge or omit
 * view calls it directly (types.ts `storeKeys`): the Proxy's invariant
 * checks cost twice the trap. */ function ownKeysOf(e) {
    if (e.c !== null) return CHAIN.ownKeys({
        [$S]: e
    });
    if (verdict !== null && affectsHooks !== null && getObserver() === null) affectsHooks.io(e, undefined);
    if (e.rr !== null) pullFamily(e);
    track(e);
    return keysOf(e);
}

installStoreKeys(ownKeysOf);

const BASE = {
    get(e, n, t) {
        const r = e[$S];
        // A marked view is witnessed where it is read, not at its source.
                if (verdict !== null && affectsHooks !== null && getObserver() === null) affectsHooks.io(r, typeof n === "symbol" ? undefined : n);
        if (r.c !== null) return CHAIN.get(e, n, t);
        // Brands are symbols: a string key skips their checks.
                const o = typeof n === "symbol";
        if (o) {
            if (n === $STORE) return r;
            if (n === $PROXY) return t;
            // Brands a store is not: no node (a merge/omit asks for its record).
                        if (n === $TARGET || n === $RECORD) return undefined;
            if (n === $REFRESH) return r.rr?.node ?? undefined;
        }
        if (r.rr !== null) pullFamily(r);
        if (o && n === $TRACK) return track(r), undefined;
        const i = tracking && context !== null && !inDraft(r);
        let l = r.n?.[n];
        if (r.l && !o) {
            const e = L.ix(n);
            if (e !== -2) return L.get(r, e, i);
        }
        if (l === undefined) {
            const e = hasOwn.call(r.v, n);
            // Pollution guard; `constructor` withheld from drafts only (#4670).
                        if (!e && polluting(r, n)) return undefined;
            // Accessors and prototype members run against the proxy.
                        let o = r.v;
            if (!e && !r.r && (r.o || protoOf(r.v) !== Object.prototype)) o = (i ? read(protoNode(r)) : protoNow(r)) ?? NONE;
            if (e ? !i && lookupGetter.call(r.v, n) !== undefined : n in o) {
                const e = Reflect.get(o, n, t);
                return typeof e === "function" ? e === arraySlice ? storeSlice : e : child(r, e);
            }
            if (!i) {
                if (!e) return undefined;
                const t = child(r, r.v[n]);
                if (signalHook !== null) noteParent(t, r, n);
                return t;
            }
            // An own accessor seeds its node as its descriptor, so the tracked
            // reader holds a node a data write replaces (#3949).
                        l = nodeOf(r, n, e && lookupGetter.call(r.v, n) !== undefined ? new Box(Object.getOwnPropertyDescriptor(r.v, n)) : seed(r, n));
        }
        if ((l.l & (CONFIG_HELD | CONFIG_GUESS)) === CONFIG_HELD && r.rr !== null) pairLate(r, l);
        const s = frameRead(r, l, i);
        if (s === null || typeof s !== "object") 
        // A removed own key reads what the prototype says (#4674 ruling).
        return s !== ABSENT ? s : polluting(r, n) ? undefined : Reflect.get(protoOf(r.v) ?? {}, n, t);
        if (l.pxv === s) return reach(r, l.px);
        if (s instanceof Box) return s.d.get ? s.d.get.call(t) : child(r, s.d.value);
        const u = child(r, s);
        if (signalHook !== null) noteParent(u, r, n);
        l.px = u;
        l.pxv = s;
        return u;
    },
    has(e, n) {
        const t = e[$S];
        if (t.c !== null) return CHAIN.has(e, n);
        if (verdict !== null && affectsHooks !== null && getObserver() === null) affectsHooks.io(t, n);
        if (n === $STORE || n === $PROXY || n === $TRACK) return true;
        if (t.rr !== null) pullFamily(t);
        if (t.l) {
            const e = L.ix(n);
            if (e !== -2) return L.has(t, e, !inDraft(t) && getObserver() !== null);
        }
        if (!inDraft(t) && getObserver() !== null) {
            const e = t.h ??= Object.create(null);
            if (e[n] === undefined) {
                // Presence without the value (an accessor is not run for `in`).
                const r = t.n?.[n];
                // A staged value: presence mirrors it, committed and staged in the
                // same flush or hold, so a pass reads one frame for both (#4887).
                                const o = r !== undefined && !(r.l & CONFIG_OVERRIDE) && r.ue !== NOT_PENDING;
                const i = o ? r.le !== ABSENT : r !== undefined ? peek(r, t, 2) !== ABSENT : hasOwn.call(t.v, n);
                const l = e[n] = slot(t, i, isEqual, n);
                if (o && r.ue !== ABSENT !== i) {
                    l.ue = !i;
                    const e = r.T?.Re;
                    if (e) list(l, e), l.l |= r.l & CONFIG_HELD; else queuePendingNode(l);
                }
                t.q = (t.q || 0) + 1;
                if (t.rr !== null) t.rr.live.add(t);
            }
            return read(e[n]);
        }
        if (t.n?.[n] === undefined) return n in t.v;
        const r = valueOf(t, n, 2);
        return r !== ABSENT || !hasOwn.call(t.v, n) && n in t.v;
    },
    ownKeys: e => ownKeysOf(e[$S]),
    getOwnPropertyDescriptor(e, n) {
        const t = e[$S];
        if (t.c !== null) return CHAIN.getOwnPropertyDescriptor(e, n);
        if (verdict !== null && affectsHooks !== null && getObserver() === null) affectsHooks.io(t, n);
        if (t.r && n === "length") return {
            value: valueOf(t, n),
            writable: true,
            enumerable: false,
            configurable: !Array.isArray(e)
        };
        // An enumerator already holds the key set (`k`) this pass: it reads the
        // frame, no presence node (#3664). A descriptor read alone tracks
        // presence (R13).
                const r = holdsKeys(t) || BASE.has(e, n) ? valueOf(t, n) : ABSENT;
        if (r === ABSENT) return undefined;
        if (r instanceof Box) return r.d.get || r.d.set ? {
            ...r.d,
            configurable: true
        } : {
            ...r.d,
            value: child(t, r.d.value),
            configurable: true
        };
        const o = Object.getOwnPropertyDescriptor(t.v, n);
        if (o && (o.get || o.set)) return o.configurable = true, o;
        return {
            value: child(t, r),
            writable: true,
            enumerable: o ? o.enumerable : true,
            configurable: true
        };
    },
    defineProperty(e, n, t) {
        const r = e[$S];
        if (!inDraft(r)) return true;
        if (n === "__proto__") return true;
        // A plain data property is a write; anything else is boxed whole into
        // the slot (staged with the frame like any value).
                if (!t.get && !t.set && t.enumerable !== false && t.writable !== false) writeSlot(r, n, held(r, t.value)); else write(r, n, new Box(t.get || t.set ? t : {
            ...t,
            value: unwrapStore(t.value)
        }));
        return true;
    },
    set(e, n, t) {
        const r = e[$S];
        if (!inDraft(r)) return true;
        if (n === "__proto__") return true;
        // #4808: a nested write through a store still loading its first answer
        // is dropped, as a write to that store is (A25); the chain stays.
                if (r.c !== null && r.c[$STORE].rr?.node?.m & STATUS_UNINITIALIZED) return true;
        if (r.s) return rawStore(t), writeSlot(r, n, t), true;
        // #4845: a derive's draft write of another store's proxy chains the
        // key to it, as the return form does (CS-R3/CS-R5).
        // The chain's own child put back at its key is the value the chain
        // shows there (#3672: a guess equal to the truth).
                const o = r.c !== null && isStoreProxy(t) && unwrapStore(t) === valueOf(r.c[$STORE], n) ? t[$STORE].v : held(r, t);
        // A derive's new child over a child carrying guesses: the truth lands
        // into it, so the guesses re-base over it (D-34, #4336).
                if (r.rr?.opt && !userWrite && guessed !== null && isWrappable(o)) {
            const e = valueOf(r, n);
            let t = isWrappable(e) ? r.rr.map.get(e) : undefined;
            const i = r.rr.key;
            const l = i ? i(o) : undefined;
            if (t === undefined || t.r !== Array.isArray(o) || !famGuessing(r.rr) || r.l && l !== undefined && keyAt(i, t) !== l) {
                // A keyed row: paired by key with the guessed row it answers
                // (#4329, store/optimistic.ts `pairRows`).
                t = undefined;
                if (l !== undefined) for (const e of r.rr.live) if (e !== r && e.r === Array.isArray(o) && hasGuess(e) && i(e.p) === l) {
                    t = e;
                    break;
                }
            }
            if (t !== undefined) {
                reconcileStore(t.p, o, r.rr.key ?? null, 0);
                if (e !== t.v) writeSlot(r, n, t.v);
                return true;
            }
            // A row another store's guess lent as it is (a chain to that store's
            // proxy, not a copy) keeps it when the landing returns its key (Q-D):
            // the lent row takes the server object as its truth, so a guess of
            // that store's still out on the row shows until its action ends
            // (F-11, #4902).
                        if (l !== undefined && r.l && carries(r.k)) for (const e of L.screen(r)) {
                const t = isWrappable(e) ? r.rr.map.get(e)?.c : null;
                if (t && i(t) === l) return reconcileStore(t, o, i, 0), writeSlot(r, n, chainSlot(r, t)), 
                true;
            }
        }
        writeSlot(r, n, o);
        return true;
    },
    deleteProperty(e, n) {
        const t = e[$S];
        if (inDraft(t)) write(t, n, ABSENT);
        return true;
    },
    getPrototypeOf: e => protoNow(e[$S]),
    setPrototypeOf: () => false
};

/** A chained target's traps: a key with no own value reads the chained
 * store's proxy (its identity, its nodes: inner writes flow with no
 * re-derive, #2941); a switch of chain notifies through `cv`. */
/** A read through the chain. A user's draft composes on what the user
 * sees: the chain's own guesses too (the writer's view, #3672 shadow). */ const inner = (e, n) => {
    if (!inDraft(e)) return n();
    const t = writerView;
    writerView ||= userWrite;
    try {
        return untrack(n);
    } finally {
        writerView = t;
    }
};

function chainTracked(e) {
    if (inDraft(e) || getObserver() === null) return false;
    read(e.cv ??= slot(e, 0, isEqual, $PROXY));
    return true;
}

function chainHas(e, n) {
    if (n === $STORE || n === $PROXY || n === $TRACK) return true;
    if (e.rr !== null) pullFamily(e);
    const t = chainTracked(e);
    if (e.l) {
        const r = L.ix(n);
        if (r !== -2) return L.has(e, r, t);
    }
    let r = e.n?.[n];
    if (r === undefined && t) r = nodeOf(e, n);
    const o = r === undefined ? DELEGATE : t ? read(r) : peek(r, e);
    return o === DELEGATE ? inner(e, () => n in e.c) : o !== ABSENT;
}

function chainGet(e, n, t) {
    if (n === $STORE) return e;
    if (n === $PROXY) return t;
    if (n === $REFRESH) return e.rr?.node ?? undefined;
    if (e.rr !== null) pullFamily(e);
    const r = chainTracked(e);
    if (n === $TRACK) return track(e), inner(e, () => e.c[$TRACK]);
    if (e.l) {
        const t = L.ix(n);
        if (t !== -2) return L.get(e, t, r);
    }
    let o = e.n?.[n];
    // A prototype member (an array method) is the chained store's.
        const i = e.c[$STORE];
    if (o === undefined && !hasOwn.call(i.v, n) && i.n?.[n] === undefined && n in i.v) return e.c[n];
    if (o === undefined && r) o = nodeOf(e, n);
    const l = o === undefined ? DELEGATE : r ? read(o) : peek(o, e);
    // A guess over the chain: its reader also hears the chain, so a guess
    // that ends silently (equal through the chain, A17) leaves it listening.
        if (r && l !== DELEGATE && o.l & CONFIG_GUESS) inner(e, () => e.c[n]);
    if (l === DELEGATE) {
        const t = inner(e, () => e.c[n]);
        return e.rr !== null && isStoreProxy(t) && t[$STORE].rr !== e.rr ? subChain(e, n, t) : t;
    }
    return l === ABSENT ? undefined : child(e, l);
}

const CHAIN = {
    get: (e, n, t) => chainGet(e[$S], n, t),
    has: (e, n) => chainHas(e[$S], n),
    ownKeys(e) {
        const n = e[$S];
        if (n.rr !== null) pullFamily(n);
        if (chainTracked(n)) track(n), Reflect.ownKeys(n.c);
        return keysOf(n);
    },
    getOwnPropertyDescriptor(e, n) {
        const t = e[$S];
        if (t.r && n === "length") return {
            value: valueOf(t, n),
            writable: true,
            enumerable: false,
            configurable: false
        };
        if (!chainHas(t, n)) return undefined;
        return {
            value: chainGet(t, n, t.p),
            writable: true,
            enumerable: true,
            configurable: true
        };
    }
};

/** A chained target's child read through the chain is this family's own
 * proxy, chained to the inner child: a write through it stays in this store
 * (#2932, each level its own proxies). */ const subChains = new WeakMap;

const rowChains = new WeakMap;

/** The raws a chain reads through: no data of their own (an echo compares
 * them by identity, optimistic.ts). */ const chainRaws = new WeakSet;

const chainedRaw = e => e === DELEGATE || chainRaws.has(e);

function subChain(e, n, t) {
    let r = subChains.get(e);
    if (r === undefined) subChains.set(e, r = new Map);
    const o = t[$STORE].r;
    // A list's row is the source row's view wherever it sits: identity
    // follows the row (CS-R2), so a reorder moves it. A record's child is
    // the key's.
        let i;
    if (e.r && (i = rowChains.get(e)) === undefined) rowChains.set(e, i = new WeakMap);
    let l = i !== undefined ? i.get(t) : r.get(n);
    // A guessed row of the source row's key becomes its view (#5136).
        if (!l && e.l && i) l = L.pair(e, t, i);
    if (l === undefined || l.r !== o) {
        const n = o ? [] : {};
        chainRaws.add(n);
        wrapStore(n, e.rr, e);
        l = e.rr.map.get(n);
        if (i !== undefined) i.set(t, l);
    }
    if (r.get(n) !== l) r.set(n, l);
    // A list a user's write made a private copy stays one (`privatize`).
        if (l.c !== null || !l.w) chainTo(l, t);
    return l.p;
}

/** A derived store seeded with another store reads it through live. */ const chainStore = (e, n) => chainTo(e[$STORE], n);

function chainTo(e, n) {
    if (e.c === n) return;
    const t = e.c;
    e.c = n;
    giveWay(e, t === null);
}

/** Own values give way to the chain's (a guess or a pending write too). */ function giveWay(e, n) {
    if (e.n !== null) for (const n of Reflect.ownKeys(e.n)) put(e, e.n[n], () => DELEGATE);
    if (e.l ? e.k !== null : n && e.k !== null) put(e, e.k, e.l ? () => CHAINED : e => e + 1);
    if (e.cv !== null) put(e, e.cv, e => e + 1);
}

/** A user's writes on a derived store's view of another store, by target:
 * the chain a list left to take them (`privatize`), else null. */ const overlays = e => e.ov ??= new Map;

/** The derive answered with the store again: the answer replaces what a
 * user wrote on its view, under `e` (CS-R4). */ function answered(e) {
    const n = e.rr.ov;
    if (n === undefined || userWrite) return;
    for (const [t, r] of n) {
        let o = t;
        while (o !== null && o !== e) o = o.u;
        if (o === null) continue;
        n.delete(t);
        if (t.c === null) r !== null && chainTo(t, r); else giveWay(t, true);
    }
}

/** A user's write to a list read through a chain: the list is the view's
 * own from here (its rows still the source rows' views), so the source's
 * later inserts and removals leave no hole in it. */ function privatize(e) {
    const n = e.c[$STORE];
    overlays(e.rr).set(e, e.c);
    unchain(e, t => {
        const r = valueOf(n, t);
        return isWrappable(r) && !n.s && !isRawValue(r) ? unwrapStore(subChain(e, t, child(n, r))) : r;
    });
}

/** A family slot holding another store: a raw of this family's, chained
 * to it (#2864, #4845). */ function chainSlot(e, n, t = true) {
    // One raw per chained store in a family: two slots holding one store
    // are one row (an alias stays an alias).
    const r = e.rr.cm ??= new WeakMap;
    let o = r.get(n);
    if (o === undefined) {
        r.set(n, o = Array.isArray(n) ? [] : {});
        chainRaws.add(o);
        wrapStore(o, e.rr, e);
        chainTo(e.rr.map.get(o), n);
    } else if (t) {
        // Written again: the store's view anew (a private list re-chains).
        const t = e.rr.map.get(o);
        chainTo(t, n);
        answered(t);
    }
    return o;
}

/** Leave the chain: every key takes the value it showed as its own. */ function unchain(e, n = n => valueOf(e.c[$STORE], n)) {
    const t = e.c[$STORE];
    const fix = (e, t) => {
        if (e.le === DELEGATE) e.le = n(t);
        if (e.ue === DELEGATE) e.ue = n(t);
    };
    if (e.n !== null) for (const n of Reflect.ownKeys(e.n)) fix(e.n[n], n);
    // A list's rows are its arrangement's, not nodes.
        const row = n => e.l && L.ix(n) !== -2;
    for (const n of keysOf(t)) if (e.n?.[n] === undefined && !row(n)) fix(nodeOf(e, n), n);
    // A seed key the chain lacks reads absent too.
        for (const n of ownOf(e.v)) if (e.n?.[n] === undefined && !row(n)) nodeOf(e, n, ABSENT);
    if (e.l) L.unchain(e, keysOf(t), n);
    e.c = null;
    e.w = e.gone = true;
 // its nodes hold the chain's values, not the raw's
        if (e.cv !== null) put(e, e.cv, e => e + 1);
}

function replace(e, n) {
    if (n === e.v && e.n === null && e.k === null) return;
    for (const t of keysOf(e)) if (!hasOwn.call(n, t)) write(e, t, ABSENT);
    for (const t of ownOf(n)) write(e, t, e.s ? n[t] : held(e, n[t]));
}

const ASYNC_SETTER = "[ASYNC_STORE_SETTER] Store setter callback returned a Promise. A store setter is a synchronous transaction: " + "the draft closes when the callback returns, so writes after an `await` are lost. " + "Move the await into an action() and call the setter from there.";

function devGuardStoreSetterResult(e) {
    if (e == null || typeof e !== "object" && typeof e !== "function") return;
    if (typeof e.then !== "function") return;
    emitDiagnostic({
        code: "ASYNC_STORE_SETTER",
        kind: "write",
        severity: "error",
        message: ASYNC_SETTER,
        ownerId: context?.id,
        ownerName: context?._name,
        data: {
            operation: "setStore"
        }
    });
    throw new Error(ASYNC_SETTER);
}

function storeSetter(e, n, t = true) {
    if (writeHook !== null) writeHook(e);
    const r = userWrite;
    userWrite = t;
    const o = L === null ? 0 : L.mark();
    const i = e[$STORE];
    scopes.push(scopeOf(i));
    writing++;
    const l = session, s = i.ws;
    i.ws = session = ++sessions;
    let u;
    try {
        u = n(e);
        // The sync writes stand (they notified); a thenable is the async-setter
        // mistake, thrown before any adoption (store.ts `storeSetter`).
                if (false && t) ;
        if (u !== undefined && u !== e && isWrappable(u)) {
            const n = e[$STORE];
            // A user's returned value is a shallow diff on every store: the
            // keyed diff is the derive's. On an optimistic store it is the guess,
            // one write per key or index that differs (D-33); rows the setter
            // carried over are the store's own.
                        replace(n, unwrapStore(u));
        }
    } finally {
        // The writes made stand, as a record's do when the setter throws.
        if (L !== null) L.close(o);
        if (! --writing && draftRead !== null) joinFuture(draftRead), draftRead = null;
        scopes.pop();
        session = l;
        i.ws = s;
        userWrite = r;
    }
    const f = heldHit;
    if (f !== null && writing === 0) {
        heldHit = null;
        if (!(f.R & REACTIVE_DIRTY)) {
            f.R = f.R & ~REACTIVE_CHECK | REACTIVE_DIRTY;
            insertIntoHeap(f, dirtyQueue);
            schedule();
        }
    }
}

let heldHit = null;

function makeStore(e, n, t) {
    const r = unwrapStore(e);
    if (n) {
        if (Array.isArray(r)) for (const e of r) rawStore(e); else for (const e in r) rawStore(r[e]);
    }
    const o = wrap(r);
    // Dependency edges (store/edges.ts): the root is named like a plain signal.
        if (signalHook !== null) signalHook(o[$STORE]);
    if (n) o[$STORE].s = true;
    return [ o, e => storeSetter(o, e) ];
}

/** A shallow store's record is raw by contract (types.ts `markRawOne`); a
 * store placed in it stays a store. */ function rawStore(e) {
    if (!isWrappable(e) || isStoreProxy(e)) return;
    markRaw(e);
}

/** A list answering a derived store seeded with a record (a seedless
 * derive's `{}`): the root becomes a list, over a raw of its own. */ function listRoot(e) {
    const n = e[$STORE];
    if (!n.r && n.c === null) {
        n.rr.map.set(n.v = [], n);
        n.r = true;
        if (n.l = !!n.rr.opt) L.root(n);
    }
}

/** Keyed merge of `next` into the store (inside a setter). */ function reconcileStore(e, n, t, r = 1) {
    return reconcileTarget(e[$STORE], n, t, r);
}

// Descend only where a proxy exists below: a subtree nobody read has no
// identity or readers to keep, so the new value just takes the slot.
let sentFor = null;

let sentSet = null;

/** `pv` is re-sent elsewhere in `next`, the parent's new value. */ function resent(e, n, t) {
    if (e.r) {
        // A Set costs more to build than a short list costs to scan.
        if (n.length < 9) return n.includes(t);
        if (sentFor !== n) sentFor = n, sentSet = new Set(n);
        return sentSet.has(t);
    }
    for (const e in n) if (n[e] === t) return true;
    return false;
}

/** The draft's value of a key: the raw's while no write moved it. */ const curOf = (e, n) => !e.w && e.c === null ? seed(e, n) : valueOf(e, n);

/** A row no write moved off its raw keys by the raw (no proxy read). */ function keyOf(e, n, t) {
    if (!isWrappable(t)) return undefined;
    const r = e.get(t);
    return r !== undefined && (r.w || r.c !== null) ? keyAt(n, r) : n(t);
}

/** A written row's key: a named key (`reconcile(v, "id")`, its keyFn
 * carries the name) is read off the draft, not through the proxy, unless
 * it is an object or the prototype may answer it. */ function keyAt(e, n) {
    const t = e.k;
    if (t !== undefined && n.c === null && n.o === null) {
        const e = valueOf(n, t);
        if (e === ABSENT ? !(t in n.v) : e === null || typeof e !== "object") return e === ABSENT ? undefined : e;
    }
    return e(n.p);
}

/** The source last merged into a plain store's row, re-sent and nothing
 * written since: the row stays, with nothing to diff. */ const kept = (e, n, t, r, o) => e.rr === null && t.get(r)?.sv === o && !t.has(o) && !resent(e, n, r);

function merge(e, n, t, r, o, i, l) {
    // The same raw re-sent over a row a write moved off it: back to the raw.
    if (o === i) {
        if (isWrappable(i)) {
            const n = t.get(o);
            if (n?.w) n.ws = e.ws, reconcileTarget(n, i, r, 0), n.w = false;
        }
        return i;
    }
    if (typeof i !== "object" || i === null) return i;
    // A row nothing ever wrapped has no identity or readers to keep.
        if (e.rr === null && t.get(o) === undefined && !isStoreProxy(i)) return i;
    if (kept(e, n, t, o, i)) return o;
    // A store inside a derive's value: the slot chains to it (#2864).
        if (e.rr !== null && isStoreProxy(i) && i[$STORE].rr !== e.rr) return chainSlot(e, i);
    if (isStoreProxy(i) && isStoreProxy(i = held(e, i))) return i;
    if (o === i || !isWrappable(o) || !isWrappable(i) || Array.isArray(o) !== Array.isArray(i)) return i;
    const s = t.get(o);
    // A raw already wrapped, or re-sent at another slot, is its own row:
    // identity travels with the raw (#4001).
    // (A row chained to a store is that store's alias, never a plain row's.)
        if (s === undefined || s.c !== null || t.has(i) || resent(e, n, o)) return i;
    // A keyed diff of a plain store does not walk a value nothing below ever
    // read through a node (a proxy alone, read untracked): the slot takes the
    // new raw whole and a capture may detach (#2902, the pruning contract).
    // A list row matched by key keeps its proxy and is merged one level; its
    // node-less children are still swapped whole (#5220). Positional and
    // derived diffs adopt.
        if (!s.d && r !== null && e.rr === null && !l) return i;
    // `paired`: the list pass already matched the two rows' keys.
        if (r !== null && !l) {
        const e = s.w || s.c !== null ? keyAt(r, s) : r(o);
        if (e !== undefined && e !== r(i)) return i;
    }
    // The same source re-sent over a row it was merged into, untouched since:
    // nothing to diff (the identity skip a written row lost its raw for).
        s.ws = e.ws;
    reconcileTarget(s, i, r, 0);
    if (e.rr === null) s.sv = i;
    return o;
}

function reconcileTarget(e, n, t, r) {
    const o = e.p;
    // A derive returned a store: chain to it (#2941); a plain value ends a chain.
        if (r === 1 && e.rr !== null) {
        if (isStoreProxy(n) && n[$STORE].rr !== e.rr) return chainTo(e, n), answered(e);
        if (e.c !== null) unchain(e);
    }
    n = unwrapStore(n);
    if (n === e.v && e.n === null && !(e.l && (e.k !== null || e.da !== null))) return;
    if (r && t !== null) {
        const i = t(o);
        if (i !== undefined && i !== t(n)) {
            if (r > 1) throw new Error("");
            return replace(e, n);
        }
    }
    if (e.s && e.rr === null) {
        if (e.r) {
            const t = valueOf(e, "length");
            for (let t = 0; t < n.length; t++) rawStore(n[t]), write(e, t, n[t]);
            for (let r = n.length; r < t; r++) write(e, r, ABSENT);
            write(e, "length", n.length);
        } else {
            for (const t of keysOf(e)) if (!hasOwn.call(n, t)) write(e, t, ABSENT);
            for (const t of ownOf(n)) rawStore(n[t]), write(e, t, n[t]);
        }
        return;
    }
    const i = e.rr?.map ?? targets;
    if (e.r) {
        const r = curOf(e, "length");
        const o = sentFor, l = sentSet;
        const s = bumpFor, u = bumped;
        if (e.rr === null) bumpFor = e, bumped = false;
        let f = null;
        let c = null;
        // The old rows' keys from the first mismatch on (`keyOf` once per row).
                let a = null;
        let d = null;
        for (let o = 0; o < n.length; o++) {
            const l = n[o];
            // An unwritten list's slot is its raw's (an index is no prototype's).
                        let s = o >= r ? ABSENT : d !== null ? d[o] : undefined;
            if (o < r && d === null) s = !e.w && e.c === null && (s = e.v[o]) !== undefined ? s : curOf(e, o);
            let u = o < r ? s : undefined;
            // The same raw at the same slot, its row unmoved by a write: the
            // write would be a no-op and there is nothing below to diff.
                        if (u === l && (typeof l !== "object" || l === null || !i.get(l)?.w)) continue;
            // The source last merged into the row at this slot, re-sent and
            // nothing written since: no pairing or diff (`merge`'s identity skip,
            // and the slot keeps its row, so the write is a no-op).
                        if ((l != null || s === ABSENT) && kept(e, n, i, u, l)) continue;
            const E = t !== null && isWrappable(l) ? t(l) : undefined;
            if (E !== undefined && (a !== null && o < r ? a[o] : keyOf(i, t, u)) !== E) {
                if (f === null) {
                    // Every slot before `i` kept its own row (paired by key at its
                    // slot), so only the rows from `i` on can answer a later key.
                    f = new Map;
                    a = [];
                    d = [];
                    for (let n = o; n < r; n++) {
                        const r = d[n] = n === o ? s : curOf(e, n);
                        const l = keyOf(i, t, r);
                        a[n] = l;
                        if (l !== undefined && !f.has(l)) f.set(l, r);
                    }
                    // The truth answering a guessed row (a push the user made) takes
                    // that row's identity: the row keeps its proxy and readers (D-34,
                    // store/optimistic.ts `pairRows`).
                                        if (e.l) c = L.made(e, f, e => keyOf(i, t, e));
                    // A returned answer pairs a row the list no longer holds with the
                    // guessed target of its key, as a draft's write does (#4907, the
                    // set trap's keyed pairing): the row keeps its guess.
                                        if (guessed !== null && e.rr?.opt && famGuessing(e.rr)) for (const n of e.rr.live) if (n !== e && hasGuess(n)) {
                        const e = keyOf(i, t, n.v);
                        if (e !== undefined && !f.has(e)) f.set(e, n.v);
                    }
                }
                u = f.get(E);
            }
            // The truth of a row the guess made is the guess's hold's until it
            // commits: the screen keeps the row as guessed (D-34).
                        const O = holdIn;
            if (c?.has(u)) holdIn = L.hold(e);
            const S = merge(e, n, i, t, u, l, E !== undefined);
            holdIn = O;
            if (e.rr !== null) write(e, o, S); else if (!Object.is(s, S)) write(e, o, S, s);
        }
        sentFor = o, sentSet = l;
        for (let t = n.length; t < r; t++) write(e, t, ABSENT);
        if (bumpFor === e) {
            const n = bumped;
            bumpFor = s, bumped = u;
            if (n && e.k !== null) put(e, e.k, e => e + 1);
        }
        write(e, "length", n.length);
        return;
    }
    // Keys `next` lacks go absent (`write` skips one already absent).
        if (e.c !== null) {
        for (const t of keysOf(e)) if (!hasOwn.call(n, t)) write(e, t, ABSENT);
    } else {
        for (const t of e.mk ??= ownOf(e.v)) if (!hasOwn.call(n, t)) write(e, t, ABSENT);
        const t = e.n;
        if (t !== null && e.x) for (const r of Reflect.ownKeys(t)) if (!hasOwn.call(e.v, r) && !hasOwn.call(n, r)) write(e, r, ABSENT);
    }
    const l = ownOf(n);
    // Only a record with a key `Object.keys` leaves out can hide one.
        const s = Object.keys(n).length !== l.length;
    for (const r of l) {
        const o = curOf(e, r);
        const l = n[r];
        // A key `next` hides keeps its attribute (A29, #3706).
                if (s && !propertyIsEnumerable.call(n, r)) {
            if (!(o instanceof Box && !o.d.enumerable && Object.is(o.d.value, l))) write(e, r, new Box({
                value: l,
                writable: true,
                enumerable: false,
                configurable: true
            }));
        } else if (typeof l !== "object" || l === null) {
            if (o !== l) write(e, r, l, e.rr === null ? o : write);
        } else if (o !== l || i.get(l)?.w) {
            const s = merge(e, n, i, t, o === ABSENT ? undefined : o, l);
            if (e.rr !== null) write(e, r, s); else if (!Object.is(o, s)) write(e, r, s, o);
        }
    }
    const u = protoOf(n);
    if (e.c === null && u !== protoNow(e)) put(e, protoNode(e), () => u), e.w = true
    /** A snapshot copy's property: a boxed or non-plain one keeps its attributes. */;
}

function setProp(e, n, t, r) {
    let o = r instanceof Box ? r.d : Object.getOwnPropertyDescriptor(n, t);
    if (o !== undefined && (o.get || o.set)) {
        if (r instanceof Box) return void Object.defineProperty(e, t, o);
        o = undefined;
 // a data write replaced the raw accessor (#3949)
        }
    if (r instanceof Box) r = r.d.value;
    if (o === undefined || o.enumerable && o.writable) e[t] = r; else if (typeof t === "symbol" && !o.enumerable) return; else Object.defineProperty(e, t, {
        ...o,
        value: r,
        configurable: true
    });
}

/** Plain copy of the reader's frame; untouched subtrees keep source identity. */ function storeSnapshot(e, n = new Map, t = (isStoreProxy(e) ? e[$STORE].rr : null)) {
    // A store held inside another's value is read as its own family's.
    if (isStoreProxy(e)) t = e[$STORE].rr;
    const r = unwrapStore(e);
    if (r === null || typeof r !== "object") return r;
    const o = (t?.map ?? targets).get(r);
    if (o === undefined) return r;
    if (n.has(r)) return n.get(r);
    if (o.c !== null) {
        const e = o.c[$STORE];
        const i = o.r ? [] : Object.create(Object.getPrototypeOf(r));
        n.set(r, i);
        if (o.r) i.length = valueOf(o, "length");
        for (const r of keysOf(o)) {
            if (o.r && r === "length") continue;
            if (o.l && L.ix(r) !== -2) {
                i[r] = storeSnapshot(valueOf(o, r), n, t);
                continue;
            }
            const l = o.n?.[r];
            const s = l !== undefined && peek(l, o) !== DELEGATE;
            const u = s ? undefined : valueOf(e, r);
            // A child read through the chain is this family's sub-chain: its
            // guesses are part of the frame (#2932).
                        const f = s ? undefined : o.r && isObj(u) ? rowChains.get(o)?.get((e.rr?.map ?? targets).get(u)?.p) : subChains.get(o)?.get(r);
            i[r] = s ? storeSnapshot(valueOf(o, r), n, t) : f !== undefined && unwrapStore(f.c) === u ? storeSnapshot(f.p, n, t) : storeSnapshot(u, n, e.rr);
        }
        return i;
    }
    n.set(r, r);
    let i = null;
    const l = keysOf(o);
    // A raw of plain data copies by assignment: no descriptor per key.
        if (o.pl ??= plainData(r, o.r)) {
        const e = o.w;
        if (e) i = copyOf(o, r, l, n, 0);
 // unwritten: every node holds the raw
                for (let s = 0; s < l.length; s++) {
            const u = l[s];
            if (o.r && u === "length") continue;
            const f = e ? valueOf(o, u) : r[u];
            if (f instanceof Box) {
                if (i === null) i = copyOf(o, r, l, n, s);
                setProp(i, r, u, f);
                continue;
            }
            const c = f !== null && typeof f === "object" ? storeSnapshot(f, n, t) : f;
            if (i === null && c !== f) i = copyOf(o, r, l, n, s);
            if (i !== null) i[u] = c;
        }
        return i ?? r;
    }
    const start = () => {
        if (i === null) {
            i = o.r ? [] : Object.create(protoNow(o));
            n.set(r, i);
            if (o.r) i.length = valueOf(o, "length");
            for (const e of l) if (e !== "length" || !o.r) setProp(i, r, e, valueOf(o, e));
        }
    };
    if (o.w) start();
 // unwritten: every node holds the raw
        for (const e of l) {
        if (o.r && e === "length") continue;
        const l = Object.getOwnPropertyDescriptor(i ?? r, e);
        if (l === undefined || l.get || l.set) continue;
        const s = l.value;
        const u = storeSnapshot(s, n, t);
        if (u !== s) start(), Object.defineProperty(i, e, {
            ...l,
            value: u
        });
    }
    return i ?? r;
}

/** Every own property of `o` is plain data (an array's `length` aside). */ function plainData(e, n) {
    for (const t of ownOf(e)) {
        if (n && t === "length") continue;
        const r = Object.getOwnPropertyDescriptor(e, t);
        if (r.get || r.set || !r.enumerable || !r.writable) return false;
    }
    return true;
}

/** A snapshot's copy of a plain-data target, its first `n` keys taken
 * from the raw (the ones the walk passed unchanged). */ function copyOf(e, n, t, r, o) {
    const i = e.r ? [] : Object.create(protoNow(e));
    r.set(n, i);
    if (e.r) i.length = valueOf(e, "length");
    for (let r = 0; r < o; r++) {
        const o = t[r];
        if (!(e.r && o === "length")) i[o] = n[o];
    }
    return i;
}

/** Tracking copy: subscribes to every reachable key set and value, and
 * returns snapshot()'s copy (its shape and identity). */ const isObj = e => e !== null && typeof e === "object";

function storeDeep(e) {
    const n = new Set;
    // The traps called directly: a Proxy's invariant checks cost as much again.
        const walk = e => {
        const t = isStoreProxy(e) ? e[$STORE] : undefined;
        if (t === undefined || n.has(t)) return;
        n.add(t);
        // A plain store's target is one node for it (bumped by every write to
        // it, its key set's too): values and keys are read, not tracked.
                if (t.rr === null && t.c === null && !inDraft(t) && getObserver() !== null) {
            read(t.dv ??= slot(t, 0, isEqual, $DEEP));
            for (const e of keysOf(t)) {
                // A leaf's node outside any lane, primitive staged and committed:
                // nothing below it to walk (the frame value is one of the two).
                const n = t.n?.[e];
                if (n !== undefined && n.T === null && !isObj(n.le) && (n.ue === NOT_PENDING || !isObj(n.ue))) continue;
                const r = valueOf(t, e);
                if (r !== null && typeof r === "object" && !(r instanceof Box)) walk(child(t, r));
            }
            return;
        }
        const r = {
            [$S]: t
        };
        for (const e of ownKeysOf(t)) walk(BASE.get(r, e, t.p));
    };
    walk(e);
    // One untracked frame for the copy, not one per value read.
        return untrack(() => storeSnapshot(e));
}

export { $STORE, ABSENT, CHAINED, DELEGATE, carries, chainEq, chainRaws, chainStore, chainedRaw, frameRead, inDraft, installGuesses, installList, installStands, isStoreProxy, keyNode, linkedTo, listRoot, makeStore, noteParent, placed, reconcileStore, releaseSettled, stageRow, child as storeChild, storeDeep, echo as storeEcho, guess as storeGuess, guessed as storeGuessed, inner as storeInner, keyOf as storeKeyOf, nodeOf as storeNodeOf, peek as storePeek, put as storePut, replace as storeReplace, storeRunDirect, storeSetter, storeSnapshot, under as storeUnder, userWrite as storeUserWrite, writing as storeWriting, subChain, unwrapStore, wrapStore };