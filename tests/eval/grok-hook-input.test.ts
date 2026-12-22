import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeHookInput, wrapHookCommand } from "../../eval/grok-hook-input.mjs";

describe("hook input names for this runner", () => {
  it("maps a stop and a file read to the names the capture hook reads", () => {
    const stop = JSON.parse(claudeHookInput(JSON.stringify({
      hookEventName: "stop",
      sessionId: "s1",
      lastAssistantMessage: "saved in src/flask/cli.py",
      stopHookActive: false,
    })));
    expect(stop.hook_event_name).toBe("Stop");
    expect(stop.session_id).toBe("s1");
    expect(stop.last_assistant_message).toBe("saved in src/flask/cli.py");
    expect(stop.stop_hook_active).toBe(false);

    const read = JSON.parse(claudeHookInput(JSON.stringify({
      hookEventName: "post_tool_use",
      sessionId: "s1",
      toolName: "read_file",
      toolInput: { target_file: "/repo/src/flask/cli.py", offset: 1 },
    })));
    expect(read.hook_event_name).toBe("PostToolUse");
    expect(read.tool_name).toBe("read_file");
    expect(read.tool_input.file_path).toBe("/repo/src/flask/cli.py");
    expect(read.tool_input.offset).toBe(1);
  });

  it("leaves a payload that already uses those names unchanged", () => {
    const raw = {
      hook_event_name: "Stop",
      session_id: "s1",
      last_assistant_message: "ok",
      tool_name: "Read",
      tool_input: { file_path: "a.ts" },
    };
    expect(JSON.parse(claudeHookInput(JSON.stringify(raw)))).toMatchObject(raw);
  });

  it("runs the wrapped command with the mapped stdin", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-input-"));
    try {
      const out = join(dir, "seen.json");
      const command = `${process.execPath} -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>require("fs").writeFileSync(process.argv[1], s))' ${JSON.stringify(out)}`;
      const wrapped = wrapHookCommand(process.execPath, join(process.cwd(), "eval", "grok-hook-input.mjs"), command);
      const r = spawnSync("sh", ["-c", wrapped], {
        input: JSON.stringify({ hookEventName: "stop", lastAssistantMessage: "hello from the answer", sessionId: "s1" }),
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      const seen = JSON.parse(readFileSync(out, "utf8"));
      expect(seen.hook_event_name).toBe("Stop");
      expect(seen.last_assistant_message).toBe("hello from the answer");
      expect(seen.session_id).toBe("s1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
