import { defineConfig } from "vite";

// The page is static: GitHub Pages serves dist/site, with the image and its
// packs under image/ (copied from dist/image by the workflow, or served from
// web/public/image -> ../../dist/image in development).
export default defineConfig({
	root: "web",
	base: "./",
	build: { outDir: "../dist/site", emptyOutDir: true, target: "es2022", copyPublicDir: true },
	optimizeDeps: { exclude: ["unkernel"] },
	worker: { format: "es" },
	server: { port: 5173, strictPort: true },
});
