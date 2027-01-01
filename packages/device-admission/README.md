# Shared device admission

Issue #190. A host broker owns one `DeviceAdmission` and injects its monotonic clock, capacity sampler and lease store. Inference and rendering submit demands before dispatch. The device ID identifies a physical memory pool. Unified CPU and accelerator memory use a single pool ID.

The sampler supplies a fresh, conservative allocatable ceiling before managed jobs are accounted for. It also supplies a monotonically increasing device epoch. Every demand declares resident weights, transient peak usage including prompt, KV cache and output, and simultaneous renderer headroom. Headroom is the largest active minimum for the pool. A demand tagged `workload: "render"` reserves the renderer's actual peak. The broker subtracts active render allocations from the render headroom still required, so the floor and the matching renderer are charged once. Untagged callers keep the original conservative accounting. An injected supervisor may identify a reused resident allocation. Its identity, measured model digest, byte size and epoch must match to count weights only once. Hold a resident-only lease with zero transient bytes while loaded weights remain idle. Release it only after the supervisor confirms disposal. A change of memory kind or epoch prevents reuse while old work remains active.

For measured runtime geometry, `estimateKvCache` computes a full-context allocation from layer count, KV head count, head size, concurrent sequences, runtime block size, key and value element precision, and additional runtime overhead. Pass the result as `kvCacheBytes` and put other transient memory in `peakAdditionalBytes`. A missing or overflowing estimate cannot justify a lower reservation. The CPU GGUF launcher conservatively reserves its full approved process envelope.

`reserve(demand, signal, reserveBudget)` returns a grant, a refusal, or a queued result. Waiters in one pool are considered in FIFO order. Cancellation and deadlines remove waiters. The optional synchronous budget callback reserves the existing telemetry budget only when capacity is available. The host can report stable refusal reasons without job IDs, model digests or input content.

Keep the lease while a worker has the allocation, including when a model remains loaded. A trusted supervisor calls `release(lease, "confirmed_stopped")` after disposal. Failed or uncertain teardown calls `release(lease, "unconfirmed")` and blocks new grants until stopped. Queue deadlines never release a running worker. After a device reset, `refresh(deviceId)` rejects stale queued work. Old active leases still require reconciliation.

The synthetic test suite exercises two 6 GiB requests on a shared 8 GiB pool, a separate device, competing render reservations, stale capacity, reset and 1,000 seeded arrival and teardown cases. Another 1,000 seeded mixed interleavings cover resident reuse, render headroom, KV cache, reset, cancellation and uncertain teardown.

```bash
node scripts/test.mjs packages/device-admission
```

The suite prints nine synthetic comparisons at 4k, 16k and 32k context with 1, 2 and 4 clients and a competing render. Every submitted synthetic job takes 10 ms after admission. The independent-slot baseline starts all jobs at once, so its reported peak is a demand estimate. Physical GPU integration remains pending. Hardware qualification requires measured capacity and verified teardown in the host supervisor. Keep combined inference and rendering disabled until those inputs are available. Rollback uses the existing per-adapter gateway with combined workloads disabled.

The studio fixture uses `runAdmitted(broker, demand, signal, launch)` with its Linux CPU supervisor. An embedding host can submit render and fixture demands through the same broker. The launch callback receives the granted lease, returns its independent teardown status, and can retain the lease for later reconciliation. Cancellation discards late results while the lease remains held until cleanup is confirmed. A failed supervisor report quarantines the pool. CPU fixture measurements and synthetic render pressure are the available integration evidence.
