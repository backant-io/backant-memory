import { describe, expect, it } from "vitest";
import { allowRulesFor, bashPrefixes, shellDecision } from "../../eval/readonly-shell.mjs";

describe("read-only shell gate", () => {
  it("allows the commands the Claude harness allows, and denies interpreters", () => {
    expect(shellDecision("ls -la src").decision).toBe("allow");
    expect(shellDecision("wc -l src/flask/cli.py").decision).toBe("allow");
    expect(shellDecision("git log -n 5 -- src/flask/cli.py").decision).toBe("allow");
    expect(shellDecision("git show HEAD:src/flask/cli.py").decision).toBe("allow");
    expect(shellDecision("git grep -n SECRET_KEY").decision).toBe("allow");
    expect(shellDecision("ls && wc -l README").decision).toBe("allow");
    expect(shellDecision('python3 -c "print(1)"').decision).toBe("deny");
    expect(shellDecision("node -e 'process.stdout.write(1)'").decision).toBe("deny");
    expect(shellDecision("mkdir notes").decision).toBe("deny");
    expect(shellDecision("touch a").decision).toBe("deny");
    expect(shellDecision("tee out").decision).toBe("deny");
  });

  it("denies a write hidden behind a read-only command", () => {
    expect(shellDecision("ls && python3 -c 'open(\"a\",\"w\")'").decision).toBe("deny");
    expect(shellDecision("cat file > other").decision).toBe("deny");
    expect(shellDecision("ls $(whoami)").decision).toBe("deny");
    expect(shellDecision("FOO=1 ls").decision).toBe("deny");
    expect(shellDecision("").decision).toBe("deny");
  });

  it("allows an arm's own Bash rule and turns prefixes into grok allow rules", () => {
    const extra = bashPrefixes(["Bash(backant-memory *)", "Bash(git grep:*)", "Read"]);
    expect(extra).toEqual(["backant-memory", "git grep"]);
    expect(shellDecision("backant-memory recall --cue x --k 4", extra).decision).toBe("allow");
    expect(shellDecision("backant-memory write --tier stm --content y", extra).decision).toBe("allow");
    expect(allowRulesFor(["git grep", "backant-memory"])).toEqual([
      "Bash(git grep:*)",
      "Bash(backant-memory:*)",
    ]);
  });
});
