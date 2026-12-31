import { guessesWaiting, optimisticWrite, guessedValueOf, pendingGuessOf } from "../core/guesses.js";

import { covered, underOf } from "../core/truth.js";

import { readGuesses, setLaneValue, lanes } from "../core/lanes.js";

import { CONFIG_GUESS, EFFECT_RENDER, CONFIG_CHILDREN_FORBIDDEN, NOT_PENDING, CONFIG_OVERRIDE, CONFIG_HELD, REACTIVE_REASK, STATUS_PENDING } from "../core/constants.js";

import { link } from "../core/graph.js";

import { signal, joinPassAt, context, read } from "../core/core.js";

import { actionDepth, GlobalQueue, txOf, resolveTx, merge, question, laneDirty, insertSubs, joinFuture, passLane, installStoreHooks, clock, storeCommitHook, storeParkHook, staleReader, transactions } from "../core/scheduler.js";

import { storeSetter, installGuesses, installList, installStands, unwrapStore, chainedRaw, releaseSettled, linkedTo } from "./store.js";

import { listEngine, onListGuess } from "./list.js";

import { $STORE, isWrappable } from "./types.js";

import { createProjectionInternal, installAsk } from "./projection.js";

/** store/optimistic.ts `echoes`: reconcile would write nothing into `a`
 * from `b` (the server's echo of a guessed row, #3898). */ function echoes(e, t) {
    if (e === t) return true;
    if (!isWrappable(e) || !isWrappable(t)) return false;
    e = unwrapStore(e);
    t = unwrapStore(t);
    if (e === t) return true;
    if (chainedRaw(e) || chainedRaw(t)) return false;
    const n = Object.keys(e);
    if (Array.isArray(e) !== Array.isArray(t) || n.length !== Object.keys(t).length) return false;
    for (const s of n) if (!Object.prototype.hasOwnProperty.call(t, s) || !echoes(e[s], t[s])) return false;
    return true;
}

const echo = (e, t) => {
    try {
        return echoes(e, t);
    } catch {
        return false;
 // a cycle is not plain data
        }
};

GlobalQueue.sn = echo;

installGuesses(optimisticWrite, guessedValueOf, underOf, echo);

/** A setter that read another action's live guess and wrote nothing (the
 * row it would remove is already gone) still depends on that guess landing:
 * its action guesses the family's touch node, so the two entangle as a
 * write beside the read does (D-33, ruled 2026-11-18). */ function settle(e, t) {
    const n = readGuesses.length;
    const s = guessesWaiting();
    storeSetter(e, t);
    if (actionDepth && readGuesses.length > n && guessesWaiting() === s) {
        const t = e[$STORE].rr;
        optimisticWrite(t.tn ??= signal(0), e => e + 1);
    }
}

/** The family's guesses still in a lane. */ function live(e) {
    const t = [];
    if (e.g) for (const n of e.g) n.l & CONFIG_OVERRIDE || pendingGuessOf(n) !== NOT_PENDING ? t.push(n) : e.g.delete(n);
    return t;
}

/** store/optimistic.ts `reasked`: the open question re-asks the same one (D-34 ¶3). */ function reasked(e) {
    if (e.R & REACTIVE_REASK || e.T?.Ve) return true;
    const t = e.T?.se;
    if (!t?.size) return false;
    for (const n of t) if (n === e || !(n.R & REACTIVE_REASK || n.T?.Ve)) return false;
    return true;
}

const sameAction = (e, t) => resolveTx(e._parent) === resolveTx(t._parent);

// store/optimistic.ts `ask`: a new question over guesses that answer the
// old one (D-34, #4336) — stamped with this flush's clock.
installAsk(e => {
    const t = live(e);
    if (t.length === 0) return;
    if (reasked(e.node)) return e => e.o.u.T?.Re?.P;
    let n = ~clock;
    for (const e of t) {
        if (passLane === null) n = clock + 1; else if (sameAction(txOf(e), passLane)) return;
    }
    if ((e.dn = n) > 0) asked.add(e), joinFuture(null);
});

// The derive re-asking in a lane of another hold than the one that guessed
// this target writes it: the two holds merge, and the lane reveals with
// them (D-33, D-34).
GlobalQueue.ss = e => {
    const t = e.O?.rr?.node?.T?.Re;
    const n = txOf(e);
    if (!t?.P || sameAction(t, n)) return;
    const s = resolveTx(n._parent);
    merge(resolveTx(t._parent), s);
    t.over = resolveTx(s);
    t.un = true;
};

// A truth landing on a keyed list's shown guess folds beneath it (D-34): the
// guess stays the screen's until its hold commits, where rows pair by key;
// the graph outside the lane re-derives from the truth now (`foldedRead`).
// An older question's answer waits beneath (D-34 provenance).
installList(listEngine);

// A keyed list guess is kept as its edit: the rows it added and the keys it
// removed. The answer to a question it was not written over is not its
// truth (D-34): the edit is made again over that answer when it lands.
onListGuess((e, t, n, s, r) => {
    const o = e.rr.node;
    const i = e.rr.key;
    if (!i) return;
    // Written while the derive asks a new question (an input changed, not a
    // `refresh()`): it does not answer that question.
        if (o && o.m & STATUS_PENDING && !reasked(o)) e.over = true;
    const kOf = e => isWrappable(e) ? i(e) : undefined;
    const a = new Set(n.map(kOf));
    const f = new Set(s);
    const u = new Set;
    [ ...t, ...s ].forEach((e, n) => {
        const s = kOf(e);
        if (s !== undefined && (!a.has(s) || n < t.length && f.has(e))) u.add(s);
    });
    const c = r && e.lg ? e.lg.qs : new Set;
    e.lg = {
        rows: n,
        removed: u,
        qs: c.add(question)
    };
});

function edited(e, t) {
    const n = e.rr.key;
    const kOf = e => isWrappable(e) ? n(e) : undefined;
    const {rows: s, removed: r} = e.lg;
    const o = new Map(t.map(e => [ kOf(e), e ]));
    const i = new Set;
    const a = [];
    for (const t of s) {
        const n = kOf(t);
        if (n !== undefined && o.has(n)) a.push(e.rr.map.has(t) ? t : o.get(n)), i.add(n); else if (n === undefined || !r.has(n)) a.push(t);
    }
    for (const e of t) {
        const t = kOf(e);
        if (!i.has(t) && !r.has(t)) a.push(e);
    }
    return a;
}

GlobalQueue.In = (e, t, n) => {
    const s = e.O;
    if (s === undefined || !s.l || e !== s.k || !s.rr.key) return undefined;
    // The answer to a question the guess was not written over is not its
    // truth: it waits beneath, and its frame is held with the guess's hold.
    // The truth of an action whose own guess is on this list, entangled with
    // a later one's: the hold's own staging, beneath the guesses until the
    // hold commits (D-33).
        if (n && !s.over && s.lg?.qs.has(question)) return true;
    if (s.lg && (s.over || n)) {
        const n = txOf(e);
        const r = s.rr.node?.T?.Re;
        if (s.over && r) n.over = r;
        const o = edited(s, t);
        if (!e.ye(guessedValueOf(e), o)) setLaneValue(e, n, o), laneDirty(e, n);
        return true;
    }
    return n || fold(e, t);
};

function fold(e, t) {
    const n = txOf(e);
    if (!n.Ue) return false;
    const s = guessedValueOf(e);
    if (!e.ye(s, t) && !echo(s, t)) n.folded = foldedRead; else GlobalQueue.tn?.(n);
    if (n.folded) insertSubs(e);
    joinFuture(resolveTx(n._parent ?? n));
    return true;
}

function foldedRead(e, t) {
    if (!(t.l & CONFIG_GUESS) || passLane !== null || e.i === EFFECT_RENDER || e.l & CONFIG_CHILDREN_FORBIDDEN || t.O?.rr?.node === e) return NOT_PENDING;
    const n = txOf(t);
    joinPassAt(e, resolveTx(n._parent ?? n));
    if (t.ue !== NOT_PENDING) return t.ue;
    return covered(t);
}

// store/optimistic.ts `park`: a new question from mainline over a guess a
// frame still reads holds the flush with the guess's action (D-34, #4336).
const asked = new Set;

const prevPark = storeParkHook;

const prevCommit = storeCommitHook;

installStoreHooks(e => {
    prevPark?.(e);
    for (const t of asked) {
        if (t.dn !== clock + 1) {
            asked.delete(t);
            continue;
        }
        for (const n of live(t)) for (let t = n.o; t !== null; t = t.t) if (t.Ne === t.u.de) {
            merge(txOf(n)._parent, e);
            break;
        }
    }
}, () => {
    prevCommit?.();
    releaseSettled(e => pendingGuessOf(e) !== NOT_PENDING || transactions.some(t => t.ln.includes(e)) || lanes.some(t => t.ln.includes(e)));
});

/** store/optimistic.ts `held`: a derivation a pending render effect reads,
 * through any chain of pending derivations (#4561). */ function held(e, t = new Set) {
    for (let n = e.o; n; n = n.t) {
        const e = n.u;
        if (e.m & STATUS_PENDING && (e.i === EFFECT_RENDER || !e.i && !t.has(e) && (t.add(e), 
        held(e, t)))) return true;
    }
}

/** Packing stride for per-pass `(depGen, standingCode)` tags in `fam.h` (codes 2 and 3). */ const HELD_STRIDE = 4;

/** The pass a re-ask's stand-in (code 3) was judged for, and its run. */ let standR = null, standG = 0;

const standsOf = e => {
    const t = e.rr;
    if (live(t).length === 0) return e.over = false;
    const n = t.dn;
    const own = e => e !== null && e !== undefined && e.l & CONFIG_OVERRIDE;
    const has = () => own(e.k) || e.n !== null && Reflect.ownKeys(e.n).some(t => own(e.n[t]));
    // Over a new question: only a target carrying a guess stands in — whoever
    // asked. A reader that joined another action's lane (it reads that
    // action's guess elsewhere) waits for the answer too, so a `Loading on`
    // region remounted under it shows its fallback (F-2, F-6, #4929).
        if (n === clock + 1 && (passLane === null ? !has() : !live(t).some(e => e.l & CONFIG_OVERRIDE && sameAction(txOf(e), passLane))) || n === ~clock) return false;
    const s = context;
    const r = t.node;
    const foreignReask = () => s?._ !== undefined && s.i !== EFFECT_RENDER && r.T?.Ve && r.T.Re && !live(t).some(e => {
        const t = txOf(e);
        return resolveTx(t._parent ?? t) === txOf(r);
    });
    const keep = e => (link(r, s), staleReader(s, txOf(r)), (t.h ??= new WeakMap).set(s, s.de * HELD_STRIDE + e), 
    e);
    // Linked by this pass's hold or a foreign refresh's stale-reader link
    // (below): its other reads keep the guess (D-34, F-11).
        if (s?.C !== undefined && linkedTo(s, r)) {
        const e = t.h?.get(s);
        if (e !== undefined) {
            const n = e - s.de * HELD_STRIDE;
            if (n === 2 || n === 3) return n;
            if (e % HELD_STRIDE === 3 && foreignReask()) return keep(3);
            t.h.delete(s);
        }
        return false;
    }
    // A guess over a question in flight it does not answer (D-34): a reader
    // in the frame's hold keeps observing the flight (F-1, #4561) — linked as
    // a stale reader of its hold, and served the guess like lane work.
        if (e.over && s?.m & STATUS_PENDING) {
        if (s.i === EFFECT_RENDER) read(r); else if (held(s)) {
            if (!r.T?.Re) read(r); else return keep(2);
        }
    }
    // #4786 (store/optimistic.ts): guesses standing in (A17) for a
    // `refresh()` another action holds (D-34 ¶3) leave a derivation reading
    // them a stale reader of that refetch (A15): linked, re-derived at the
    // landing (F-11). A render effect reads its memo's frame.
     else if (foreignReask()) return keep(3);
    return reasked(r) ? 3 : true;
};

installStands(e => {
    const t = standsOf(e);
    if (t === 3) {
        const e = context;
        standG = (standR = e?.Qe ? e.Ke : e)?.de ?? 0;
    }
    return t;
}, (e, t) => (t?.Qe ? t.Ke : t) === standR && standG === standR.de && (e.l & (CONFIG_HELD | CONFIG_OVERRIDE)) === CONFIG_HELD);

function makeOptimisticStore(e, t, n) {
    // Over another store (#3672's shape) the view chains to it (a store seed,
    // createProjectionInternal): base commits are the truth beneath the guesses.
    const s = typeof e === "function";
    const r = createProjectionInternal(s ? e : null, s ? t : e, s ? n : t, true);
    return [ r, e => settle(r, e) ];
}

export { makeOptimisticStore };