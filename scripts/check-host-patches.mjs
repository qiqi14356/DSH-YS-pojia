import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const core = await import(pathToFileURL(path.join(root, "lib", "core.js")).href);

const st = await core.gatherState();
console.log(
  `[patch-check] surface=${st.surface} target=${st.host_target || "unknown"} ` +
  `applied=${st.patches_applied} pending=${st.patches_pending} drifted=${st.patches_drifted} na=${st.patches_na}`,
);
if (st.patches_drifted > 0) {
  for (const p of core.ALL_PATCHES) {
    if (st.patch_status?.[p.id] === "drifted") {
      console.error(`[patch-drifted] #${p.id} ${p.name} (${p.file})`);
    }
  }
  process.exit(1);
}
