(function (root) {
  'use strict';

  const CACHE_NAME = 'feria-dfn3-v1';
  const PROCESSOR_NAME = 'workadventure-deepfilternet';
  const REQUIRED_SAMPLE_RATE = 48000;
  const MODULE_URL = '/vendor/deepfilternet/deepfilternet-worklet-processor.js';

  const WASM_URLS = [
    'https://cdn.jsdelivr.net/npm/@workadventure/noise-suppression@0.2.0/dist/assets/deepfilternet/df_bg.wasm',
    'https://unpkg.com/@workadventure/noise-suppression@0.2.0/dist/assets/deepfilternet/df_bg.wasm'
  ];

  const MODEL_URLS = [
    'https://cdn.jsdelivr.net/npm/@workadventure/noise-suppression@0.2.0/dist/assets/deepfilternet/DeepFilterNet3_onnx.tar.gz',
    'https://unpkg.com/@workadventure/noise-suppression@0.2.0/dist/assets/deepfilternet/DeepFilterNet3_onnx.tar.gz'
  ];

  const DEFAULT_POST_GAIN = {
    targetDb: -23,
    maxGainDb: 15,
    minGainDb: -10,
    speechThresholdDb: -45,
    adaptDbPerFrame: 0.05,
    ceiling: 0.9
  };

  const loadedModulesByCtx = new WeakMap();
  const wasmCache = new Map();
  const modelCache = new Map();

  function getCachedOrCreate(map, key, factory) {
    let promise = map.get(key);
    if (!promise) {
      promise = Promise.resolve().then(factory).catch((err) => {
        map.delete(key);
        throw err;
      });
      map.set(key, promise);
    }
    return promise;
  }

  async function fetchCachedArrayBuffer(urls, options = {}) {
    const list = Array.isArray(urls) ? urls : [urls];
    const cacheName = options.cacheName || CACHE_NAME;
    const fetchImpl = options.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    const cachesImpl = options.cachesImpl !== undefined
      ? options.cachesImpl
      : (typeof caches !== 'undefined' ? caches : null);

    let cache = null;
    if (cachesImpl && typeof cachesImpl.open === 'function') {
      try {
        cache = await cachesImpl.open(cacheName);
        for (const url of list) {
          const hit = await cache.match(url);
          if (hit && hit.ok) {
            return await hit.arrayBuffer();
          }
        }
      } catch {
        cache = null;
      }
    }

    if (!fetchImpl) {
      throw new Error('Fetch API is unavailable for DeepFilterNet3 asset download.');
    }

    let lastErr = null;
    for (const url of list) {
      try {
        const res = await fetchImpl(url, { mode: 'cors' });
        if (!res || !res.ok) {
          lastErr = new Error(`HTTP ${res ? res.status : 'unknown'} loading ${url}`);
          continue;
        }
        const clone = cache && typeof res.clone === 'function' ? res.clone() : null;
        const buf = await res.arrayBuffer();
        if (!buf || buf.byteLength === 0) {
          lastErr = new Error(`Empty response loading ${url}`);
          continue;
        }
        if (clone) {
          try { await cache.put(url, clone); } catch {}
        }
        return buf;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error('Failed to download DeepFilterNet3 assets.');
  }

  async function ensureGzippedModel(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 2) {
      return arrayBuffer;
    }
    const header = new Uint8Array(arrayBuffer, 0, 2);
    if (header[0] === 0x1f && header[1] === 0x8b) {
      return arrayBuffer;
    }
    if (typeof CompressionStream === 'function' && typeof Blob === 'function' && typeof Response === 'function') {
      const stream = new Blob([arrayBuffer]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Response(stream).arrayBuffer();
    }
    return arrayBuffer;
  }

  function ensureWorkletModule(ctx, moduleUrl) {
    let ctxModules = loadedModulesByCtx.get(ctx);
    if (!ctxModules) {
      ctxModules = new Map();
      loadedModulesByCtx.set(ctx, ctxModules);
    }
    let promise = ctxModules.get(moduleUrl);
    if (!promise) {
      promise = ctx.audioWorklet.addModule(moduleUrl).catch((err) => {
        ctxModules.delete(moduleUrl);
        throw err;
      });
      ctxModules.set(moduleUrl, promise);
    }
    return promise;
  }

  function waitForReady(node, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for DeepFilterNet3 worklet initialization.'));
      }, timeoutMs);

      const onMessage = (event) => {
        const data = event && event.data ? event.data : {};
        if (data.type === 'ready') {
          cleanup();
          resolve(data);
        } else if (data.type === 'error') {
          cleanup();
          reject(new Error(data.message || 'DeepFilterNet3 worklet initialization failed.'));
        }
      };

      const onProcessorError = () => {
        cleanup();
        reject(new Error('DeepFilterNet3 AudioWorklet processor error.'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        node.port.removeEventListener?.('message', onMessage);
        node.removeEventListener?.('processorerror', onProcessorError);
      };

      node.port.addEventListener?.('message', onMessage);
      node.port.start?.();
      node.addEventListener?.('processorerror', onProcessorError);
    });
  }

  async function createDeepFilterNetNode(ctx, options = {}) {
    if (!ctx || ctx.sampleRate !== REQUIRED_SAMPLE_RATE) {
      throw new Error(`DeepFilterNet3 requires a ${REQUIRED_SAMPLE_RATE} Hz AudioContext, got ${ctx ? ctx.sampleRate : 'none'} Hz.`);
    }
    const moduleUrl = options.moduleUrl || MODULE_URL;
    const wasmUrls = options.wasmUrls || WASM_URLS;
    const modelUrls = options.modelUrls || MODEL_URLS;
    const speechAttenuationDb = options.speechAttenuationDb ?? 25;
    const pauseAttenuationDb = options.pauseAttenuationDb ?? 50;
    const maxLoad = options.maxLoad ?? 0.7;
    const readyTimeoutMs = options.readyTimeoutMs ?? 30000;

    const wasmKey = Array.isArray(wasmUrls) ? wasmUrls.join('|') : String(wasmUrls);
    const modelKey = Array.isArray(modelUrls) ? modelUrls.join('|') : String(modelUrls);

    const [, wasmModule, modelBytes] = await Promise.all([
      ensureWorkletModule(ctx, moduleUrl),
      getCachedOrCreate(wasmCache, wasmKey, async () => {
        const bytes = await fetchCachedArrayBuffer(wasmUrls, options);
        return WebAssembly.compile(bytes);
      }),
      getCachedOrCreate(modelCache, modelKey, async () => {
        const bytes = await fetchCachedArrayBuffer(modelUrls, options);
        return ensureGzippedModel(bytes);
      })
    ]);

    const processorOptions = {
      wasmModule,
      modelBytes,
      speechAttenuationDb,
      pauseGate: pauseAttenuationDb > speechAttenuationDb
        ? {
          extraAttenuationDb: pauseAttenuationDb - speechAttenuationDb,
          lookaheadFrames: options.pauseGateLookaheadFrames ?? 3,
          hangoverFrames: 10,
          releaseDbPerFrame: 0.6,
          speechAboveFloorDb: 10,
          maxSpeechAttenuationDb: Math.min(15, Math.max(0, speechAttenuationDb - 5)),
          minSpeechFrames: options.minSpeechFrames ?? 2
        }
        : undefined,
      bypassUntilReady: options.bypassUntilReady ?? true,
      postGain: options.postGain === false
        ? undefined
        : {
          ...DEFAULT_POST_GAIN,
          ...(typeof options.postGain === 'object' && options.postGain ? options.postGain : {})
        },
      maxLoad,
      loadReportAfterMs: 0
    };

    const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
      channelCount: 1,
      channelCountMode: 'explicit',
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions
    });

    if (typeof options.onOverload === 'function') {
      node.port.addEventListener?.('message', (event) => {
        const data = event && event.data ? event.data : {};
        if (data.type === 'overload') {
          options.onOverload(data.load);
        }
      });
    }

    const ready = waitForReady(node, readyTimeoutMs);

    return {
      node,
      ready,
      dispose() {
        try { node.port.postMessage({ type: 'dispose' }); } catch {}
        try { node.disconnect(); } catch {}
      }
    };
  }

  const api = {
    CACHE_NAME,
    PROCESSOR_NAME,
    REQUIRED_SAMPLE_RATE,
    MODULE_URL,
    WASM_URLS,
    MODEL_URLS,
    DEFAULT_POST_GAIN,
    fetchCachedArrayBuffer,
    ensureGzippedModel,
    createDeepFilterNetNode
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.FeriaDeepFilterNet = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
