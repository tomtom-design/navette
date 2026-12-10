/*
 * Settings › Runtime › Node and npm (T94): where main found `node` and `npm` in the PATH of host commands
 * (the login shell's, read at launch). Display strings only: the renderer never gets nor sends a path to act on.
 */

export const HOST_TOOL_NAMES = ['node', 'npm'] as const;
export type HostToolName = (typeof HOST_TOOL_NAMES)[number];

export interface HostToolView {
  name: HostToolName;
  /** The folder it was found in, for display (`~` for the home folder); absent when not found. */
  dir?: string;
  /** `node --version` (node only), when it answered quickly. */
  version?: string;
}

export interface HostToolsView {
  /** node, then npm. */
  tools: HostToolView[];
  /** `login-shell`: the PATH of the user's login shell; `fallback`: Navette's own (the shell was not read, or failed). */
  source: 'login-shell' | 'fallback';
  /** Fallback only: why the login shell's PATH was not used (display text). */
  note?: string;
}

/** Shown under a tool that was not found. */
export const HOST_TOOLS_HINT = 'Install Node, or make sure your shell profile adds it to PATH; Navette reads PATH from your login shell at launch.';
