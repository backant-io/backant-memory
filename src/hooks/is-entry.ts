import { basename } from "node:path";

/** `claude -p` and the Agent SDK: no person sits in front of the session. */
export const isHeadless = (env: NodeJS.ProcessEnv = process.env): boolean => (env.CLAUDE_CODE_ENTRYPOINT ?? "").startsWith("sdk");

/**
 * True only when this hook's own file is the script node was started with.
 * `import.meta.url === pathToFileURL(argv[1])` is not enough: the bundler inlines
 * the hooks into dist/cli.js, where import.meta.url IS argv[1], so the daemon ran
 * the hook's entry code on its first /digest and exited 0 (2026-12-11).
 */
export function isHookEntry(name: string, argv1: string | undefined = process.argv[1]): boolean {
  return !!argv1 && basename(argv1).replace(/\.[cm]?[jt]s$/, "") === name;
}
