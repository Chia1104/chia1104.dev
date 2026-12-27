"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { BotPose } from "@chia/shaders/bot-pose";
import { DockMode } from "@chia/ui/dock";

interface ChatDockStore {
  mode: DockMode;
  setMode: (mode: DockMode) => void;
  toggle: () => void;
  /** What the conversation on show has the agent doing; idle while none is. */
  pose: BotPose;
  setPose: (pose: BotPose) => void;
}

/**
 * Whether the chat is open belongs to the tab, not the URL: reading a post keeps the conversation
 * beside it, and a sign-in round trip comes back to it. A new visit starts closed. The width is
 * the shell's own, kept across tabs.
 */
export const useChatDockStore = create<ChatDockStore>()(
  persist(
    (set) => ({
      mode: DockMode.Closed,
      setMode: (mode) => set({ mode }),
      toggle: () =>
        set((state) => ({
          mode:
            state.mode === DockMode.Closed ? DockMode.Open : DockMode.Closed,
        })),
      pose: BotPose.Idle,
      setPose: (pose) => set({ pose }),
    }),
    {
      name: "CHAT_DOCK_STORE",
      version: 2,
      // Earlier shapes are dropped; the chat starts closed.
      migrate: () => ({}),
      storage: createJSONStorage(() => sessionStorage),
      partialize: ({ mode }) => ({ mode }),
      // Rehydrating on mount keeps the server's closed chat and the first client render in step.
      skipHydration: true,
    }
  )
);
