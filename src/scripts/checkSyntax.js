import { readdir } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

const EXCLUDED_DIRS = new Set(["node_modules", ".git"]);
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

async function collectJavaScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }

      const nested = await collectJavaScriptFiles(
        path.join(directory, entry.name),
      );
      files.push(...nested);
      continue;
    }

    if (entry.isFile() && JS_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(path.join(directory, entry.name));
    }
  }

  return files;
}

async function main() {
  const rootDir = path.resolve(process.argv[2] ?? process.cwd());
  const files = (await collectJavaScriptFiles(rootDir)).sort();

  if (files.length === 0) {
    console.error(`No JavaScript files found under ${rootDir}`);
    process.exitCode = 1;
    return;
  }

  const failures = [];

  for (const filePath of files) {
    const result = spawnSync(process.execPath, ["--check", filePath], {
      encoding: "utf8",
    });

    if (result.error) {
      failures.push({
        file: path.relative(rootDir, filePath),
        message: result.error.message,
      });
      continue;
    }

    if (result.status !== 0) {
      const output = (result.stderr || result.stdout || "").trim();
      failures.push({
        file: path.relative(rootDir, filePath),
        message: output || `node --check exited with status ${result.status}`,
      });
    }
  }

  if (failures.length > 0) {
    console.error(
      `Syntax check failed in ${failures.length} of ${files.length} file(s):\n`,
    );

    for (const failure of failures) {
      console.error(`--- ${failure.file} ---`);
      console.error(`${failure.message}\n`);
    }

    process.exitCode = 1;
    return;
  }

  console.log(`Syntax check passed for ${files.length} JavaScript file(s).`);
}

main().catch((error) => {
  console.error("Syntax check script failed:", error);
  process.exitCode = 1;
});
