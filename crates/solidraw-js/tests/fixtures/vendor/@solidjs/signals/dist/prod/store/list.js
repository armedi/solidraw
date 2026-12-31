import { NOT_PENDING, CONFIG_GUESS, CONFIG_HELD, REACTIVE_RECOMPUTING_DEPS } from "../core/constants.js";

import { forEachDependent } from "../core/async.js";

import { untrack, context, read } from "../core/core.js";

import { link } from "../core/graph.js";

import { signalHook } from "../core/identities.js";

import { resolveTx, txOf } from "../core/scheduler.js";

import { unwrapStore, isStoreProxy, chainRaws, storeKeyOf as keyOf, wrapStore, DELEGATE, chainEq, storeNodeOf as nodeOf, chainStore, storeGuessed as guessed, carries, keyNode, storePeek as peek, storeUserWrite as userWrite, storeUnder as under, storePut as put, storeEcho as echo, storeGuess as guess, storeReplace as replace, ABSENT, storeWriting as writing, frameRead, inDraft, CHAINED, storeInner as inner, subChain, stageRow, storeChild as child, noteParent, placed } from "./store.js";

import { $STORE, isWrappable } from "./types.js";

/**
 * An optimistic family's lists. A list's rows in order (its arrangement)
 * are one core node, `k`: a setter's structural writes are one guess on it,
 * and the derive's landing is one truth beneath (D-33, D-34). A row keeps
 * its own field nodes. Installed by optimistic.ts, so a bundle without
 * optimistic stores carries none of this.
 */ const isObj = e => e !== null && typeof e === "object";

/** A list key's index: -1 for `length`, -2 for any other key. */ const ix = e => typeof e === "number" ? e : e === "length" ? -1 : typeof e === "string" && "" + (+e >>> 0) === e ? +e : -2;

const protoOf = Object.getPrototypeOf;

function same(e, n, t) {
    if (n === t) return true;
    if (!Array.isArray(n) || !Array.isArray(t)) return false;
    if (n === CHAINED) n = untrack(() => allRows(e, n));
    if (t === CHAINED) t = untrack(() => allRows(e, t));
    if (n.length !== t.length) return false;
    for (let e = 0; e < n.length; e++) if (!Object.is(n[e], t[e])) return false;
    return true;
}

/** Row `i` of `r` (its length for -1), read through the chain for CHAINED. */ function rowAt(e, n, t) {
    if (n === CHAINED && e.c !== null) {
        if (t < 0) return inner(e, () => e.c.length);
        const n = inner(e, () => t in e.c ? e.c[t] : ABSENT);
        return isStoreProxy(n) && n[$STORE].rr !== e.rr ? unwrapStore(subChain(e, t, n)) : n;
    }
    if (t < 0) return n.length;
    const r = n[t];
    return r === undefined && !(t in n) ? ABSENT : r;
}

function allRows(e, n) {
    if (n !== CHAINED) return n;
    const t = [];
    for (let r = 0, o = rowAt(e, n, -1); r < o; r++) t[r] = rowAt(e, n, r);
    return t;
}

/** The rows in the reader's frame: the open setter's copy, else the node's
 * (the raw's while nothing wrote it). */ function rowsOf(e) {
    if (e.da !== null && inDraft(e)) return e.da;
    if (e.k === null) return e.c !== null ? CHAINED : e.v;
    const n = peek(e.k, e);
    return Array.isArray(n) ? n : [];
}

/** A user setter's read of a guessed list. A row the guess moved or made is
 * navigation (`placed`: what the setter reads of the row decides); a length
 * or a plain value the guess changed is a read of the guess (D-33). */ function navigated(e, n, t) {
    const r = e.k;
    if (!userWrite || context !== null || r === null || !(r.l & CONFIG_GUESS)) return;
    const o = rowAt(e, under(r), n);
    if (Object.is(t, o)) return;
    if (n >= 0 && isWrappable(t)) placed.set(t, [ r, o ]); else read(r);
}

/** An index a plain value was guessed at, over the row beneath. */ function cellOf(e, n, t) {
    return t >= 0 && e.n !== null && t < rowAt(e, n, -1) ? e.n[t] : undefined;
}

function value(e, n, t) {
    const r = rowsOf(e);
    if (r !== e.da) {
        const o = cellOf(e, r, n);
        if (o !== undefined) {
            const n = peek(o, e, t || 1);
            if (n !== DELEGATE) return n;
        }
    }
    const o = rowAt(e, r, n);
    if (r !== e.da && inDraft(e)) navigated(e, n, o);
    return o;
}

function get(e, n, t) {
    const r = e.k;
    if (r !== null && (r.l & (CONFIG_HELD | CONFIG_GUESS)) === CONFIG_HELD) pairLate(e, r);
    if (!t) {
        const t = value(e, n, 1);
        return t === ABSENT ? undefined : shown(e, n, t);
    }
    const o = frameRead(e, keyNode(e), true);
    const s = cellOf(e, o, n);
    if (s !== undefined) {
        const n = frameRead(e, s, true);
        if (n !== DELEGATE) return n;
    }
    const i = rowAt(e, o, n);
    return i === ABSENT ? undefined : shown(e, n, i);
}

function shown(e, n, t) {
    if (!isObj(t)) return t;
    const r = child(e, t);
    if (signalHook !== null) noteParent(r, e, n);
    return r;
}

function has(e, n, t) {
    return n < 0 || rowAt(e, t ? read(keyNode(e)) : rowsOf(e), n) !== ABSENT;
}

/** A user's guess on a list (optimistic.ts keeps its edit, D-34). */ let listGuess = null;

const onListGuess = e => void (listGuess = e);

/** The open setters' list copies, written when each closes. */ const drafts = [];

function write(e, n, t) {
    const r = rowsOf(e);
    const o = e.k;
    // The truth lands beneath a guess even when it says the same (D-34).
        const s = !userWrite && r !== e.da && carries(o);
    if (n < 0) {
        if (rowAt(e, r, -1) === t && !s) return;
    } else {
        const i = rowAt(e, r, n);
        // A row the truth echoes is the truth's row (#3672), unless that row is
        // the one shown: then the value is a rewrite of it under its own key,
        // its fields' guesses below (#5326).
                if (echo !== null && userWrite && isWrappable(t)) {
            const s = rowAt(e, o === null ? r : o.l & CONFIG_GUESS ? under(o) : o.le, n);
            if (s !== t && s !== i && isWrappable(s) && echo(s, t)) t = s;
        }
        if (userWrite && guess !== null && n < rowAt(e, r, -1)) {
            // A row rewritten under its own key is its fields' guesses, and a
            // value that is no row is its index's: neither moves the list (D-33).
            const r = e.rr.key;
            const s = r && isWrappable(i) ? keyOf(e.rr.map, r, i) : undefined;
            if (s !== undefined && i !== t && isWrappable(t) && !isStoreProxy(t) && r(t) === s) return replace(wrapStore(i, e.rr, e)[$STORE], t);
            if (e.da === null && !isObj(i) && !isObj(t) && i !== ABSENT && t !== ABSENT) {
                let r = e.n?.[n];
                if (Object.is(r !== undefined ? peek(r, e, 1) : i, t)) return;
                if (r === undefined) {
                    r = nodeOf(e, n, DELEGATE);
                    if (o !== null) forEachDependent(o, e => link(r, e));
                }
                return put(e, r, () => Object.is(t, i) ? DELEGATE : t);
            }
        }
        if (Object.is(i, t) && !s) {
            // A write another action's guess already made is a read of it (D-33).
            if (userWrite && context === null && r !== e.da && carries(o)) read(o);
            return;
        }
    }
    let i = e.da;
    if (i === null) {
        i = e.da = allRows(e, r).slice();
        for (let e = 0; e < i.length; e++) if (!(e in i)) i[e] = ABSENT;
        drafts.push(e);
    }
    if (t === ABSENT) e.gone = true;
    if (n < 0) {
        const e = i.length;
        i.length = t;
        for (let n = e; n < t; n++) i[n] = ABSENT;
    } else {
        for (let e = i.length; e < n; e++) i[e] = ABSENT;
        i[n] = t;
    }
    e.w = true;
    if (writing === 0) close(0);
}

function close(e) {
    while (drafts.length > e) {
        const e = drafts.pop();
        const n = e.da;
        const t = keyNode(e);
        const r = peek(t, e, 1);
        e.da = null;
        const o = (t.l & CONFIG_GUESS) !== 0;
        // The truth lands beneath a guess even when it says the same (D-34).
                if (same(e, r, n) && (userWrite || !o)) continue;
        const s = userWrite && listGuess !== null ? allRows(e, o ? under(t) : t.le) : null;
        put(e, t, () => n);
        if (s !== null) listGuess(e, allRows(e, r), n, s, o);
    }
}

/** The held rows that are the committed rows' keys, slot by slot, paired at
 * the list's first read under the hold as the adoption would have (#3712). */ function pairLate(e, n) {
    const t = n.le;
    const r = n.ue;
    const o = e.rr;
    const s = o.key;
    if (e.s || !s || !Array.isArray(r) || t === CHAINED || r === CHAINED) return;
    let i = null;
    for (let e = 0, u = Math.min(t.length, r.length); e < u; e++) {
        const u = t[e];
        const f = r[e];
        if (u === f || !isWrappable(u) || !isWrappable(f) || Array.isArray(u) !== Array.isArray(f) || protoOf(u) !== protoOf(f) || s(u) !== s(f) || o.map.has(u) || o.map.has(f) || r.includes(u) || t.includes(f)) continue;
        if (stageRow(o, u, f, n)) (i ??= r.slice())[e] = u;
    }
    if (i === null) return;
    if (same(e, t, i)) {
        n.ue = NOT_PENDING;
        n.l &= ~CONFIG_HELD;
    } else n.ue = i;
}

/** The rows the screen shows while they are not the truth: a live guess, or
 * a corrected one until its hold commits (D-34). */ function screen(e) {
    const n = e.k;
    if (guessed === null || n === null) return null;
    const t = carries(n) ? guessed(n) : n.l & CONFIG_HELD && n.ue !== NOT_PENDING ? n.le : null;
    return t === null ? null : allRows(e, t);
}

/** Leaving a chain: the rows it showed are the list's own. */ function unchain(e, n, t) {
    const r = [];
    for (const e of n) {
        const n = ix(e);
        if (n >= 0) r[n] = t(e);
    }
    const o = keyNode(e);
    if (o.le === CHAINED) o.le = r;
    if (o.ue === CHAINED) o.ue = r;
}

const eq = e => (n, t) => same(e, n, t);

/** A record that became a list: its key node is its arrangement. */ function root(e) {
    if (e.k !== null) e.k.ye = eq(e), put(e, e.k, () => e.v)
    /** The rows a guess made answer the truth's rows of their keys: a row
 * keeps its proxy and readers (D-34). */;
}

function made(e, n, t) {
    const r = screen(e);
    let o = null;
    if (r !== null) for (const e of r) {
        const r = t(e);
        if (r !== undefined && !n.has(r)) n.set(r, e), (o ??= new Set).add(e);
    }
    return o;
}

/** A chained list's source row answers the row a guess made of its key:
 * the guessed row becomes the source row's view, keeping its proxy and
 * readers (D-34). A reader of a key the chain leaves unchanged is not
 * re-run, so it hears the source's key from here on. */ function pair(e, n, t) {
    const r = e.rr;
    const o = r.key;
    const s = o ? screen(e) : null;
    if (s === null) return;
    const i = untrack(() => o(n));
    if (i === undefined) return;
    const u = unwrapStore(n);
    for (const f of s) {
        if (!isObj(f) || isStoreProxy(f) || chainRaws.has(f) || protoOf(f) !== protoOf(u)) continue;
        if (keyOf(r.map, o, f) !== i) continue;
        const s = wrapStore(f, r, e)[$STORE];
        if (s.c !== null || s.rr !== r) continue;
        chainRaws.add(f);
        t.set(n, s);
        // A key the source says the same of reads through the chain unheard;
        // its readers hear the source's key from here on.
                const l = s.n;
        if (l !== null) for (const e of Reflect.ownKeys(l)) {
            const t = l[e];
            const r = untrack(() => n[e]);
            if (t.ue !== NOT_PENDING || t.l & (CONFIG_GUESS | CONFIG_HELD) || !Object.is(t.le, isStoreProxy(r) ? unwrapStore(r) : r)) continue;
            t.le = DELEGATE;
            t.ye = chainEq(s, e);
            for (let r = t.o; r !== null; r = r.t) if (!(r.u.R & REACTIVE_RECOMPUTING_DEPS)) for (let t = n; isStoreProxy(t); t = t[$STORE].c) link(nodeOf(t[$STORE], e), r.u);
        }
        chainStore(s.p, n);
        return s;
    }
}

const hold = e => resolveTx(txOf(e.k)._parent ?? txOf(e.k));

const listEngine = {
    ix: ix,
    eq: eq,
    unchain: unchain,
    root: root,
    made: made,
    hold: hold,
    value: value,
    get: get,
    has: has,
    write: write,
    mark: () => drafts.length,
    close: close,
    screen: screen,
    pair: pair
};

export { listEngine, onListGuess };