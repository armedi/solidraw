import { CONFIG_GUESS, NOT_PENDING, CONFIG_OVERRIDE, CONFIG_SLOT_NODE, CONFIG_INPUTS_PUBLISHED, REACTIVE_ZOMBIE, CONFIG_HELD } from "./constants.js";

import { ext } from "./core.js";

import { latestOf, underOf, covers } from "./truth.js";

import { schedule, question, nextQuestion, armGuessing, installGuessHooks, GlobalQueue, resolveTx, ownFlights, merge, joinFuture, txOf, flushTransaction, holdNode, staleReader, insertSubs, clock, newTransaction, list, laneDirty } from "./scheduler.js";

import { marked, armGuessed, installGuessLayer, lanes, landBeneath, guessFlights, markJudged, readGuesses, dissolveLane, setLaneValue, newLane, inFlight } from "./lanes.js";

// The guess layer: written optimistic values (F-11, D-33, D-34). lanes.ts
// holds what every lane needs; this module holds what only a guess reaches.
// Installed through `installGuessLayer` and `installGuessHooks`, and only
// this module sets CONFIG_GUESS, so a bundle without optimism drops it all.
/** Guesses written since the last seam, as `[node, value, question, …]`.
 * Applied at the seam: only then is it known whether there is a hold to
 * guess over (D-33). */
const pendingGuesses = [];

/** How many guesses wait for the seam (a setter that wrote none: store/optimistic.ts). */ const guessesWaiting = () => pendingGuesses.length;

/** The lanes this seam's guesses read from (D-33). */ const readFrom = [];

/** What an optimistic updater composes on (F-10: the writer sees its own
 * unflushed writes). */ function guessedValueOf(e) {
    let s = pendingGuessOf(e);
    return s !== NOT_PENDING || e.l & CONFIG_OVERRIDE && (s = latestOf(e)) !== NOT_PENDING ? s : e.le;
}

function pendingGuessOf(e) {
    for (let s = pendingGuesses.length - 3; s >= 0; s -= 3) if (pendingGuesses[s] === e) return pendingGuesses[s + 1];
    return NOT_PENDING;
}

function optimisticWrite(e, s) {
    const n = guessedValueOf(e);
    if (typeof s === "function") s = s(n);
    // Equal is no guess, unless the node carries one: re-asking renews its question (#3347).
    // A shown guess a correction kept (D-34) is one too: an equal guess joins its
    // hold, so the slot reverts only when the last of them settles (D-33, #5472).
        if (e.ye && e.ye(n, s) && !(e.l & CONFIG_GUESS || marked.has(e))) return s;
    pendingGuesses.push(e, s, question || nextQuestion());
    for (let e = 0; e < readGuesses.length; e += 2) if (readGuesses[e + 1] === question) readFrom.push(readGuesses[e]);
    armGuessing();
    armGuessed();
    schedule();
    return s;
}

/** Each guess becomes its node's lane value. With no hold to guess over
 * and no flight of its own, the guess is dropped (D-33). */ function applyGuesses(e) {
    let s = null;
    for (let n = 0; n < pendingGuesses.length; n += 3) {
        const t = pendingGuesses[n];
        const u = pendingGuesses[n + 1];
        let l = true, r = false;
        // A guess over a slot another frame holds entangles the frames (D-8, D-33).
                let i = null;
        if (t.l & CONFIG_OVERRIDE) {
            l = !t.ye || !t.ye(latestOf(t), u);
            if (!(t.l & CONFIG_GUESS)) {
                t.ue = NOT_PENDING;
                t.l |= CONFIG_GUESS;
            } else if (t.T.Ue) r = true;
            // A shown guess re-asked waits for the lane's next reveal (F-1, S-30).
                        if (r) txOf(t).es = clock;
            setLaneValue(t, txOf(t), u, r);
            i = txOf(t)._parent;
        } else {
            let n;
            // Over a held node the guess composes on the held value, so it lives
            // until both holds end (F-11).
                        if (t.l & CONFIG_HELD) n = newLane(i = txOf(t)); else {
                if (e === null && inFlight(t)) e = newTransaction(false);
                if (e === null) continue;
                n = s ??= newLane(e);
            }
            n._parent.ns = true;
            // Even a guess equal to the truth beneath it re-derives its readers in
            // the lane: a lane derivation must not show the hold's other writes (F-1).
                        t.l |= CONFIG_OVERRIDE | CONFIG_GUESS;
            list(t, n);
            setLaneValue(t, n, u);
        }
        if (e !== null && i !== null) merge(e, i);
        ext(t).ce = pendingGuesses[n + 2];
        if (l) {
            // As lane work, so a blocked lane's re-guess does not republish the committed view (#3460).
            laneDirty(t, txOf(t));
        }
    }
    pendingGuesses.length = 0;
}

/** `markJudged` first: a lane born at this seam has no work to judge yet. */ const applyGuessesAt = e => {
    markJudged();
    if (pendingGuesses.length !== 0) {
        // A guess written after reading another hold's guess entangles the holds (D-33).
        if (e !== null) for (const s of readFrom) if (lanes.includes(s)) merge(e, s._parent);
        applyGuesses(e);
    }
    // Keep reads of live lanes: the reading action may guess after a yield.
        let s = 0;
    for (let e = 0; e < readGuesses.length; e += 2) if (lanes.includes(readGuesses[e])) readGuesses[s++] = readGuesses[e], 
    readGuesses[s++] = readGuesses[e + 1];
    readFrom.length = 0;
    readGuesses.length = s;
};

/** A guess's truth arrived: a different one corrects, an equal one confirms
 * (F-11, D-34). The truth is held by the guess's hold, not by the tick that
 * carried it, so one landing answering two actions' guesses does not
 * entangle them (D-33). */ function supersede(e, s, n) {
    const t = txOf(e);
    // The parent may have merged since the lane opened (D-33).
        const u = resolveTx(t._parent ?? t);
    // A new server object that reconciles to the guessed row unchanged confirms (#3898).
        if (n && e.l & CONFIG_SLOT_NODE && GlobalQueue.sn?.(latestOf(e), s)) n = false;
    if (n) {
        dissolveLane(t, u, e);
        // A shown guess stays on screen until the commit (D-34), so the
        // published-inputs mark no longer applies (#4795).
                if (t.Ue) marked.add(e), e.l &= ~CONFIG_INPUTS_PUBLISHED;
        e.l &= -10241;
        e.T.Ue = e.T.Ht = false;
        covers.delete(e);
        holdNode(e, u);
        e.ue = s;
        // A zombie reading the slot is still on screen (D-9). If this flush
        // parks, its queued pass is cancelled: the correction's landing re-runs
        // it, or it keeps showing the guess (#5077).
                for (let s = e.o; s; s = s.t) if (s.u.R & REACTIVE_ZOMBIE) staleReader(s.u, u);
        if (e.o !== null) insertSubs(e);
    } else {
        landBeneath(e, s);
        GlobalQueue.tn?.(t);
    }
}

/** Body-end correction (D-34): once the action body has returned and no
 * truth is in flight, the truth at hand judges each guess. Runs before the
 * park decision so the correction's flights are the parent's (#3409). True
 * when a lane was judged. */ function laneCorrections() {
    let e = false;
    const s = lanes.slice();
    for (let n = 0; n < s.length; n++) {
        const t = s[n];
        if (lanes.indexOf(t) === -1) continue;
        const u = resolveTx(t._parent);
        if (!u.nt || u.tt !== 0 || u.P || ownFlights(u) || guessFlights(t)) continue;
        e = true;
        // A correction dissolves the lane, so re-check membership each step.
                for (let e = 0; e < t.ln.length && lanes.indexOf(t) !== -1; e++) {
            const s = t.ln[e];
            if (s.l & CONFIG_GUESS && s.T.Re === t) {
                const e = underOf(s);
                supersede(s, e, !s.ye || !s.ye(latestOf(s), e));
            }
        }
    }
    return e;
}

/** A write landing on a guess: its truth, judged or held beneath (D-34). */ function guessWrite(e, s) {
    GlobalQueue.ss?.(e);
    // Provenance (D-34): an older question's answer is held beneath, not judged.
        const n = stale(e, question);
    if (GlobalQueue.In?.(e, s, n) || n) landBeneath(e, s); else supersede(e, s, !e.ye || !e.ye(latestOf(e), s));
    schedule();
}

/** A guess's own pass finished: whatever recomputes the node is its
 * source (D-34). An errored pass stages nothing; a stale answer is held
 * beneath (provenance, D-34). */ function laneOutcome(e, s, n, t) {
    // An input change under a guess holds with the guess's hold; a refresh does not (D-34).
    if (!t) joinFuture(txOf(e)._parent);
    if (n) return true;
    // A re-ask in a hold over a guess merges the holds (D-31, D-33).
        if (flushTransaction !== null) joinFuture(txOf(e)._parent);
    if (stale(e, answered(e))) {
        landBeneath(e, s);
        return true;
    }
    supersede(e, s, !e.ye || !e.ye(latestOf(e), s));
    return true;
}

/** Provenance (D-34): unstamped (0) answers are current. */ function stale(e, s) {
    return s !== 0 && s < e.T.ce;
}

/** The newest question among the sources that changed this round; 0 when none is stamped. */ function answered(e) {
    let s = 0;
    for (let n = e.C; n !== null; n = n.G) {
        const e = n.S;
        if (e.T !== null && e.T.ce > s && e.ie === clock) s = e.T.ce;
    }
    return s;
}

installGuessLayer(guessWrite);

installGuessHooks(laneOutcome, applyGuessesAt, () => lanes.length !== 0 && laneCorrections());

export { guessedValueOf, guessesWaiting, optimisticWrite, pendingGuessOf, supersede };