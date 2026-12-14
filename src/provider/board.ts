import { createRequire } from "node:module";

// Keep snapshot builders, hubs and seats on the same release as the running CLI.
export const boardVersion: string = createRequire(import.meta.url)("@vercel/board/package.json").version;

export const installBoard = `
mkdir -p /opt/quorum-hub
cli=/opt/quorum-hub/node_modules/.bin/vb
if [ "$("$cli" --version 2>/dev/null || true)" != "${boardVersion}" ]; then
  npm --prefix /opt/quorum-hub install --no-audit --no-fund --save-exact @vercel/board@${boardVersion}
fi
ln -sf "$cli" /usr/local/bin/vb
actual=$(vb --version)
if [ "$actual" != "${boardVersion}" ]; then
  echo "Expected @vercel/board@${boardVersion}, found $actual at $(command -v vb)" >&2
  exit 1
fi
`.trim();
