// Test double for the Claude Code CLI. It is run with `node`, receives the
// same argument layout as the real CLI, and changes behaviour according to
// the "__fake" key of .generation/spec.json inside its working directory.
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const promptIndex = args.indexOf("-p");
const prompt = promptIndex >= 0 ? args[promptIndex + 1] : "";
const cwd = process.cwd();

let spec = {};
try {
  spec = JSON.parse(await readFile(path.join(cwd, ".generation", "spec.json"), "utf8"));
} catch {
  spec = {};
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const writeTool = (file) =>
  emit({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Write", input: { file_path: file, content: "SECRET-BODY" } }] },
  });
const success = (text) =>
  emit({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 2 });

async function create() {
  await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(path.join(cwd, "src", "Main.server.lua"), "print('generated')\n");
  await writeFile(path.join(cwd, "default.project.json"), "{\"name\":\"game\"}\n");
  writeTool("src/Main.server.lua");
  writeTool("default.project.json");
  success("Created the project.");
}

// Routes build the spec from the project, so the mode may also be carried in
// the project name as "FAKE:<mode> ...".
const titleMode = typeof spec.title === "string" ? /^FAKE:(\w+)/.exec(spec.title)?.[1] : undefined;
const baseMode = spec.__fake ?? titleMode;
// A modify prompt for a project the success fake already created is a modification.
const fakeMode =
  baseMode === "success" && prompt.includes("already exists") ? "modify" : baseMode;

switch (fakeMode) {
  case "success":
    await create();
    break;
  case "modify": {
    if (!prompt.includes("already exists")) {
      process.stderr.write("modify prompt missing context\n");
      process.exit(4);
    }
    const target = path.join(cwd, "src", "Main.server.lua");
    await appendFile(target, "-- modified\n");
    writeTool("src/Main.server.lua");
    success("Modified the existing script.");
    break;
  }
  case "error_result":
    emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "Build step failed." });
    process.exit(1);
    break;
  case "crash":
    process.stderr.write("unexpected crash\n");
    process.exit(3);
    break;
  case "hang":
  case "slow":
    emit({ type: "system", subtype: "init" });
    writeTool("src/started.lua");
    // Keep the process alive until it is killed; an unresolved promise alone
    // lets Node exit with code 13.
    setInterval(() => {}, 1000);
    break;
  default:
    process.stderr.write(`unknown fake mode: ${String(fakeMode)}\n`);
    process.exit(2);
}
