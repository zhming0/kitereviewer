import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

export default defineConfig({
  plugins: [svelte()],
  define: {
    MODEL_IDS: JSON.stringify({
      OpenAI: openaiProvider()
        .getModels()
        .map((m) => m.id),
      Anthropic: anthropicProvider()
        .getModels()
        .map((m) => m.id),
    }),
  },
  build: { outDir: "../cli/dist", emptyOutDir: true },
});
