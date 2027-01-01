import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

interface PackageOptions {
  Arborist: unknown;
  cache: string;
  ignoreScripts: boolean;
  offline: boolean;
}

type Transfer = (src: string, dest: string, options: PackageOptions) => Promise<object>;

interface Tarball {
  file: Transfer;
}

interface PackageTools {
  tarball: Tarball;
  extract: Transfer;
}

it("round trips a local npm package through OpenCode's installed archive tools", async () => {
  let base = new URL(import.meta.url);

  for (const name of ["@opencode/sdk", "@opencode/util"]) {
    const manifest = findPackageJSON(name, base);

    if (!manifest) {
      throw new Error("Missing dependency " + name);
    }

    base = pathToFileURL(realpathSync(manifest));
  }

  const installed = createRequire(base);

  const root = await mkdtemp(join(tmpdir(), "opencode-package-"));
  const source = join(root, "source");
  const archive = join(root, "fixture.tgz");
  const target = join(root, "output");

  const arborist: unknown = installed("@npmcli/arborist");

  const options = {
    Arborist: arborist,
    cache: join(root, "cache"),
    ignoreScripts: true,
    offline: true,
  };

  // SAFETY: pacote ships untyped CommonJS. The fixture exercises both methods on the installed copy.
  const pacote = installed("pacote") as PackageTools;

  try {
    await mkdir(source);
    const pkg = { name: "fixture", version: "1.0.0", files: ["index.js"] };
    await writeFile(join(source, "package.json"), JSON.stringify(pkg));
    await writeFile(join(source, "index.js"), "export default 42;");
    await pacote.tarball.file(source, archive, options);
    await pacote.extract(archive, target, options);
    expect(await readFile(join(target, "index.js"), "utf8")).toBe("export default 42;");
    expect(JSON.parse(await readFile(join(target, "package.json"), "utf8"))).toEqual(pkg);
    await writeFile(archive, "incomplete download");
    await expect(pacote.extract(archive, target, options)).rejects.toThrow(/archive|invalid/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
