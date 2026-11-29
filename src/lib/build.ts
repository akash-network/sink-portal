import { z } from "zod";

declare const PORTAL_BUILD_ID: string;
const build = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) });

export async function assertCurrentBuild() {
  if (typeof PORTAL_BUILD_ID === "undefined") return;
  let current: z.infer<typeof build>;
  try {
    const response = await fetch("/build.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Build unavailable");
    current = build.parse(await response.json());
  } catch {
    throw new Error(
      "Could not check for portal updates. Reload this page and try again.",
    );
  }
  if (current.id !== PORTAL_BUILD_ID)
    throw new Error(
      "The portal has been updated. Reload this page and review the transfer again.",
    );
}
