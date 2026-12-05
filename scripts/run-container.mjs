import { spawn } from "node:child_process";
import path from "node:path";
import { bindHostForConfig, evaluateDeploymentSecurity } from "../app/deployment-security.ts";

const root = path.resolve(import.meta.dirname, "..");
const deployment = evaluateDeploymentSecurity(process.env);
if (!deployment.secure) {
  console.error("Neo Ledger 配置检查失败：");
  for (const issue of deployment.blocking) console.error(`- [${issue.code}] ${issue.message}`);
  process.exit(1);
}
for (const warning of deployment.warnings)
  console.warn(`[${warning.code}] ${warning.message}`);
const mode = deployment.mode ?? "local";
const bindHost = bindHostForConfig(process.env, mode);
// NAS uses the native Node SQLite adapter built into the server bundle. Serve
// that bundle directly with Vinext's production Node server instead of adding
// Wrangler's local Worker/ProxyWorker runtime around a Node process.
const vinext = path.join(root, "node_modules", "vinext", "dist", "cli.js");
const args = [
  vinext,
  "start",
  "--hostname",
  bindHost,
  "--port",
  String(process.env.PORT || "3000"),
];

const child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
