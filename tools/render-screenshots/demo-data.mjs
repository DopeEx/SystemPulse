/**
 * Deterministic, anonymized demo data for the System Pulse screenshot harness.
 *
 * Everything here is synthetic: fixed PRNG seed, fixed timestamps, demo session
 * ids, loopback URLs only. No host names, no user paths, no real telemetry.
 */

const mulberry32 = (seed) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const rand = mulberry32(20270101)

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const round1 = (v) => Math.round(v * 10) / 10

// Fixed epoch base: 2027-01-01 12:00 UTC. All timestamps derive from this.
const BASE_TS = Math.floor(Date.UTC(2027, 0, 1, 12, 0, 0) / 1000)

const SAMPLE_COUNT = 60
const STEP_S = 5

function buildSamples() {
  const samples = []
  let gpu = 74
  let vram = 13.6
  let cpu = 24
  let ram = 21.8
  let temp = 58
  let power = 248
  let pcie = 1200
  let diskRead = 0.18
  let diskWrite = 62
  let expert = 32_000_000
  let conv = 9_500_000
  let tps = 34

  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    gpu = clamp(gpu + (rand() - 0.42) * 10, 42, 96)
    vram = clamp(vram + (rand() - 0.45) * 0.5, 12.8, 15.2)
    cpu = clamp(cpu + (rand() - 0.45) * 8, 12, 52)
    ram = clamp(ram + (rand() - 0.48) * 0.6, 20.5, 24.5)
    temp = clamp(temp + (rand() - 0.45) * 3, 54, 68)
    power = clamp(power + (rand() - 0.42) * 26, 220, 315)
    pcie = clamp(pcie + (rand() - 0.4) * 380, 600, 2400)
    diskRead = clamp(diskRead + (rand() - 0.45) * 0.12, 0.05, 0.6)
    diskWrite = clamp(diskWrite + (rand() - 0.45) * 30, 40, 190)
    expert = clamp(expert + Math.round((rand() - 0.4) * 900_000), 28_000_000, 46_000_000)
    conv = clamp(conv + Math.round((rand() - 0.4) * 500_000), 8_000_000, 15_000_000)
    tps = clamp(tps + (rand() - 0.42) * 7, 26, 58)

    samples.push({
      ts: BASE_TS + i * STEP_S,
      phase: 'generating',
      gpu_load: Math.round(gpu),
      vram_used_gb: round1(vram),
      vram_total_gb: 16,
      cpu_load: Math.round(cpu),
      ram_used_gb: round1(ram),
      ram_total_gb: 64,
      gpu_temp_c: Math.round(temp),
      power_w: Math.round(power),
      pcie_rx_mbs: Math.round(pcie),
      disk_read_gbs: round1(diskRead),
      disk_write_mbs: Math.round(diskWrite),
      expert_cache_used: expert,
      conv_cache_used: conv,
      conv_cache_total: 16_000_000,
      output_tps: round1(tps),
    })
  }
  return samples
}

const samples = buildSamples()
const last = samples[samples.length - 1]

export const systemPayload = () => ({
  snapshot: {
    ts: last.ts,
    phase: 'generating',
    phase_label: 'Generating · 42.5 tok/s',
    engine_status: 'ready',
    engine: {
      version: '0.9.4',
      instances: [{ status: 'ready', phase: 'generating', port: 47832, free_vram_gb: 1.6 }],
    },
    engine_live: {
      state: 'generating',
      status: 'ready',
      output_tps: 42.5,
      output_tps_mean: 41.8,
      queued: 0,
      prefill_tps: 2350.0,
      version: '0.9.4',
    },
    queue: { running: 1, waiting: 0 },
    output_tps: 42.5,
    prompt_tps: 2350.0,
    context: { used: 78_000, max: 128_000, pct: 61 },
    expert_cache: { source: 'engine', used: 38_500_000, total: 46_800_000, mib: 2048 },
    conversation_cache: {
      source: 'engine',
      used: 12_400_000,
      total: 16_000_000,
      hit_rate: 0.766,
      requests: 220,
      requests_reused: 168,
    },
    hardware: {
      gpu_load: last.gpu_load,
      vram_used_gb: last.vram_used_gb,
      vram_total_gb: last.vram_total_gb,
      gpu_temp_c: last.gpu_temp_c,
      temp_limit_c: 95,
      power_w: last.power_w,
      power_limit_w: 320,
      cpu_load: last.cpu_load,
      ram_used_gb: last.ram_used_gb,
      ram_total_gb: last.ram_total_gb,
      disk_read_gbs: last.disk_read_gbs,
      disk_write_mbs: last.disk_write_mbs,
      pcie_rx_mbs: last.pcie_rx_mbs,
      gpus: [
        {
          utilization_pct: last.gpu_load,
          temperature_c: last.gpu_temp_c,
          memory_used_gb: last.vram_used_gb,
          pcie_gen: 4,
          pcie_gen_max: 4,
          pcie_width: 16,
          name: 'GPU 0',
        },
      ],
    },
  },
  samples,
  poller: {
    strata_url: 'http://127.0.0.1:47831',
    running: true,
    paused: false,
    stale: false,
    last_sample_age_s: 1.2,
    strata_reachable: true,
    last_error: null,
    interval_s: 5,
    ring_size: 60,
    ring_len: 60,
    samples_taken: 148,
    idle_pause_s: 60,
    provider_configured: 'auto',
    provider: 'strata',
    retry_after_s: null,
  },
})

const SESSION_BASE = Math.floor(Date.UTC(2027, 0, 1, 9, 30, 0) / 1000)

const MODELS = ['qwen4-35b-a3b', 'local-35b']

export const historyPayload = (limit = 50) => {
  const sessions = Array.from({ length: 20 }, (_, i) => {
    const model = MODELS[i % MODELS.length]
    const updated = SESSION_BASE - i * 4211
    // started/updated are unix seconds; the offset stays in seconds so the
    // Started column and duration_ms tell a consistent story.
    const started = updated - (1200 + ((i * 733) % 5400))
    // shortId() slices to 8 chars ("demo-" + 3), so the first two hex digits
    // after the prefix must be unique per session.
    const session_id = `demo-${i.toString(16).padStart(2, '0')}${((i * 2654435761) % 0xffffff).toString(16).padStart(6, '0')}`
    return {
      session_id,
      model,
      provider: 'strata',
      started_at: started,
      updated_at: updated,
      // pct() rounds to whole percent — values are 0-100, not fractions.
      cache_hit_pct: 62 + ((i * 37) % 31),
      input_tokens: 18_000 + i * 4_200,
      output_tokens: 900 + i * 260,
      reasoning_tokens: 320 + i * 110,
      duration_ms: 1_800_000 + i * 420_000,
      api_call_count: 3 + (i % 5),
      message_count: 6 + i * 2,
      tool_call_count: i % 4,
      cost_usd: Math.round((0.02 + i * 0.03) * 10) / 10,
    }
  }).slice(0, limit)

  return { sessions, store: { sessions: sessions.length, max_sessions: 50 } }
}

export const demoUsage = {
  avg_tps: 42.5,
  avg_latency_s: 1.82,
  cache_hit_pct: 0.807,
  context_percent: 61,
  context_used: 78_000,
  context_max: 128_000,
  compressions: 2,
  input: 1_250_000,
  output: 48_200,
  total: 1_298_200,
  calls: 34,
  cost_usd: 0.42,
}