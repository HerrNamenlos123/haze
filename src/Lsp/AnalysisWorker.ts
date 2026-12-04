// The language server's analysis thread. A front-end pass of a large module
// holds the JavaScript thread for seconds, so it runs here, away from the
// thread that answers the editor: hover and definition never wait for it.

import { parentPort, workerData } from "node:worker_threads";
import {
  setParserMode,
  shutdownNativeParser,
  startNativeParser,
} from "../Parser/ParserMode";
import { Engine } from "./Engine";
import type { FromWorker, ToWorker } from "./Protocol";

export type WorkerData = { repoRoot: string };

const port = parentPort;
if (!port) {
  throw new Error("AnalysisWorker runs as a worker thread only");
}
const data = workerData as WorkerData;

// The compiler's parser is chosen per thread; the language server always
// uses the native one, as every build does.
setParserMode("native", data.repoRoot);
startNativeParser();

const engine = new Engine({
  send: (message: FromWorker) => port.postMessage(message),
});

port.on("message", (message: ToWorker | { type: "shutdown" }) => {
  if (message.type === "shutdown") {
    shutdownNativeParser();
    port.close();
    return;
  }
  engine.handle(message);
});
