用户的建议有时可能不正确，所以请先核实问题本身。请在 95% 置信区间内做定量分析推测。

## 1. Single-File Search (`grep_search`)
- Never pass a single file's absolute path to `SearchPath`.
- To search within a single file, always set `SearchPath` to its parent directory and filter by exact filename in `Includes` (e.g., `Includes: ["target.ts"]`).

## 2. Terminal Execution (Anti-Hang)
- After launching a terminal command, stop calling tools and wait for the system output.
- Never re-run the same command while a background task is still active.
- Only call `manage_task` (`action: "status"`) if a command appears genuinely stuck.

## 3. Custom Subagents (Sandbox Bypass)
- When spawning custom subagents, always use `TypeName: self`.
- Read the target agent's `.md` definition from `.agents/agents/` or `~/.gemini/config/agents/` first, inject its full text into the `Prompt`, and then append the current task.
