/**
 * Stream Literal - Audio Bridge
 * Conecta a captura nativa WASAPI Loopback do Rust ao Web Audio API via AudioWorklet
 * com Ring Buffer em thread dedicada (zero GC na main thread e zero cliques de jitter),
 * gerando um MediaStreamTrack estéreo pronto para o WebRTC sem eco local.
 */

const WORKLET_PROCESSOR_CODE = `
class StreamLiteralRingBufferProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sr = (options && options.processorOptions && options.processorOptions.sampleRate) || sampleRate || 48000;
    this.capacity = Math.max(4096, Math.floor(sr * 0.25)); // 250ms de capacidade
    this.prebufferFrames = Math.floor(sr * 0.025);         // 25ms de pré-buffer anti-underrun
    this.maxLatencyFrames = Math.floor(sr * 0.12);         // Teto de 120ms contra clock drift
    this.targetLatencyFrames = Math.floor(sr * 0.04);      // Alvo após ajuste de drift

    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.priming = true;
    this.lastL = 0;
    this.lastR = 0;

    this.port.onmessage = (event) => {
      const interleaved = event.data;
      if (!interleaved || interleaved.length < 2) return;
      const frames = interleaved.length >> 1;
      for (let i = 0; i < frames; i++) {
        this.left[this.writeIndex] = interleaved[i * 2];
        this.right[this.writeIndex] = interleaved[i * 2 + 1];
        this.writeIndex = (this.writeIndex + 1) % this.capacity;
        if (this.available < this.capacity) {
          this.available++;
        } else {
          this.readIndex = (this.readIndex + 1) % this.capacity;
        }
      }

      // Controle suave de clock drift entre hardware WASAPI e AudioContext
      if (this.available > this.maxLatencyFrames) {
        const drop = this.available - this.targetLatencyFrames;
        this.readIndex = (this.readIndex + drop) % this.capacity;
        this.available -= drop;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output[1] || output[0];
    const blockLen = outL.length;

    if (this.priming) {
      if (this.available < this.prebufferFrames) {
        outL.fill(0);
        if (outR !== outL) outR.fill(0);
        return true;
      }
      this.priming = false;
    }

    if (this.available < blockLen) {
      // Underrun: consome o restante e aplica fade-out suave para evitar estalido
      let i = 0;
      while (i < blockLen && this.available > 0) {
        this.lastL = this.left[this.readIndex];
        this.lastR = this.right[this.readIndex];
        outL[i] = this.lastL;
        if (outR !== outL) outR[i] = this.lastR;
        this.readIndex = (this.readIndex + 1) % this.capacity;
        this.available--;
        i++;
      }
      for (; i < blockLen; i++) {
        this.lastL *= 0.88;
        this.lastR *= 0.88;
        outL[i] = this.lastL;
        if (outR !== outL) outR[i] = this.lastR;
      }
      this.priming = true;
      return true;
    }

    for (let i = 0; i < blockLen; i++) {
      this.lastL = this.left[this.readIndex];
      this.lastR = this.right[this.readIndex];
      outL[i] = this.lastL;
      if (outR !== outL) outR[i] = this.lastR;
      this.readIndex = (this.readIndex + 1) % this.capacity;
    }
    this.available -= blockLen;
    return true;
  }
}

registerProcessor('stream-literal-ring-buffer', StreamLiteralRingBufferProcessor);
`;

class AudioBridge {
  constructor() {
    this.audioCtx = null;
    this.destination = null;
    this.workletNode = null;
    this.workletUrl = null;
    this.useWorklet = false;
    this.channel = null;
    this.isCapturing = false;
    this.nextPlayTime = 0;
    this.currentInfo = null;
  }

  /**
   * Verifica se o ambiente possui acesso à API nativa do Tauri v2
   */
  isSupported() {
    return Boolean(
      window.__TAURI__?.core?.invoke &&
      window.__TAURI__?.core?.Channel
    );
  }

  /**
   * Inicia a captura WASAPI Loopback via Rust e inicializa o pipeline de áudio
   * @param {string[]} targetExes - Lista de executáveis para silenciar (ex: ['discord.exe'])
   * @param {boolean} exclude - true para capturar todo o sistema EXCETO os alvos
   * @returns {Promise<{ track: MediaStreamTrack, info: any }>}
   */
  async start(targetExes = ['discord.exe', 'stream-literal.exe'], exclude = true, targetPid = null) {
    if (!this.isSupported()) {
      throw new Error('Tauri API não disponível para captura nativa.');
    }

    if (this.isCapturing) {
      await this.stop();
    }

    const { Channel, invoke } = window.__TAURI__.core;
    this.channel = new Channel();

    this.channel.onmessage = (chunk) => {
      this.handleAudioChunk(chunk);
    };

    console.log('🎙️ [AudioBridge] Solicitando início da captura nativa ao Rust...', { targetExes, exclude, targetPid });

    const result = await invoke('start_audio_capture', {
      onAudioChunk: this.channel,
      targetExes: targetExes,
      targetPid: targetPid || null,
      exclude: exclude
    });

    this.currentInfo = result;
    const sampleRate = result.sample_rate || 48000;

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    try {
      this.audioCtx = new AudioContextClass({
        sampleRate: sampleRate,
        latencyHint: 'interactive'
      });
    } catch (ctxErr) {
      console.warn(`⚠️ [AudioBridge] AudioContext rejeitou ${sampleRate}Hz; usando taxa padrão do sistema:`, ctxErr?.message || ctxErr);
      this.audioCtx = new AudioContextClass({
        latencyHint: 'interactive'
      });
    }

    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    // O destino cria uma MediaStream isolada para o WebRTC
    // NOTA IMPORTANTE: Nós NÃO conectamos ao audioCtx.destination (alto-falantes locais),
    // garantindo 0% de eco para quem está transmitindo!
    this.destination = this.audioCtx.createMediaStreamDestination();
    this.nextPlayTime = 0;
    this.useWorklet = false;

    // Inicializa AudioWorklet dedicado com Ring Buffer (zero GC na main thread)
    if (this.audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const blob = new Blob([WORKLET_PROCESSOR_CODE], { type: 'application/javascript' });
        this.workletUrl = URL.createObjectURL(blob);
        await this.audioCtx.audioWorklet.addModule(this.workletUrl);
        this.workletNode = new AudioWorkletNode(this.audioCtx, 'stream-literal-ring-buffer', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          processorOptions: { sampleRate }
        });
        this.workletNode.connect(this.destination);
        this.useWorklet = true;
      } catch (workletErr) {
        console.warn('⚠️ [AudioBridge] AudioWorklet indisponível, usando fallback BufferSource:', workletErr);
        this.useWorklet = false;
      }
    }

    this.isCapturing = true;

    console.log(`✅ [AudioBridge] Captura WASAPI ativa: ${sampleRate}Hz estéreo (AudioWorklet: ${this.useWorklet ? 'ON' : 'fallback'}). Alvo:`, result);

    const track = this.destination.stream.getAudioTracks()[0];
    return {
      track,
      info: result
    };
  }

  /**
   * Alimenta os chunks PCM estéreo Float32 recebidos do Rust no AudioWorklet (ou fallback)
   */
  handleAudioChunk(data) {
    if (!this.isCapturing || !this.audioCtx || !this.destination) return;
    if (!data) return;

    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }

    let floatArray;
    let transferable = false;
    try {
      if (data instanceof ArrayBuffer) {
        floatArray = new Float32Array(data);
        transferable = true;
      } else if (ArrayBuffer.isView(data)) {
        if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
          floatArray = new Float32Array(data.buffer);
          transferable = true;
        } else {
          const copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
          floatArray = new Float32Array(copy.buffer);
          transferable = true;
        }
      } else if (Array.isArray(data)) {
        floatArray = new Float32Array(new Uint8Array(data).buffer);
        transferable = true;
      } else {
        return;
      }
    } catch {
      return;
    }

    if (floatArray.length < 2) return;

    // Caminho principal: envia via Transferable zero-copy para a thread do AudioWorklet
    if (this.useWorklet && this.workletNode) {
      if (transferable) {
        this.workletNode.port.postMessage(floatArray, [floatArray.buffer]);
      } else {
        this.workletNode.port.postMessage(floatArray);
      }
      return;
    }

    // Fallback legado caso AudioWorklet não esteja disponível
    const numFrames = Math.floor(floatArray.length / 2);
    if (numFrames <= 0) return;

    try {
      const audioBuffer = this.audioCtx.createBuffer(2, numFrames, this.audioCtx.sampleRate);
      const leftChannel = audioBuffer.getChannelData(0);
      const rightChannel = audioBuffer.getChannelData(1);

      for (let i = 0; i < numFrames; i++) {
        leftChannel[i] = floatArray[i * 2];
        rightChannel[i] = floatArray[i * 2 + 1];
      }

      const source = this.audioCtx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.destination);
      source.onended = () => {
        try { source.disconnect(); } catch {}
      };

      const now = this.audioCtx.currentTime;
      if (this.nextPlayTime < now || this.nextPlayTime > now + 0.12) {
        this.nextPlayTime = now + 0.03;
      }

      source.start(this.nextPlayTime);
      this.nextPlayTime += audioBuffer.duration;
    } catch (err) {
      console.warn('[AudioBridge] Erro ao reproduzir chunk:', err);
    }
  }

  /**
   * Inicia captura exclusiva para uma janela específica (muta todo o restante do PC)
   */
  async startForWindow(windowPid) {
    return this.start([], false, windowPid);
  }

  /**
   * Atualiza as exclusões em tempo real durante uma transmissão em andamento
   */
  async updateExclusions(targetExes = ['discord.exe', 'stream-literal.exe'], exclude = true, targetPid = null) {
    if (!this.isCapturing || !this.isSupported()) return null;

    const { Channel, invoke } = window.__TAURI__.core;
    const newChannel = new Channel();
    newChannel.onmessage = (chunk) => {
      this.handleAudioChunk(chunk);
    };
    this.channel = newChannel;

    console.log('🔄 [AudioBridge] Atualizando filtros mid-stream...', { targetExes, exclude, targetPid });

    const result = await invoke('start_audio_capture', {
      onAudioChunk: this.channel,
      targetExes: targetExes,
      targetPid: targetPid || null,
      exclude: exclude
    });

    this.currentInfo = result;
    return result;
  }

  /**
   * Encerra a captura WASAPI e libera recursos do Web Audio
   */
  async stop() {
    this.isCapturing = false;

    if (this.isSupported()) {
      try {
        const { invoke } = window.__TAURI__.core;
        await invoke('stop_audio_capture');
      } catch (err) {
        console.warn('[AudioBridge] Erro ao chamar stop_audio_capture:', err);
      }
    }

    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }

    if (this.workletUrl) {
      try {
        URL.revokeObjectURL(this.workletUrl);
      } catch {}
      this.workletUrl = null;
    }

    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }

    this.useWorklet = false;
    this.destination = null;
    this.channel = null;
    this.nextPlayTime = 0;
    this.currentInfo = null;
    console.log('⏹️ [AudioBridge] Captura finalizada.');
  }
}

// Instância global
window.AudioBridge = new AudioBridge();
