import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthenticatedApi } from "./api";
import { AuthProvider, createUserManager } from "./auth";
import { loadRuntimeConfig } from "./config";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

loadRuntimeConfig()
  .then((config) => {
    const manager = createUserManager(config);
    root.render(
      <StrictMode>
        <AuthProvider config={config} manager={manager}>
          <AuthenticatedApi base={config.apiBase}>
            <App />
          </AuthenticatedApi>
        </AuthProvider>
      </StrictMode>,
    );
  })
  .catch((e: Error) => {
    root.render(<p role="alert">trailview could not start: {e.message}</p>);
  });
