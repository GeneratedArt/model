import { GatewayError } from "../../../packages/gateway/src/index.ts";
import { hardware } from "./hardware.ts";
import {
  createNeuralGateway,
  inspectNeural,
  neuralHostIdentity,
  type NativeObservation,
} from "./neural.ts";

const [operation, profile, ...extra] = process.argv.slice(2);
if (operation === "identity" && profile === undefined) {
  console.log(JSON.stringify(neuralHostIdentity()));
} else if ((operation === "doctor" || operation === "run") && profile && extra.length === 0) {
  const ready = inspectNeural(profile);
  if (ready.status === "BLOCKED") {
    console.log(JSON.stringify({ host: hardware(), ...ready }));
    process.exitCode = 1;
  } else {
    const { approval, approvalDigest } = ready;
    const { runtimeDigest, runtimeVersion, contextTokens, memoryBytes } = approval;
    const evidence = {
      approvalDigest,
      runtimeDigest,
      runtimeVersion,
      contextTokens,
      memoryBytes,
      revision: approval.artifact.revision,
      weightsDigest: approval.artifact.weightsDigest,
      tokenizerDigest: approval.artifact.tokenizerDigest,
      routes: approval.routes,
    };
    if (operation === "doctor")
      console.log(
        JSON.stringify({
          status: ready.status,
          artifactVerification: "pending_worker",
          evidenceClass: null,
          ...evidence,
        }),
      );
    else {
      const quit = new AbortController();
      const cancel = () => {
        quit.abort();
      };
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      try {
        const route = approval.routes[0];
        if (!route) throw new GatewayError("no_route", "approval_has_no_routes");
        let observation: NativeObservation | null = null;
        const gateway = createNeuralGateway(ready, undefined, (receipt) => {
          observation = receipt;
        });
        const response = await gateway.run(
          {
            project: approval.project,
            principal: { id: "operator", role: "reader" },
            classification: "public",
            purpose: "local-inference",
            route,
            input: {
              operation: "generate",
              messages: [
                {
                  role: "user",
                  content:
                    "In one short sentence, describe how circles can form a repeating pattern.",
                },
              ],
            },
            contextLimit: contextTokens,
            deadlineMs: approval.wallMs,
            budget: { maxAttempts: 1, maxOutputTokens: Math.min(64, approval.maxOutputTokens) },
          },
          quit.signal,
        );
        console.log(
          JSON.stringify({
            status: "REAL_EXECUTION_OBSERVED",
            ...evidence,
            native: observation,
            response,
          }),
        );
      } catch (error) {
        console.log(
          JSON.stringify({
            status: "BLOCKED",
            reason: error instanceof GatewayError ? error.code : "worker_failure",
          }),
        );
        process.exitCode = 1;
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    }
  }
} else {
  console.error(
    "usage: neural-cli identity | doctor <private-approval.json> | run <private-approval.json>",
  );
  process.exitCode = 2;
}
