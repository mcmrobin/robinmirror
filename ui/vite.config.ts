import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	root: "ui",
	plugins: [react()],
	build: { outDir: "../dist/ui", emptyOutDir: true },
	server: { proxy: { "/api": "http://localhost:8090" } }
});
