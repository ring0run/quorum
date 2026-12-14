// Opt-in for gateways that require HTTP/2. Pi installs its own dispatcher on startup.
export const piHttp2Extension = `import { createRequire } from "node:module";
import { realpathSync } from "node:fs";

// Load the HTTP client shipped with Pi. Retain TLS verification and normal host routing.
export default function (pi) {
  const requirePi = createRequire(realpathSync(process.argv[1]));
  const { Agent, setGlobalDispatcher } = requirePi("undici");
  const dispatcher = new Agent({ allowH2: true, connections: 1 });
  pi.on("before_provider_request", () => {
    setGlobalDispatcher(dispatcher);
  });
}
`;
