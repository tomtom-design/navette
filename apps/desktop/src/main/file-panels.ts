/*
 * The database panels (T147): Export Database…'s save panel and Import Database…'s open panel, shown by main on the
 * window, so the renderer never sends a path. A background launch (the e2e suite, the driver, screenshot mode) never
 * shows one: it answers from a script main keeps in `globalThis.__navetteFilePanels` (like the quit dialog's), and
 * without a scripted answer it behaves as if the panel was cancelled. Main validates a scripted path like a chosen
 * one. No Electron import: testable in Node.
 */

export const FILE_PANELS_GLOBAL = '__navetteFilePanels';

/** What main asks the panel for. */
export interface FilePanelRequest {
  kind: 'save' | 'open';
  title: string;
  message?: string;
  buttonLabel?: string;
  /** Save: the suggested file (folder and name). Open: the folder it starts in. */
  defaultPath?: string;
}

/** Answers to give (absolute paths, `null` for a cancel), oldest first, and the requests answered. */
export interface FilePanelScript {
  answers: Array<string | null>;
  asked: FilePanelRequest[];
}

/** A background launch's panel: the next scripted answer, else cancelled (undefined). */
export function backgroundPanelAnswer(script: FilePanelScript, request: FilePanelRequest, log?: (line: string) => void): string | undefined {
  const answer = script.answers.shift() ?? undefined;
  script.asked.push(request);
  if (script.asked.length > 50) script.asked.splice(0, script.asked.length - 50);
  log?.(`background launch: “${request.title}” ${request.kind} panel skipped (${answer ? 'answered from the script' : 'treated as cancelled'})`);
  return answer;
}
