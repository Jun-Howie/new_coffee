import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const projectPath = (relative) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: projectPath('../src/coffee_helper/static/stage-webgpu/'),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    license: { fileName: 'THIRD-PARTY-LICENSES.md' },
    rolldownOptions: {
      input: {
        preview: projectPath('./index.html'),
        gearFlight: projectPath('./gear-flight.html'),
        index: projectPath('./src/stage-webgpu/index.js'),
      },
      preserveEntrySignatures: 'strict',
      output: {
        entryFileNames: (chunk) => chunk.name === 'index' ? 'index.js' : 'assets/[name]-[hash].js',
      },
    },
  },
});
