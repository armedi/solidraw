import { CONFIG_GUESS, CONFIG_AUTHORITATIVE, NOT_PENDING, STATUS_UNINITIALIZED, CONFIG_OVERRIDE } from "./constants.js";

import { NotReadyError } from "./error.js";

import { enqueueSub } from "./heap.js";

import "./scheduler.js";

// Truth reads (`until`, `refresh`; CONFIG_AUTHORITATIVE) over lane nodes,
// and the two views of a lane node every reader is served from. Side-effect
// free and apart from lanes.ts so a truth reader alone does not retain the
// lane engine: its reads reach these only through `laneRead`, which exists
// once something installs lanes (`createOptimistic`, verdicts).
/** A guess its lane has not revealed yet (F-6). The one value a node has
 * beside its two slots; it moves to `_value` at the reveal (lanes.ts
 * `reveal`). */
const covers = /* @__PURE__ */ new WeakMap;

/** A lane node's latest value. A guess: the one waiting for its reveal,
 * else the one on screen. A derivation: its staging under the lane, else
 * what the screen shows; NOT_PENDING for a node with neither (D-22). */ function latestOf(r) {
    if (r.l & CONFIG_GUESS) return covers.has(r) ? covers.get(r) : r.le;
    return r.ue !== NOT_PENDING ? r.ue : r.m & STATUS_UNINITIALIZED ? NOT_PENDING : r.le;
}

/** What a guess shows over: the screen's value until its reveal, the
 * hold's pending value after (F-11). */ function covered(r) {
    return r.T.Ue ? r.ue : r.le;
}

/** What the guess's hold will commit: a truth landed beneath it, else the
 * value it reverts to (F-11, D-34). */ function underOf(r) {
    return r.ue !== NOT_PENDING ? r.ue : covered(r);
}

/** A truth has landed beneath a guess since it was made (D-34): its pending
 * value is that truth, not the value it reverts to. */ function landed(r) {
    return r.ue !== NOT_PENDING && !r.T.Ht;
}

/** Truth readers (`until`, `refresh`; CONFIG_AUTHORITATIVE) — pay-for-use:
 * the first one installs these on GlobalQueue (signals.ts `watch`).
 *
 * A truth reader's read of a lane node: the lane's value when it is the
 * truth (#3943), else the truth beneath a guess. */ function truthRead(r) {
    if (truth(r)) return latestOf(r);
    if (!(r.l & CONFIG_GUESS)) throw new NotReadyError(null);
    return underOf(r);
}

/** A guess confirmed: its lane's truth readers re-read — of the lane's
 * derivations too, which may be the truth now (#3943). */ function truthConfirmed(r) {
    for (let e = 0; e < r.ln.length; e++) for (let t = r.ln[e].o; t !== null; t = t.t) if (t.u.l & CONFIG_AUTHORITATIVE) enqueueSub(t.u);
}

/** A lane node's value is the truth when every guess beneath it is
 * confirmed — its source landed a value equal to the guess beneath it — and
 * nothing beneath it is held in a transaction: same inputs, same value. */ function truth(r) {
    if (r.l & CONFIG_GUESS) return landed(r) && r.ye && r.ye(latestOf(r), r.ue);
    if (r.l & CONFIG_OVERRIDE) {
        for (let e = r.C; e; e = e.G) if (!truth(e.S)) return;
        return 1;
    }
    return r.ue === NOT_PENDING ? 1 : undefined;
}

export { covered, covers, landed, latestOf, truthConfirmed, truthRead, underOf };