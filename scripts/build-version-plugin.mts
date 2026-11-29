import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";

export function buildVersion(): Plugin {
  let id: string;
  return {
    name: "portal-build-version",
    apply: "build",
    async config(config, env) {
      const root = resolve(config.root ?? ".");
      const files = [
        "index.html",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
        "tsconfig.node.json",
        "vite.config.mts",
        ".cache/chain-sdk.tgz",
      ];
      const collect = async (directory: string) => {
        for (const entry of await readdir(join(root, directory), {
          withFileTypes: true,
        })) {
          const path = `${directory}/${entry.name}`;
          if (entry.isDirectory()) await collect(path);
          else if (entry.isFile()) files.push(path);
        }
      };
      for (const directory of ["src", "shared", "public", "scripts"])
        await collect(directory);
      const hash = createHash("sha256");
      hash.update(
        JSON.stringify({
          mode: env.mode,
          define: Object.keys(config.define ?? {})
            .sort()
            .map((name) => [name, config.define?.[name]]),
        }),
      );
      for (const path of files.sort()) {
        hash
          .update(path)
          .update("\0")
          .update(await readFile(join(root, path)))
          .update("\0");
      }
      id = hash.digest("hex");
      return { define: { PORTAL_BUILD_ID: JSON.stringify(id) } };
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "build.json",
        source: JSON.stringify({ id }),
      });
    },
  };
}
