import type { Editor, TLShapeId } from "tldraw";
import { acceptSourceBatch, appliedSourceRevision, shapeSource, type ShapeSource } from "vite-plugin-solidraw/renderer";
import { applySourceBatch, SourceBatchUnavailable, type SolidrawSource, type SourceBatch, type SourceBatchResult, type SourceLocator, type SourceOperation } from "./design-bridge.ts";

/** The revision-scoped source locator of a rendered (or adopted) shape. */
export function sourceOf(shape: { id: string } | null | undefined): ShapeSource | undefined {
  return shape ? shapeSource(shape.id) : undefined;
}

/**
 * How long the writer waits. The scene and the server are separate budgets: a
 * scene that does not catch up is refused after sceneMs, but a slow server
 * commit is waited for (answerAttemptMs per request, answerTotalMs overall,
 * retried with the same batchId), so it is not refused and then applied.
 */
export type WriterBudget = { sceneMs: number; answerAttemptMs: number; answerTotalMs: number };
export const WRITER_BUDGET: Readonly<WriterBudget> = { sceneMs: 6_000, answerAttemptMs: 30_000, answerTotalMs: 60_000 };

/** Test-only seam: an e2e test sets window.__solidrawWriterBudget before load
 * to exercise the answer budget without waiting a minute. Nothing else sets it. */
export function writerBudget(): WriterBudget {
  const override = (globalThis as { __solidrawWriterBudget?: Partial<WriterBudget> }).__solidrawWriterBudget;
  return { ...WRITER_BUDGET, ...override };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** A flush snapshots intent once; retries replace locators, never the user's
 * desired values. Exact server receipts bridge our own intervening revisions.
 * External changes require a freshly reconciled shape, not a content match.
 */
export class CanvasBatchWriter {
  private receipts = new Map<string, { revision: string; locators: Map<string, SourceLocator | null> }>();
  /** The latest time a send in progress can legitimately end; 0 when idle. */
  activeUntil = 0;
  /** When the last send ended (a flush may send one batch per file in turn). */
  lastSendEnded = 0;
  constructor(private editor: Editor) {}

  translate(file: string, before: string, after: string, locator: SourceLocator): SourceLocator | undefined {
    const visited = new Set<string>();
    while (before !== after) {
      if (visited.has(before)) return;
      visited.add(before);
      const receipt = this.receipts.get(`${file}#${before}`);
      if (!receipt || receipt.revision === before) return;
      const next = locator.stableId === "__root__" ? locator : receipt.locators.get(locator.stableId);
      if (!next) return;
      locator = next; before = receipt.revision;
    }
    return locator;
  }

  async waitForScene(file: string, revision: string, deadline: number) {
    const win = window as unknown as { __solidrawCanvasSyncWaitingForScene?: boolean };
    win.__solidrawCanvasSyncWaitingForScene = true;
    try {
      // Gate on the revision the renderer has applied, not on every shape's
      // meta: an undone shape keeps the meta of the revision it was undone to
      // and is translated through our exact receipts instead. A scene that has
      // already moved past this revision through our own writes is safe too:
      // the server rebases the batch along the same recorded history.
      const root = { stableId: "__root__", line: 0, column: 0, tag: "__root__" };
      while (Date.now() < deadline) {
        const applied = appliedSourceRevision(file);
        if (applied === revision) return true;
        if (applied && this.translate(file, revision, applied, root)) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return false;
    } finally {
      win.__solidrawCanvasSyncWaitingForScene = false;
    }
  }

  /**
   * Send one batch. The batch id makes a replay return the first committed
   * result: the server serializes on it, so a retry after an aborted or lost
   * attempt waits for that attempt and gets its real result instead of being
   * treated as a refusal (which would discard a committed insert's locator and
   * every edit queued against it). Each attempt may take answerAttemptMs; a
   * definitive answer is never retried. Only when the whole answer budget is
   * used up does the caller get a refusal that says the edit may already have
   * been applied.
   */
  private async sendOnce(batch: SourceBatch, answerDeadline: number, budget: WriterBudget): Promise<SourceBatchResult> {
    const remaining = () => Math.max(0, answerDeadline - Date.now());
    let detail = "no answer";
    for (let attempt = 0; remaining() > 0; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(budget.answerAttemptMs, remaining())));
      try {
        return await applySourceBatch(batch, controller.signal);
      } catch (e) {
        if (!(e instanceof SourceBatchUnavailable)) {
          return { ok: false, error: `Source edit refused: ${e instanceof Error ? e.message : String(e)}` };
        }
        detail = e.message;
      } finally {
        clearTimeout(timer);
      }
      await sleep(Math.min(100 * Math.min(attempt + 1, 10), remaining()));
    }
    return {
      ok: false,
      error: `Source edit refused: the dev server did not answer within ${Math.round(budget.answerTotalMs / 1000)} seconds (${detail}). The edit may already have been applied.`,
    };
  }

  async send(batch: SourceBatch, rebased = false): Promise<SourceBatchResult> {
    const budget = writerBudget();
    // A send is one optional scene wait, then answers within answerTotalMs,
    // each conflict followed by one scene wait. That bounds it, and
    // flushCanvasSyncAndIdle waits at least this long.
    this.activeUntil = Date.now() + 2 * budget.sceneMs + budget.answerTotalMs + 1_000;
    try {
      return await this.sendWithin(batch, rebased, budget);
    } finally {
      this.activeUntil = 0;
      this.lastSendEnded = Date.now();
    }
  }

  private async sendWithin(batch: SourceBatch, rebased: boolean, budget: WriterBudget): Promise<SourceBatchResult> {
    const sceneDeadline = () => Date.now() + budget.sceneMs;
    const timeout = { ok: false as const, conflict: true, error: `Source edit refused: the scene did not reach the current source revision within ${Math.round(budget.sceneMs / 1000)} seconds` };
    // A mixed-version flush can be normalized using a previous receipt, but
    // must not publish a revision ahead of the canvas locators. Wait for the
    // full scene to adopt that revision before sending the normalized batch.
    if (rebased && !await this.waitForScene(batch.file, batch.revision, sceneDeadline())) return timeout;
    const answerDeadline = Date.now() + budget.answerTotalMs;
    const refusedRebases = new Set<string>();
    for (;;) {
      const result = await this.sendOnce(batch, answerDeadline, budget);
      if (result.ok) {
        acceptSourceBatch(batch.file, batch.revision, result.revision, result.locators);
        // A revision is a content hash: our write can recreate an earlier
        // revision's bytes with the elements permuted (an ABA). Receipts out of
        // or into that earlier occurrence describe other elements; following
        // them would bridge a stale batch onto the wrong element.
        for (const [key, receipt] of this.receipts) {
          if (!key.startsWith(`${batch.file}#`)) continue;
          if (key === `${batch.file}#${result.revision}` || receipt.revision === result.revision) this.receipts.delete(key);
        }
        const locators = new Map<string, SourceLocator | null>();
        for (const [handle, loc] of Object.entries(batch.elements)) locators.set(loc.stableId, result.locators[handle]);
        this.receipts.set(`${batch.file}#${batch.revision}`, { revision: result.revision, locators });
        // A receipt is only needed by edits made against a still-visible older
        // scene. Bound the cache across long-running editing sessions.
        if (this.receipts.size > 100) this.receipts.delete(this.receipts.keys().next().value!);
        return result;
      }
      if (!result.conflict || !result.revision) return result;
      // The server could not rebase from this revision onto result.revision.
      refusedRebases.add(`${batch.revision}>${result.revision}`);
      if (!await this.waitForScene(batch.file, result.revision, sceneDeadline())) return timeout;
      // A sequence of our own writes has a proof of identity for every element.
      // Follow that proof as far as it goes, including elements deleted
      // locally while HMR lagged; the server rebases what remains, if it can.
      let revision = batch.revision;
      let elements = { ...batch.elements };
      const visited = new Set<string>();
      while (revision !== result.revision && !visited.has(revision)) {
        visited.add(revision);
        const receipt = this.receipts.get(`${batch.file}#${revision}`);
        if (!receipt || receipt.revision === revision) break;
        const next: typeof elements = {};
        for (const [handle, loc] of Object.entries(elements)) {
          const updated = loc.stableId === "__root__" ? loc : receipt.locators.get(loc.stableId);
          if (!updated) {
            const referenced = batch.operations.some((op) => "target" in op && op.target === handle || "parent" in op && op.parent === handle || "children" in op && Array.isArray(op.children) && op.children.includes(handle) || "children" in op && Array.isArray(op.children) && op.children.includes(handle) || op.method === "patchArrowTerminal" && typeof op.value !== "string" && op.value.ref === handle);
            if (referenced) return { ok: false, error: `Source edit refused: ${handle} no longer exists` };
            continue;
          }
          next[handle] = updated;
        }
        elements = next; revision = receipt.revision;
      }
      if (revision !== result.revision && refusedRebases.has(`${revision}>${result.revision}`)) {
        // A write we did not make touched an element this edit names (or made
        // it ambiguous). A surviving canvas id (renderer reuse) is not proof
        // of source identity: refuse rather than transplant the edit.
        return { ok: false, error: "Source changed outside this canvas; the edit was refused because element identity could not be established. The canvas has been restored to source." };
      }
      batch = { ...batch, revision, elements };
      if (Date.now() >= answerDeadline) return { ok: false, conflict: true, error: "Source kept changing while retrying the edit" };
    }
  }
}

export class CanvasBatch {
  readonly files = new Map<string, SourceBatch>();
  readonly rebased = new Set<string>();
  constructor(private editor: Editor, private writer: CanvasBatchWriter) {}
  source(handle: string, fallback?: SolidrawSource): string {
    const source = fallback ?? shapeSource(handle);
    if (!source?.revision || !source.tag) throw new Error(`No revision-scoped source locator for ${handle}`);
    let batch = this.files.get(source.file);
    if (!batch) {
      batch = { batchId: crypto.randomUUID(), file: source.file, revision: source.revision, elements: {}, operations: [] };
      this.files.set(source.file, batch);
      // Include all visible locators so the receipt covers every pending edit
      // made before HMR, not just the elements changed by this flush.
      for (const shape of this.editor.getCurrentPageShapes()) {
        const s = sourceOf(shape);
        if (s?.file !== source.file || s.revision !== batch.revision) continue;
        batch.elements[shape.id] = { stableId: s.stableId, line: s.line, column: s.column, tag: s.tag! };
      }
    }
    let loc = { stableId: source.stableId, line: source.line, column: source.column, tag: source.tag };
    if (batch.revision !== source.revision) {
      this.rebased.add(source.file);
      const translated = this.writer.translate(source.file, source.revision, batch.revision, loc);
      if (translated) loc = translated;
      else {
        const next: typeof batch.elements = {};
        for (const [id, previous] of Object.entries(batch.elements)) {
          const updated = this.writer.translate(source.file, batch.revision, source.revision, previous);
          if (!updated) throw new Error("The scene contains unrelated source revisions; the edit cannot be applied safely");
          next[id] = updated;
        }
        batch.elements = next; batch.revision = source.revision;
      }
    }
    batch.elements[handle] = loc;
    return handle;
  }
  operation(file: string, op: SourceOperation) {
    const batch = this.files.get(file);
    if (!batch) throw new Error(`Missing source batch for ${file}`);
    batch.operations.push(op);
  }
}
