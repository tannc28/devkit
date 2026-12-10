import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./ds/tokens.css";
import "./ds/base.css";
import "./ds/components.css";
import { app, inTauri } from "./lib/ipc";
import { runE2eIfRequested } from "./shell/e2e";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Two frames after the first render the shell is on screen; report it for the startup benchmark.
let e2eStarted = false;
const startE2e = () => {
  if (e2eStarted) return;
  e2eStarted = true;
  runE2eIfRequested();
};
requestAnimationFrame(() =>
  requestAnimationFrame(() => {
    if (inTauri) app.reportFirstPaint(performance.now()).catch(() => {});
    startE2e();
  }),
);
// No frames arrive while the screen is locked; backend-only test scripts must still run.
setTimeout(startE2e, 1500);
