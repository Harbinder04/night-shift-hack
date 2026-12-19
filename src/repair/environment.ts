import { join } from "node:path";
import { loadEnvFile } from "node:process";

export function loadRepairEnvironment(root: string) {
  try { loadEnvFile(join(root, ".env")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not load the Repair Agent environment file.");
  }
  return process.env;
}
