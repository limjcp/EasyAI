type BenchmarkKind = 'webgpu' | 'wasm';

interface ResultMessage {
  type: 'result';
  score: number;
  samples: number[];
  kind: BenchmarkKind;
}

interface ErrorMessage {
  type: 'error';
  message: string;
}

interface WorkerScope {
  postMessage(message: ResultMessage | ErrorMessage): void;
}

interface GpuBufferLike {
  destroy(): void;
}

interface GpuQueueLike {
  writeBuffer(buffer: GpuBufferLike, bufferOffset: number, data: BufferSource): void;
  submit(commandBuffers: readonly unknown[]): void;
  onSubmittedWorkDone(): Promise<void>;
}

interface GpuComputePassLike {
  setPipeline(pipeline: GpuPipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

interface GpuCommandEncoderLike {
  beginComputePass(): GpuComputePassLike;
  finish(): unknown;
}

interface GpuPipelineLike {
  getBindGroupLayout(index: number): unknown;
}

interface GpuDeviceLike {
  createBuffer(descriptor: { size: number; usage: number }): GpuBufferLike;
  createShaderModule(descriptor: { code: string }): unknown;
  createComputePipeline(descriptor: {
    layout: 'auto';
    compute: { module: unknown; entryPoint: string };
  }): GpuPipelineLike;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: GpuBufferLike } }>;
  }): unknown;
  createCommandEncoder(): GpuCommandEncoderLike;
  queue: GpuQueueLike;
  destroy(): void;
}

interface GpuAdapterLike {
  requestDevice(): Promise<GpuDeviceLike>;
}

interface GpuApiLike {
  requestAdapter(options?: {
    powerPreference?: 'low-power' | 'high-performance';
  }): Promise<GpuAdapterLike | null>;
}

const scope = self as unknown as WorkerScope;

const MATRIX_SIZE = 256;
const WORKGROUP_SIZE = 8;
const DISPATCH_SIZE = MATRIX_SIZE / WORKGROUP_SIZE;
const FLOPS_PER_DISPATCH = 2 * MATRIX_SIZE ** 3;
const WARMUP_MS = 2000;
const SAMPLE_MS = 4000;
const SAMPLE_COUNT = 3;
const HARD_CAP_MS = 19_000;

const JS_ITERATIONS = 25_000_000;

// GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
const BUFFER_USAGE = 0x80 | 0x8;

const MATMUL_SHADER = `
@group(0) @binding(0) var<storage, read> a: array<f32>;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read_write> c: array<f32>;

@compute @workgroup_size(${WORKGROUP_SIZE}, ${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = ${MATRIX_SIZE}u;
  if (gid.x >= n || gid.y >= n) {
    return;
  }

  var sum = 0.0;
  for (var k = 0u; k < n; k = k + 1u) {
    sum = sum + a[gid.y * n + k] * b[k * n + gid.x];
  }
  c[gid.y * n + gid.x] = sum;
}
`;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

async function runDispatches(
  device: GpuDeviceLike,
  pipeline: GpuPipelineLike,
  bindGroup: unknown,
  durationMs: number,
  startedAt: number,
): Promise<number> {
  const sampleStart = performance.now();
  let dispatches = 0;

  while (performance.now() - sampleStart < durationMs) {
    if (performance.now() - startedAt > HARD_CAP_MS) {
      throw new Error('Benchmark exceeded its time budget');
    }

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(DISPATCH_SIZE, DISPATCH_SIZE);
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    dispatches += 1;
  }

  return dispatches;
}

async function runWebGpu(startedAt: number): Promise<ResultMessage | null> {
  const gpu = (navigator as unknown as { gpu?: GpuApiLike }).gpu;
  if (!gpu) return null;

  let device: GpuDeviceLike | null = null;

  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return null;

    try {
      device = await adapter.requestDevice();
    } catch {
      return null;
    }

    const valuesLength = MATRIX_SIZE * MATRIX_SIZE;
    const byteLength = valuesLength * 4;

    const a = device.createBuffer({ size: byteLength, usage: BUFFER_USAGE });
    const b = device.createBuffer({ size: byteLength, usage: BUFFER_USAGE });
    const c = device.createBuffer({ size: byteLength, usage: BUFFER_USAGE });

    const aValues = new Float32Array(valuesLength);
    const bValues = new Float32Array(valuesLength);
    for (let i = 0; i < valuesLength; i += 1) {
      aValues[i] = ((i % 17) - 8) / 8;
      bValues[i] = ((i % 13) - 6) / 6;
    }
    device.queue.writeBuffer(a, 0, aValues);
    device.queue.writeBuffer(b, 0, bValues);

    const module = device.createShaderModule({ code: MATMUL_SHADER });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: a } },
        { binding: 1, resource: { buffer: b } },
        { binding: 2, resource: { buffer: c } },
      ],
    });

    // 2s warmup, then 3 x 4s measured samples. Score is median FLOPs/second.
    await runDispatches(device, pipeline, bindGroup, WARMUP_MS, startedAt);

    const samples: number[] = [];
    for (let sample = 0; sample < SAMPLE_COUNT; sample += 1) {
      const sampleStart = performance.now();
      const dispatches = await runDispatches(
        device,
        pipeline,
        bindGroup,
        SAMPLE_MS,
        startedAt,
      );
      const seconds = (performance.now() - sampleStart) / 1000;
      samples.push((dispatches * FLOPS_PER_DISPATCH) / seconds);
    }

    a.destroy();
    b.destroy();
    c.destroy();

    return { type: 'result', score: median(samples), samples, kind: 'webgpu' };
  } catch {
    return null;
  } finally {
    device?.destroy();
  }
}

/**
 * Deterministic numeric loop used when WebGPU compute is unavailable. It
 * measures a fixed amount of integer math; nothing leaves the worker.
 */
function runJsSample(): number {
  const started = performance.now();
  let state = 0.123456789;
  let accumulator = 0;

  for (let i = 0; i < JS_ITERATIONS; i += 1) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    accumulator += state / 4294967296;
  }

  const seconds = (performance.now() - started) / 1000;
  // Keep the accumulator observable so the loop cannot be optimised away.
  return JS_ITERATIONS / seconds + (accumulator === Number.POSITIVE_INFINITY ? 1 : 0);
}

async function main(): Promise<void> {
  const startedAt = performance.now();

  try {
    const gpuResult = await runWebGpu(startedAt);
    if (gpuResult) {
      scope.postMessage(gpuResult);
      return;
    }

    if (performance.now() - startedAt > HARD_CAP_MS) {
      throw new Error('Benchmark exceeded its time budget');
    }

    const samples: number[] = [];
    for (let sample = 0; sample < SAMPLE_COUNT; sample += 1) {
      samples.push(runJsSample());
    }

    scope.postMessage({
      type: 'result',
      score: median(samples),
      samples,
      kind: 'wasm',
    });
  } catch (error) {
    scope.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'Benchmark failed',
    });
  }
}

void main();
