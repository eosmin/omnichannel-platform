// sharp (images) is a native binary: it is loaded from node_modules, see docker/node-service.Dockerfile.
// The thread that parses a document (Step 7.3) is a second entry: dist/apps/worker/document-thread.js, next to main.js
// `pnpm sealed:sweep` (an operator's one-off command) is a third one: dist/apps/worker/sealed-sweep.js, in the image of the worker
module.exports = require('../../tools/rspack/nest-bundle.cjs')('worker', ['sharp'], {
  'document-thread': 'apps/worker/src/media/document-thread.entry.ts',
  'sealed-sweep': 'apps/worker/src/cli/sealed-sweep.main.ts'
})
