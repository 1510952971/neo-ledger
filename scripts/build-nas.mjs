import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const configPath = path.join(root, "vite.config.ts");
if (fs.existsSync(configPath)) {
  console.error("Refusing to replace an existing vite.config.ts");
  process.exit(1);
}

const config = `import path from "node:path";
import { fileURLToPath } from "node:url";
import vinext from "vinext";
import { defineConfig } from "vite";
const root = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  plugins: [vinext()],
  resolve: { alias: [{ find: "cloudflare:workers", replacement: path.join(root, "app/node-runtime-env.ts") }] },
});
`;
fs.writeFileSync(configPath, config, { flag: "wx", mode: 0o600 });

try {
  const child = spawn(process.execPath, [path.join(root, "node_modules/vinext/dist/cli.js"), "build"], {
    cwd: root,
    env: { ...process.env, NEO_RUNTIME_TARGET: "node" },
    stdio: "inherit",
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status, signal) => resolve(signal ? 1 : status ?? 1));
  });
  process.exitCode = code;
} finally {
  fs.rmSync(configPath, { force: true });
}
