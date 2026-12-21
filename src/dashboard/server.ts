import { fileURLToPath } from "node:url";
import { createDashboardServer } from "./http.js";
import { DashboardStore } from "./store.js";

const local = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const store = new DashboardStore(local(".omega/night-shift/checkpoints.sqlite"), local("runs"));
const server = createDashboardServer(store, local("dist/dashboard-web"));
server.once("error", () => {
  console.error("Could not bind the dashboard to 127.0.0.1:4173. Check whether that port is already in use.");
  process.exitCode = 1;
});
server.listen(4173, "127.0.0.1", () => console.log("Night Shift dashboard: http://127.0.0.1:4173"));
