import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ApiError } from "./lib/api.ts";
import "./index.css";

if (localStorage.getItem("theme") === "dark" || (!localStorage.getItem("theme") && window.matchMedia("(prefers-color-scheme: dark)").matches)) {
  document.documentElement.classList.add("dark");
}

const client = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, err) => !(err instanceof ApiError && err.status === 401) && n < 2,
      refetchOnWindowFocus: true,
    },
  },
});
// A 401 anywhere means the session expired: show the sign-in screen.
client.getQueryCache().subscribe((e) => {
  if (e.type === "updated" && e.query.state.error instanceof ApiError && e.query.state.error.status === 401) {
    client.setQueryData(["session"], { authenticated: false });
  }
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
