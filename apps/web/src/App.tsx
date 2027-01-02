import { useQuery } from "@tanstack/react-query";
import { Suspense, lazy } from "react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Layout, SignIn } from "./components/Layout.tsx";
import { Spinner } from "./components/ui.tsx";
import { api } from "./lib/api.ts";
import { usePath } from "./lib/router.tsx";
import { Brain } from "./pages/Brain.tsx";
import { MemoryPage } from "./pages/Memory.tsx";
import { Models } from "./pages/Models.tsx";
import { Connectors } from "./pages/Connectors.tsx";
import { Goals } from "./pages/Goals.tsx";
import { Inbox } from "./pages/Inbox.tsx";
import { Settings } from "./pages/Settings.tsx";
import { Setup } from "./pages/Setup.tsx";
import { Tasks } from "./pages/Tasks.tsx";
import { Learning } from "./pages/Learning.tsx";
import { People } from "./pages/People.tsx";
import { Time } from "./pages/Time.tsx";
import { Today } from "./pages/Today.tsx";
// Recharts is heavy: load the Usage page on demand.
const Usage = lazy(() => import("./pages/Usage.tsx").then((m) => ({ default: m.Usage })));
// The full-page chat (AI Elements + markdown renderer) is also loaded on demand.
const ChatPage = lazy(() => import("./pages/Chat.tsx").then((m) => ({ default: m.ChatPage })));
// Background tasks & schedules (pulls in the motion-based shimmer): on demand too.
const Background = lazy(() => import("./pages/Background.tsx").then((m) => ({ default: m.Background })));
const Review = lazy(() => import("./pages/Review.tsx").then((m) => ({ default: m.Review })));

const PAGES: Record<string, React.ComponentType> = {
  "/": Today,
  "/chat": ChatPage,
  "/tasks": Tasks,
  "/background": Background,
  "/goals": Goals,
  "/people": People,
  "/learning": Learning,
  "/review": Review,
  "/time": Time,
  "/brain": Brain,
  "/memory": MemoryPage,
  "/inbox": Inbox,
  "/usage": Usage,
  "/models": Models,
  "/connectors": Connectors,
  "/settings": Settings,
  "/setup": Setup,
};

export function App() {
  const path = usePath();
  const session = useQuery({ queryKey: ["session"], queryFn: () => api.get<{ authenticated: boolean }>("/api/session"), staleTime: Infinity });
  if (session.isLoading) return <Spinner />;
  if (!session.data?.authenticated) return <SignIn />;
  const Page = PAGES[path] ?? Today;
  return (
    <TooltipProvider delayDuration={300}>
      <Layout>
        <Suspense fallback={<Spinner />}>
          <Page />
        </Suspense>
      </Layout>
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}
