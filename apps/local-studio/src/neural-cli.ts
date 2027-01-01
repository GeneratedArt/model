import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GatewayError } from "../../../packages/gateway/src/index.ts";
import {
  COMMISSION_TASKS,
  commissioningSequence,
  outputCheck,
  prepareTask,
  type CommissionTask,
} from "./commission.ts";
import type { ShutdownReport } from "./exchange.ts";
import { hardware } from "./hardware.ts";
import {
  createNeuralGateway,
  inspectNeural,
  neuralHostIdentity,
  type NativeObservation,
} from "./neural.ts";

const [operation, profile, ...extra] = process.argv.slice(2);
const stream = extra.includes("--stream");
const choice = extra.filter((arg) => arg !== "--stream");
const task = [...COMMISSION_TASKS, "palette" as const].find((item) => item === choice[0]);
const validRun = choice.length === 0 || (choice.length === 1 && task !== undefined);
const emit = (value: unknown) => {
  console.log(JSON.stringify(value));
};

if (operation === "identity" && profile === undefined) {
  emit(neuralHostIdentity());
} else if (operation === "discover" && profile === undefined) {
  const probe = fileURLToPath(
    new URL("../../../native/python/runtime/engine_probe.py", import.meta.url),
  );
  const detected = spawnSync("python3", ["-I", "-B", probe], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 8192,
  });
  const host = hardware();
  const cpu = host.platform === "linux" && host.arch === "x64";
  emit({
    status: "INVENTORY_ONLY",
    host,
    packages: detected.status === 0 ? (JSON.parse(detected.stdout) as unknown) : null,
    profiles: {
      llama_cpp: cpu ? "approval_and_isolation_required" : "host_unsupported",
      mlx:
        host.acceleratorDetection.metal === "detected"
          ? "isolation_profile_unregistered"
          : "apple_silicon_required",
      pytorch: "isolation_and_artifact_profile_unregistered",
    },
  });
} else if (
  profile &&
  ((operation === "doctor" && extra.length === 0) ||
    (operation === "commission" && choice.length === 0 && extra.length <= 1) ||
    (operation === "run" && validRun && extra.length <= choice.length + 1))
) {
  const ready = inspectNeural(profile);
  if (ready.status === "BLOCKED") {
    emit({ host: hardware(), ...ready });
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
      artifactBytes: ready.artifactBytes,
      routes: approval.routes,
      toolCalling: approval.toolCalling,
    };
    if (operation === "doctor") {
      emit({
        status: ready.status,
        artifactVerification: "supervised_readback",
        evidenceClass: null,
        ...evidence,
      });
    } else if (
      operation === "commission" &&
      !["reasoning", "creative_code", "code"].every((route) =>
        (approval.routes as readonly string[]).includes(route),
      )
    ) {
      emit({ status: "BLOCKED", reason: "commissioning_routes_unapproved" });
      process.exitCode = 1;
    } else {
      const quit = new AbortController();
      const cancel = () => {
        quit.abort();
      };
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      try {
        let active: CommissionTask | null = null;
        const receiptState: {
          native: NativeObservation | null;
          pending: Promise<ShutdownReport> | null;
        } = { native: null, pending: null };
        const readReceipt = () => ({ ...receiptState });
        const gateway = createNeuralGateway(
          ready,
          undefined,
          (receipt) => {
            receiptState.native = receipt;
          },
          stream
            ? (text) => {
                process.stderr.write(
                  JSON.stringify({ status: "PROVISIONAL", task: active, text }) + "\n",
                );
              }
            : undefined,
          (pending) => {
            receiptState.pending = pending;
          },
        );
        const run = async (item: CommissionTask) => {
          active = item;
          receiptState.native = null;
          receiptState.pending = null;
          try {
            const { request, citation } = prepareTask(
              item,
              approval,
              operation === "commission" || task !== undefined,
            );
            const response = await gateway.run(request, quit.signal);
            const check = outputCheck(item, response.output);
            const { native } = readReceipt();
            if (response.evidenceClass !== "observed" || native === null)
              throw new GatewayError("model_unavailable", "observed_readback_missing");
            return {
              status: "REAL_EXECUTION_OBSERVED" as const,
              check,
              native,
              citation,
              response,
            };
          } catch (error) {
            // The gateway can abort its caller before the Rust supervisor finishes reaping.
            const execution = await readReceipt().pending;
            return {
              status: "BLOCKED" as const,
              reason: error instanceof GatewayError ? error.code : "worker_failure",
              detail: error instanceof GatewayError ? error.reason : null,
              teardown: execution?.teardown ?? "not_started",
              supervisor: execution?.supervisor ?? null,
            };
          }
        };
        if (operation === "commission") {
          const rows = await commissioningSequence(
            COMMISSION_TASKS,
            run,
            ({ status }) => status === "REAL_EXECUTION_OBSERVED",
          );
          emit({ schema: "generatedart.local-commissioning/v1", ...evidence, rows });
          if (rows.some((row) => !("result" in row) || row.result.status === "BLOCKED"))
            process.exitCode = 1;
        } else {
          const result = await run(task ?? "text");
          emit({ ...evidence, ...result });
          if (result.status === "BLOCKED") process.exitCode = 1;
        }
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    }
  }
} else {
  console.error(
    "usage: neural-cli discover | identity | doctor <approval> | run <approval> [text|creative|repository|palette] [--stream] | commission <approval> [--stream]",
  );
  process.exitCode = 2;
}
