import { Annotation, Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { editorInfoField } from "obsidian";
import diff from "fast-diff";
import type { YjsSyncEngine } from "./sync-engine";
import { ORIGIN_CM6_LOCAL } from "./disk-bridge";

export const RemoteSyncAnnotation = Annotation.define<boolean>();

/**
 * Direct CodeMirror 6 <-> Y.Text transaction bridge.
 *
 * Unlike third-party CM6 wrappers that hijack Obsidian's undo stack or break across
 * CM6/Obsidian upgrades, this plugin listens to native CM6 change sets and forwards
 * exact character deltas to Yjs, while remote Yjs updates patch CM6 via native
 * `view.dispatch({ changes, annotations: RemoteSyncAnnotation.of(true) })` which
 * automatically preserves cursor, selection, live preview, Properties UI, and mobile editing.
 */
export function createYjsEditorExtension(getEngine: () => YjsSyncEngine | null): Extension {
  return ViewPlugin.fromClass(
    class {
      update(update: ViewUpdate): void {
        if (!update.docChanged) return;
        for (const tr of update.transactions) {
          if (tr.annotation(RemoteSyncAnnotation)) {
            return;
          }
        }
        const engine = getEngine();
        if (!engine) return;
        const info = update.state.field(editorInfoField, false);
        const filePath = info?.file?.path;
        if (!filePath) return;

        const ytext = engine.getLiveYTextForPath(filePath);
        if (!ytext || !ytext.doc) {
          // Note not mounted yet (e.g., opened during initial sync or after mobile resume): pin & mount immediately
          engine.ensurePathPinned(filePath);
          return;
        }

        const nextText = update.state.doc.toString();
        const prevDocLen = update.startState.doc.length;

        // Fast path: if Y.Text matches startState length, replay exact CM6 character changes
        if (ytext.length === prevDocLen) {
          ytext.doc.transact(() => {
            let offset = 0;
            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              const delLen = toA - fromA;
              const insText = inserted.toString();
              if (delLen > 0) {
                ytext.delete(fromA + offset, delLen);
              }
              if (insText.length > 0) {
                ytext.insert(fromA + offset, insText);
              }
              offset += insText.length - delLen;
            });
          }, ORIGIN_CM6_LOCAL);

          // Safety invariant check: if any race caused drift, reconcile via minimal diff
          if (ytext.toString() !== nextText) {
            engine.applyDiffToLiveYText(ytext, nextText, ORIGIN_CM6_LOCAL);
          }
        } else {
          engine.applyDiffToLiveYText(ytext, nextText, ORIGIN_CM6_LOCAL);
        }

        engine.markLocalTextSeen(filePath, nextText);
        engine.notifyNoteEdited(filePath);
      }
    }
  );
}

/**
 * Applies remote Yjs text to an open CodeMirror 6 EditorView using minimal character
 * changes so the user's cursor, scroll position, and live preview stay smooth.
 */
export function patchEditorViewToText(view: EditorView, targetText: string): boolean {
  const currentText = view.state.doc.toString();
  if (currentText === targetText) return false;

  const diffs = diff(currentText, targetText);
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let pos = 0;

  for (const [op, text] of diffs) {
    if (op === diff.EQUAL) {
      pos += text.length;
    } else if (op === diff.DELETE) {
      changes.push({ from: pos, to: pos + text.length, insert: "" });
      pos += text.length;
    } else if (op === diff.INSERT) {
      changes.push({ from: pos, to: pos, insert: text });
    }
  }

  if (changes.length === 0) return false;
  view.dispatch({
    changes,
    annotations: RemoteSyncAnnotation.of(true),
  });
  return true;
}
