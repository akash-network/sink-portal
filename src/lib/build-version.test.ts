import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { build } from "vite";
import { buildVersion } from "../../scripts/build-version-plugin.mts";

test("separate release builds agree on their version and detect changed frontend inputs", async (t) => {
  await mkdir(".cache", { recursive: true });
  const root = await mkdtemp(".cache/build-version-");
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["src", "shared", "public", "scripts", ".cache"])
    await mkdir(join(root, path));
  const source = 'document.documentElement.dataset.label = "first";';
  for (const [path, contents] of Object.entries({
    "index.html": '<script type="module" src="/src/main.ts"></script>',
    "src/main.ts": `${source}\ndocument.documentElement.dataset.build = PORTAL_BUILD_ID;`,
    "package.json": '{"type":"module"}',
    "package-lock.json": '{"lockfileVersion":3}',
    "tsconfig.json": "{}",
    "tsconfig.node.json": "{}",
    "vite.config.mts": "export default {};",
    ".cache/chain-sdk.tgz": "sdk fixture",
  }))
    await writeFile(join(root, path), contents);
  const compile = async (projectId = "public-project") => {
    await build({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [buildVersion()],
      define: { WALLETCONNECT_PROJECT_ID: JSON.stringify(projectId) },
      build: {
        modulePreload: false,
        rolldownOptions: { output: { entryFileNames: "app.js" } },
      },
    });
    const { id } = JSON.parse(
      await readFile(join(root, "dist/build.json"), "utf8"),
    );
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.ok((await readFile(join(root, "dist/app.js"), "utf8")).includes(id));
    return id;
  };
  const first = await compile();
  assert.equal(
    await compile(),
    first,
    "identical release inputs must agree across builds",
  );
  await writeFile(
    join(root, "src/main.ts"),
    "document.documentElement.dataset.build = PORTAL_BUILD_ID;",
  );
  const changed = await compile();
  assert.notEqual(
    changed,
    first,
    "changed client code must invalidate an old tab",
  );
  assert.notEqual(
    await compile("different-project"),
    changed,
    "public build configuration must affect the version",
  );
  await writeFile(join(root, ".cache/chain-sdk.tgz"), "updated sdk fixture");
  assert.notEqual(
    await compile(),
    changed,
    "changed SDK types must invalidate an old tab",
  );
});
