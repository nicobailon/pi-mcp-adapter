import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
// The jiti Pi loads extensions with.
const piRequire = createRequire(join(repo, "node_modules/@earendil-works/pi-coding-agent/package.json"));
const { createJiti } = piRequire("jiti");
const babelTransform = piRequire(join(dirname(piRequire.resolve("jiti/package.json")), "dist/babel.cjs"));

it("an import that runs while session_start loads pi-builtin-mcp.ts in the background gets a loaded onboarding-state.ts (#1010)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmcp-startup-import-"));
  const rootFile = join(dir, "root.ts");
  writeFileSync(rootFile, [
    `import ${JSON.stringify(join(repo, "index.ts"))};`,
    `export const startBuiltin = () => import(${JSON.stringify(join(repo, "pi-builtin-mcp.ts"))});`,
    `export const readOnboarding = () => import(${JSON.stringify(join(repo, "onboarding-state.ts"))}).then((m) => m.loadOnboardingState());`,
  ].join("\n"));

  let armed = false;
  let concurrentRead: Promise<unknown> | undefined;
  // Pi's compiled binary options. With fsCache off, jiti transforms each module right before it evaluates it.
  const jiti = createJiti(import.meta.url, {
    fsCache: false,
    moduleCache: false,
    tryNative: false,
    transform: (options: { filename: string }) => {
      if (armed && options.filename.endsWith("onboarding-state.ts")) queueMicrotask(() => { concurrentRead = root.readOnboarding(); });
      return babelTransform(options);
    },
  });
  const root = await jiti.import(rootFile);
  armed = true;
  await root.startBuiltin();

  await expect(concurrentRead ?? root.readOnboarding()).resolves.toMatchObject({ version: 1 });
}, 60_000);
