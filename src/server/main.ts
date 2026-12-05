import { createRuntime, type RuntimeOptions } from "../runtime.ts";
import { buildApp } from "./app.ts";

export async function serve(o: RuntimeOptions & { host: string; port: number }) {
	const rt = createRuntime(o);
	const app = await buildApp({ stateDir: o.stateDir, mmDir: o.mmDir, panelPort: o.port, nodeBin: o.nodeBin, ...rt });
	if (rt.devMirror && !(await rt.devMirror.isRunning())) await rt.devMirror.start();
	await app.listen({ host: o.host, port: o.port });
	console.log(`RobinMirror control panel: http://${o.host === "0.0.0.0" ? "localhost" : o.host}:${o.port}/`);
	if (!rt.uiBuilt) console.log("(UI not built yet: run npm run build:ui)");
	return app;
}
