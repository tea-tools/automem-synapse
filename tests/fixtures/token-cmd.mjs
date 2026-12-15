// Stub token command for tests. NEVER a real credential provider.
// argv[2] = invocation-sentinel file (one line appended per run); argv[3] = mode.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const [sentinel, mode, value] = process.argv.slice(2);
appendFileSync(sentinel, mode === "sleep" ? `${mode} ${process.pid}\n` : `${mode}\n`);
const hang = () => { process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000); };

switch (mode) {
  case "ok": process.stdout.write(`${value}\n`); break;
  case "multiline": process.stdout.write("tok\nInjected: x\n"); break;
  case "exit": process.stderr.write("SECRET-IN-STDERR"); process.exitCode = 3; break;
  case "empty": break;
  case "sleep": hang(); break;
  case "bigerr": process.stderr.write("e".repeat(9000)); process.stdout.write("tok"); break;
  case "grandchild":
    spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { stdio: "inherit" });
    hang();
    break;
  default: process.exitCode = 99;
}
