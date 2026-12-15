/**
 * Stream Literal - Gerenciador WebRTC com Arquitetura Direcional Sob Demanda
 * - Prioriza H.264 em hardware (NVENC/AMF/QuickSync/Mobile/TV) com fallback VP9/VP8
 * - Áudio Opus estéreo 128 kbps de alta fidelidade
 * - Modelo "Assistir sob demanda" (watch-stream / unwatch-stream estilo Discord)
 * - 1080p 60 FPS padrão com ICE Restart e fila segura de candidatos
 */

class WebRTCManager {
  constructor(socket, currentUser, onStreamAdded, onStreamRemoved, onStreamingStateChanged, onNotice, onConnectionStateChanged) {
    this.socket = socket;
    this.currentUser = currentUser;
    this.onStreamAdded = onStreamAdded;                       // callback(peerId, stream, user)
    this.onStreamRemoved = onStreamRemoved;                   // callback(peerId)
    this.onStreamingStateChanged = onStreamingStateChanged;   // callback(isSharing)
    this.onNotice = onNotice;                                 // callback(message, type)
    this.onConnectionStateChanged = onConnectionStateChanged; // callback(peerId, state, detail)

    this.localStream = null;
    this.isSharingScreen = false;
    this.currentCaptureMode = null;

    // Stream que este cliente está assistindo ativamente no momento (modelo sob demanda)
    this.watchingStreamerId = null;

    // Conexões de ENVIO (quando EU sou o streamer): viewerPeerId -> RTCPeerConnection
    this.sendConnections = new Map();

    // Conexões de RECEBIMENTO (quando EU sou o viewer): streamerPeerId -> RTCPeerConnection
    this.receiveConnections = new Map();

    // Timers de tolerância/recovery ICE: connectionKey -> timeoutId
    this.disconnectTimers = new Map();

    // Controle de ICE Restart já tentado por conexão
    this.iceRestartAttempted = new Set();

    // Filas de ICE Candidates: connectionKey -> [candidate]
    this.iceCandidateQueues = new Map();

    // Timers para ocultar barra nativa do Chromium após iniciar captura no Desktop
    this.hideBarTimers = [];

    // Histórico leve para cálculo de bitrate real (Mbps) no getReceiveStats / getSendStats
    this.lastReceiveSamples = new Map();
    this.lastSendSample = null;

    // Detecção automática de aceleração AV1 em hardware (NVENC RTX 40xx/50xx, AMD RX 7000+, Intel Arc)
    this.av1HardwareEncode = false;
    this.av1HardwareDecode = false;
    this.av1EncoderBlacklisted = false;
    this.codecCapsReadyPromise = this.detectHardwareCodecCapabilities();

    this.hasTurn = false;
    this.iceLoadedAt = 0;
    this.rtcConfig = {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' }
      ]
    };

    // Carrega servidores ICE/TURN dinâmicos do backend (com fallback seguro para STUN)
    this.iceReadyPromise = this.loadIceServers();

    this.setupSocketListeners();
  }

  async loadIceServers(forceRefresh = false) {
    if (typeof API === 'undefined' || typeof API.getIceServers !== 'function') {
      return;
    }
    try {
      const cfg = await API.getIceServers(forceRefresh);
      if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length > 0) {
        this.rtcConfig = { iceServers: cfg.iceServers };
        this.hasTurn = Boolean(cfg.hasTurn);
        this.iceLoadedAt = Date.now();
        console.log(`🌐 [WebRTC] ICE servers carregados (${cfg.provider || 'custom'}, TURN: ${this.hasTurn ? 'ATIVO' : 'desativado'})`);
      }
    } catch (err) {
      console.warn('⚠️ [WebRTC] Mantendo STUN padrão:', err.message);
    }
  }

  async ensureFreshIceServers() {
    const ELEVEN_HOURS_MS = 11 * 60 * 60 * 1000;
    if (this.iceLoadedAt > 0 && (Date.now() - this.iceLoadedAt) > ELEVEN_HOURS_MS) {
      this.iceReadyPromise = this.loadIceServers(true);
    }
    await this.iceReadyPromise;
  }

  async detectHardwareCodecCapabilities() {
    try {
      const mc = navigator.mediaCapabilities;
      if (!mc) return;

      const av1VideoCfg = {
        contentType: 'video/AV1',
        width: 1920,
        height: 1080,
        bitrate: 10_000_000,
        framerate: 60
      };

      if (typeof mc.encodingInfo === 'function') {
        const enc = await mc.encodingInfo({ type: 'webrtc', video: av1VideoCfg }).catch(() => null);
        this.av1HardwareEncode = Boolean(enc?.supported && enc?.powerEfficient);
      }

      if (typeof mc.decodingInfo === 'function') {
        const dec = await mc.decodingInfo({ type: 'webrtc', video: av1VideoCfg }).catch(() => null);
        this.av1HardwareDecode = Boolean(dec?.supported && dec?.powerEfficient);
      }

      console.log(
        `🎬 [WebRTC] AV1 Hardware: encode=${this.av1HardwareEncode ? 'ON' : 'OFF'}, decode=${this.av1HardwareDecode ? 'ON' : 'OFF'}`
      );
    } catch (err) {
      console.warn('[WebRTC] Falha ao detectar capacidades AV1:', err?.message || err);
    }
  }

  /**
   * Calcula o perfil de bitrate ideal por viewer para 1080p 60 FPS:
   * - 1 viewer: 14 Mbps (máxima nitidez para jogos com partículas como PoE 2)
   * - 2 viewers: 10 Mbps cada (20 Mbps total)
   * - 3+ viewers: teto total ~22 Mbps dividido igualmente (mín. 5 Mbps)
   */
  getTargetVideoBitrateProfile(viewerCount = Math.max(1, this.sendConnections.size)) {
    const count = Math.max(1, viewerCount);
    if (count === 1) {
      return { maxKbps: 14000, startKbps: 6000, minKbps: 2500 };
    }
    if (count === 2) {
      return { maxKbps: 10000, startKbps: 5000, minKbps: 2000 };
    }
    const perViewer = Math.max(5000, Math.round(22000 / count));
    return {
      maxKbps: perViewer,
      startKbps: Math.min(perViewer, 4000),
      minKbps: 1500
    };
  }

  /**
   * Reajusta em tempo real o maxBitrate de todas as conexões de envio ativas
   * conforme espectadores entram ou saem da stream (sem reiniciar a conexão).
   */
  rebalanceSendBitrates() {
    if (!this.isSharingScreen || this.sendConnections.size === 0) return;
    const { maxKbps } = this.getTargetVideoBitrateProfile(this.sendConnections.size);
    this.sendConnections.forEach((pc) => {
      if (pc && pc.connectionState !== 'closed') {
        this.applyVideoSenderParameters(pc, maxKbps * 1000);
      }
    });
  }

  /**
   * Prioriza AV1 em hardware (quando suportado com eficiência energética — ex.: RTX 40xx/50xx),
   * seguido de H.264 High/Main Profile (NVENC/AMF/QuickSync/Mobile/TV), VP9 e VP8,
   * preservando RTX/RED/FEC.
   */
  applyVideoCodecPreferences(pc, role = 'send') {
    try {
      const caps = role === 'receive'
        ? (RTCRtpReceiver.getCapabilities?.('video') || RTCRtpSender.getCapabilities?.('video'))
        : (RTCRtpSender.getCapabilities?.('video') || RTCRtpReceiver.getCapabilities?.('video'));
      if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

      const av1 = [];
      const h264 = [];
      const vp9 = [];
      const vp8 = [];
      const others = [];
      const aux = [];

      for (const codec of caps.codecs) {
        const mime = (codec.mimeType || '').toLowerCase();
        if (mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec' || mime === 'video/flexfec-03') {
          aux.push(codec);
        } else if (mime === 'video/av1') {
          av1.push(codec);
        } else if (mime === 'video/h264') {
          h264.push(codec);
        } else if (mime === 'video/vp9') {
          vp9.push(codec);
        } else if (mime === 'video/vp8') {
          vp8.push(codec);
        } else {
          others.push(codec);
        }
      }

      // Dentro de H.264, prioriza High Profile (6400xx) e Main Profile (4d00xx) + Level >= 4.2
      // para ativar aceleração por GPU (NVENC/AMF/QuickSync) sem o teto de 720p30 do 42e01f (Level 3.1)
      h264.sort((a, b) => {
        const fa = (a.sdpFmtpLine || '').toLowerCase();
        const fb = (b.sdpFmtpLine || '').toLowerCase();
        const score = (f) => {
          let s = 0;
          if (f.includes('packetization-mode=1')) s += 20;
          if (f.includes('profile-level-id=6400') || f.includes('profile-level-id=640c')) s += 12; // High Profile (GPU HW)
          else if (f.includes('profile-level-id=4d00')) s += 8;                                    // Main Profile (GPU HW)
          else if (f.includes('profile-level-id=42e0')) s += 4;                                    // Constrained Baseline
          else if (f.includes('profile-level-id=4200')) s += 2;                                    // Baseline

          // Extrai o nível H.264 (últimos 2 dígitos hex de profile-level-id=XXXXLL):
          // ex.: 2a = 42 (Level 4.2 = 1080p60), 28 = 40 (Level 4.0), 1f = 31 (Level 3.1 = 720p30)
          const levelMatch = f.match(/profile-level-id=[0-9a-f]{4}([0-9a-f]{2})/);
          if (levelMatch) {
            const levelNum = parseInt(levelMatch[1], 16);
            if (!Number.isNaN(levelNum)) {
              s += Math.min(levelNum, 60) * 0.1;
            }
          }
          return s;
        };
        return score(fb) - score(fa);
      });

      const isTvMode = typeof document !== 'undefined' && document.documentElement?.classList?.contains('tv-mode');
      const preferAv1 = role === 'receive'
        ? (this.av1HardwareDecode && !isTvMode && av1.length > 0)
        : (this.av1HardwareEncode && !this.av1EncoderBlacklisted && av1.length > 0);

      // Quando este peer NÃO possui AV1 em hardware (encode no sender ou decode no receiver),
      // omitimos AV1 das preferências para impedir que o outro peer force AV1 em software (CPU).
      const ordered = preferAv1
        ? [...av1, ...h264, ...vp9, ...vp8, ...others, ...aux]
        : [...h264, ...vp9, ...vp8, ...others, ...aux];
      if (ordered.length === 0) return;

      const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
      for (const transceiver of transceivers) {
        const kind = transceiver.sender?.track?.kind || transceiver.receiver?.track?.kind;
        if (kind === 'video' && typeof transceiver.setCodecPreferences === 'function') {
          transceiver.setCodecPreferences(ordered);
        }
      }
    } catch (err) {
      console.warn('[WebRTC] setCodecPreferences:', err.message);
    }
  }

  /**
   * Rede de segurança: verifica 4s após conectar se AV1 realmente abriu em hardware.
   * Se o Chromium tiver caído em libaom (CPU), faz fallback automático para H.264 High Profile.
   */
  scheduleEncoderHardwareCheck(pc, viewerPeerId) {
    if (!this.av1HardwareEncode || this.av1EncoderBlacklisted) return;
    setTimeout(async () => {
      if (this.sendConnections.get(viewerPeerId) !== pc) return;
      if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') return;
      try {
        const stats = await pc.getStats();
        const codecs = new Map();
        let outbound = null;
        stats.forEach((r) => {
          if (r.type === 'codec') codecs.set(r.id, r);
          else if (r.type === 'outbound-rtp' && r.kind === 'video') outbound = r;
        });
        if (!outbound || !outbound.codecId) return;
        const codecMime = (codecs.get(outbound.codecId)?.mimeType || '').toLowerCase();
        const impl = (outbound.encoderImplementation || '').toLowerCase();
        if (codecMime === 'video/av1' && (impl.includes('libaom') || impl.includes('software'))) {
          console.warn(`⚠️ [WebRTC] AV1 abriu em software (${outbound.encoderImplementation}); alternando para H.264 em hardware...`);
          this.av1EncoderBlacklisted = true;
          this.applyVideoCodecPreferences(pc, 'send');
          const { startKbps, minKbps } = this.getTargetVideoBitrateProfile(this.sendConnections.size);
          const renegOffer = await pc.createOffer();
          if (renegOffer.sdp) {
            renegOffer.sdp = this.applyVideoBandwidthSdp(renegOffer.sdp, 14000, startKbps, minKbps);
            renegOffer.sdp = this.applyOpusStereoSdp(renegOffer.sdp);
          }
          await pc.setLocalDescription(renegOffer);
          this.socket.emit('webrtc-offer', {
            toPeerId: viewerPeerId,
            streamerId: this.socket.id,
            offer: renegOffer
          });
        }
      } catch (err) {
        console.warn('[WebRTC] Verificação de encoder HW:', err?.message || err);
      }
    }, 4000);
  }

  /**
   * Configura parâmetros do sender de vídeo para 1080p 60 FPS nítido com bitrate dinâmico
   * mantendo degradationPreference = 'balanced' (previne bug 480x269 no WebView2).
   */
  async applyVideoSenderParameters(pc, maxBitrateBps = null) {
    const senders = pc.getSenders ? pc.getSenders() : [];
    const videoSender = senders.find((s) => s.track && s.track.kind === 'video');
    if (!videoSender || !videoSender.getParameters) return;

    const targetBps = maxBitrateBps || (this.getTargetVideoBitrateProfile(this.sendConnections.size).maxKbps * 1000);

    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = targetBps;
      params.encodings[0].maxFramerate = 60;
      params.encodings[0].scaleResolutionDownBy = 1.0;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.degradationPreference = 'balanced';
      await videoSender.setParameters(params);
    } catch (_pErr) {
      // Fallback sem priority/networkPriority caso o navegador não suporte esses campos
      try {
        const params = videoSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = targetBps;
        params.encodings[0].maxFramerate = 60;
        params.encodings[0].scaleResolutionDownBy = 1.0;
        params.degradationPreference = 'balanced';
        await videoSender.setParameters(params);
      } catch (pErr2) {
        console.warn('[WebRTC] Parâmetros de sender de vídeo:', pErr2);
      }
    }
  }

  /**
   * Insere b=AS / b=TIAS na seção de vídeo (RFC 4566) e injeta x-google-start-bitrate /
   * x-google-min-bitrate / x-google-max-bitrate no a=fmtp dos codecs de vídeo (AV1/H264/VP9/VP8)
   * para eliminar o início borrado (300 kbps padrão do GCC) ao abrir ou trocar de stream.
   */
  applyVideoBandwidthSdp(sdp, maxKbps = 14000, startKbps = 6000, minKbps = 2500) {
    if (!sdp) return sdp;
    const maxBps = maxKbps * 1000;
    const sections = sdp.split(/\r?\nm=/);

    for (let i = 1; i < sections.length; i++) {
      if (!sections[i].startsWith('video ')) continue;

      let lines = sections[i].split(/\r?\n/).filter((line) => {
        return !line.startsWith('b=AS:') && !line.startsWith('b=TIAS:');
      });

      const cIndex = lines.findIndex((line) => line.startsWith('c='));
      const insertAt = cIndex !== -1 ? cIndex + 1 : 1;
      lines.splice(insertAt, 0, `b=AS:${maxKbps}`, `b=TIAS:${maxBps}`);

      // Identifica os payload types dos codecs reais de vídeo (ignora rtx/red/ulpfec)
      const videoPts = [];
      for (const line of lines) {
        const m = line.match(/^a=rtpmap:(\d+)\s+(H264|VP9|VP8|AV1)\/90000/i);
        if (m) videoPts.push(m[1]);
      }

      const bitrateTokens = {
        'x-google-start-bitrate': String(startKbps),
        'x-google-min-bitrate': String(minKbps),
        'x-google-max-bitrate': String(maxKbps)
      };

      for (const pt of videoPts) {
        const fmtpPrefix = `a=fmtp:${pt} `;
        const fmtpIdx = lines.findIndex((l) => l.startsWith(fmtpPrefix));
        if (fmtpIdx !== -1) {
          const rawParams = lines[fmtpIdx].slice(fmtpPrefix.length);
          const pairs = new Map();
          rawParams.split(';').forEach((part) => {
            const trimmed = part.trim();
            if (!trimmed) return;
            const eq = trimmed.indexOf('=');
            if (eq !== -1) {
              pairs.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
            } else {
              pairs.set(trimmed, null);
            }
          });
          Object.entries(bitrateTokens).forEach(([k, v]) => pairs.set(k, v));
          const serialized = Array.from(pairs.entries())
            .map(([k, v]) => (v === null ? k : `${k}=${v}`))
            .join(';');
          lines[fmtpIdx] = `${fmtpPrefix}${serialized}`;
        } else {
          const rtpIdx = lines.findIndex((l) => l.startsWith(`a=rtpmap:${pt} `));
          if (rtpIdx !== -1) {
            const serialized = Object.entries(bitrateTokens)
              .map(([k, v]) => `${k}=${v}`)
              .join(';');
            lines.splice(rtpIdx + 1, 0, `${fmtpPrefix}${serialized}`);
          }
        }
      }

      sections[i] = lines.join('\r\n');
    }

    return sections.join('\r\nm=');
  }

  /**
   * Configura o codec Opus no SDP para áudio estéreo de alta fidelidade (128 kbps),
   * evitando que o som de jogos/vídeos seja comprimido como chamada de voz mono.
   */
  applyOpusStereoSdp(sdp) {
    if (!sdp) return sdp;
    const rtpmapMatch = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
    if (!rtpmapMatch) return sdp;

    const pt = rtpmapMatch[1];
    const desiredParams = {
      stereo: '1',
      'sprop-stereo': '1',
      maxaveragebitrate: '128000',
      usedtx: '0'
    };

    const fmtpRegex = new RegExp(`(a=fmtp:${pt} )([^\\r\\n]+)`, 'i');
    if (fmtpRegex.test(sdp)) {
      return sdp.replace(fmtpRegex, (_full, prefix, rawParams) => {
        const pairs = new Map();
        rawParams.split(';').forEach((part) => {
          const trimmed = part.trim();
          if (!trimmed) return;
          const eq = trimmed.indexOf('=');
          if (eq !== -1) {
            pairs.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
          } else {
            pairs.set(trimmed, null);
          }
        });
        Object.entries(desiredParams).forEach(([k, v]) => pairs.set(k, v));
        const serialized = Array.from(pairs.entries())
          .map(([k, v]) => (v === null ? k : `${k}=${v}`))
          .join(';');
        return `${prefix}${serialized}`;
      });
    }

    const rtpLineRegex = new RegExp(`(a=rtpmap:${pt} opus/48000/2[^\\r\\n]*)`, 'i');
    return sdp.replace(
      rtpLineRegex,
      `$1\r\na=fmtp:${pt} minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000;usedtx=0`
    );
  }

  clearDisconnectTimer(key) {
    const timer = this.disconnectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(key);
    }
  }

  setupSocketListeners() {
    // Re-anuncia transmissão caso o Socket.IO reconecte após piscada de rede
    this.socket.on('connect', () => {
      if (this.isSharingScreen && this.localStream) {
        console.log('🔄 [WebRTC] Socket reconectado enquanto transmitia — reanunciando stream...');
        this.sendConnections.forEach((pc, peerId) => {
          this.clearDisconnectTimer(`send_${peerId}`);
          try { pc.close(); } catch {}
        });
        this.sendConnections.clear();
        this.socket.emit('start-stream');
      }
    });

    // Modelo Sob Demanda: um espectador clicou em "Assistir" na nossa transmissão
    this.socket.on('watcher-joined', ({ viewerId, viewerUser }) => {
      if (this.isSharingScreen && viewerId && viewerId !== this.socket.id) {
        console.log(`👀 [WATCHER-JOINED] @${viewerUser?.username || viewerId} começou a assistir. Abrindo conexão dedicada...`);
        this.createSendConnection(viewerId);
      }
    });

    // Modelo Sob Demanda: um espectador parou de assistir (ou trocou de canal)
    this.socket.on('watcher-left', ({ viewerId }) => {
      if (viewerId && this.sendConnections.has(viewerId)) {
        console.log(`👋 [WATCHER-LEFT] Espectador ${viewerId} saiu da stream. Liberando encoder/banda.`);
        this.closeSendConnection(viewerId);
      }
    });

    // Quando alguém encerra a transmissão
    this.socket.on('stream-stopped', ({ streamerId }) => {
      console.log(`⏹️ [STREAM-STOPPED] Transmissão de ${streamerId} finalizada.`);
      if (this.watchingStreamerId === streamerId) {
        this.watchingStreamerId = null;
      }
      this.closeReceiveConnection(streamerId);
      this.onStreamRemoved(streamerId);
    });

    // Oferta WebRTC recebida (Streamer -> Viewer)
    this.socket.on('webrtc-offer', async ({ fromPeerId, streamerId, offer, fromUser }) => {
      await this.handleOffer(fromPeerId, streamerId, offer, fromUser);
    });

    // Resposta WebRTC recebida (Viewer -> Streamer)
    this.socket.on('webrtc-answer', async ({ fromPeerId, streamerId, answer }) => {
      await this.handleAnswer(fromPeerId, streamerId, answer);
    });

    // ICE Candidate recebido
    this.socket.on('webrtc-ice-candidate', async ({ fromPeerId, streamerId, candidate }) => {
      await this.handleIceCandidate(fromPeerId, streamerId, candidate);
    });

    // Quando um peer se desconecta totalmente
    this.socket.on('user-left', ({ peerId }) => {
      if (this.watchingStreamerId === peerId) {
        this.watchingStreamerId = null;
      }
      this.closeSendConnection(peerId);
      this.closeReceiveConnection(peerId);
      this.onStreamRemoved(peerId);
    });
  }

  // ========================================================
  // ASSISTIR SOB DEMANDA (VIEWER)
  // ========================================================

  watchStream(streamerId) {
    if (!streamerId || streamerId === this.socket.id) return;

    // Se já estava assistindo outra stream, encerra a anterior primeiro
    if (this.watchingStreamerId && this.watchingStreamerId !== streamerId) {
      this.unwatchStream(this.watchingStreamerId);
    }

    this.closeReceiveConnection(streamerId);
    this.watchingStreamerId = streamerId;
    console.log(`👀 [WebRTC] Solicitando transmissão sob demanda de ${streamerId}...`);
    this.socket.emit('watch-stream', { streamerId });
  }

  unwatchStream(streamerId = this.watchingStreamerId) {
    if (!streamerId) return;
    console.log(`👋 [WebRTC] Parando de assistir ${streamerId}...`);
    this.socket.emit('unwatch-stream', { streamerId });
    if (this.watchingStreamerId === streamerId) {
      this.watchingStreamerId = null;
    }
    this.closeReceiveConnection(streamerId);
  }

  // ========================================================
  // TRANSMISSÃO (PRODUTOR / SENDER)
  // ========================================================

  async startScreenShare(_existingPeers = [], _ignoredExes = ['discord.exe', 'stream-literal.exe']) {
    let capturedStream = null;
    let audioFailed = false;
    let audioErrorDetail = '';
    let rustAudioError = '';

    const isDesktop = typeof API !== 'undefined' && API.isDesktopApp() && window.AudioBridge?.isSupported();

    const videoConstraints = {
      cursor: 'always',
      frameRate: { ideal: 60, max: 60 },
      width: { ideal: 1920, max: 1920 },
      height: { ideal: 1080, max: 1080 }
    };

    // 1. Solicita captura de tela em 1080p 60 FPS com áudio sem processamento de voz
    try {
      capturedStream = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });
    } catch (err) {
      const errName = err?.name || 'Error';
      const errMsg = err?.message || '';
      const isAudioOrSourceErr =
        errName === 'NotReadableError' ||
        errName === 'OverconstrainedError' ||
        errName === 'NotSupportedError' ||
        errMsg.toLowerCase().includes('audio');

      if (isAudioOrSourceErr) {
        audioErrorDetail = `${errName}${errMsg ? `: ${errMsg}` : ''}`;
        console.warn('⚠️ Falha ao iniciar captura com áudio via Chromium:', audioErrorDetail, err);

        // No navegador web, se foi OverconstrainedError, tenta audio: true simples antes de desistir do som
        if (!isDesktop && errName === 'OverconstrainedError') {
          try {
            capturedStream = await navigator.mediaDevices.getDisplayMedia({
              video: videoConstraints,
              audio: true
            });
          } catch (simpleAudioErr) {
            audioErrorDetail = `${simpleAudioErr?.name || 'Error'}${simpleAudioErr?.message ? `: ${simpleAudioErr.message}` : ''}`;
            console.warn('⚠️ Fallback audio: true também falhou; tentando apenas vídeo...', audioErrorDetail);
          }
        }

        if (!capturedStream) {
          audioFailed = true;
          try {
            capturedStream = await navigator.mediaDevices.getDisplayMedia({
              video: videoConstraints,
              audio: false
            });
          } catch (fallbackErr) {
            console.warn('Compartilhamento cancelado pelo usuário:', fallbackErr);
            this.isSharingScreen = false;
            this.onStreamingStateChanged(false);
            return false;
          }
        }
      } else {
        console.warn('Compartilhamento cancelado pelo usuário ou não permitido:', err);
        this.isSharingScreen = false;
        this.onStreamingStateChanged(false);
        return false;
      }
    }

    if (!capturedStream) {
      this.isSharingScreen = false;
      this.onStreamingStateChanged(false);
      return false;
    }

    // Configura otimização de movimento contínuo (jogos 60 FPS) no track de vídeo
    const videoTrack = capturedStream.getVideoTracks()[0];
    if (videoTrack) {
      if ('contentHint' in videoTrack) {
        videoTrack.contentHint = 'motion';
      }
      videoTrack.onended = () => {
        this.stopScreenShare();
      };
    }

    // No App Desktop, agenda a ocultação da barra flutuante nativa do Chromium (tela, barra de tarefas e Alt+Tab)
    this.scheduleHideShareBar();

    // 2. Se estiver no App Desktop e o usuário pediu áudio (incluindo quando o loopback do Chromium
    // falhou e caiu no 2º pop-up — pois no Desktop o áudio vem do nosso motor WASAPI nativo em Rust!):
    const userWantsAudio = capturedStream.getAudioTracks().length > 0 || audioFailed;

    if (isDesktop && userWantsAudio) {
      try {
        const settings = videoTrack?.getSettings ? videoTrack.getSettings() : {};
        const isWindow = settings.displaySurface === 'window';
        let windowApp = null;

        if (isWindow && videoTrack?.label && window.__TAURI__?.core?.invoke) {
          try {
            windowApp = await window.__TAURI__.core.invoke('detect_window_app', { label: videoTrack.label });
            console.log('🪟 [WebRTC] Janela detectada:', windowApp, 'Label original:', videoTrack.label);
          } catch (wErr) {
            console.warn('Não foi possível obter dados da janela:', wErr);
          }
        }

        this.currentCaptureMode = {
          isWindow: isWindow,
          app: windowApp
        };

        if (typeof window.onCaptureModeChanged === 'function') {
          window.onCaptureModeChanged(this.currentCaptureMode);
        }

        let audioResult = null;
        if (isWindow && windowApp?.pid) {
          // Modo Janela Exclusivo: captura APENAS o som deste aplicativo e silencia todo o restante do PC!
          audioResult = await window.AudioBridge.startForWindow(windowApp.pid);
          if (this.onNotice) {
            this.onNotice(`Modo Janela Ativo! Transmitindo exclusivamente o som de "${windowApp.display_name}". Todo o restante do PC está silenciado.`, 'info');
          }
        } else {
          // Modo Tela Inteira: captura som do sistema com exclusão automática do Discord
          audioResult = await window.AudioBridge.start(['discord.exe', 'stream-literal.exe'], true);
          if (this.onNotice) {
            const recoveredPrefix = audioFailed ? 'Áudio recuperado pelo motor nativo! ' : '';
            if (audioResult?.info?.target_exe) {
              const target = audioResult.info.target_exe.toLowerCase();
              if (target.includes('discord')) {
                this.onNotice(`${recoveredPrefix}Transmissão de Tela Inteira iniciada! O Discord está silenciado automaticamente para proteger sua chamada de voz.`, 'info');
              } else {
                this.onNotice(`${recoveredPrefix}Transmissão de Tela Inteira iniciada! Áudio de "${audioResult.info.target_exe}" silenciado da transmissão.`, 'info');
              }
            } else {
              this.onNotice(`${recoveredPrefix}Transmissão de Tela Inteira iniciada com áudio do sistema.`, 'info');
            }
          }
        }

        if (audioResult?.track) {
          capturedStream.getAudioTracks().forEach((t) => {
            t.stop();
            capturedStream.removeTrack(t);
          });
          capturedStream.addTrack(audioResult.track);
          console.log('🎉 Áudio acoplado com sucesso:', audioResult.info);
        }
      } catch (audioErr) {
        rustAudioError = audioErr?.message || String(audioErr);
        console.warn('⚠️ Loopback Rust não iniciou, mantendo áudio padrão do sistema:', rustAudioError, audioErr);
      }
    }

    this.localStream = capturedStream;
    this.isSharingScreen = true;
    this.onStreamingStateChanged(true);

    const hasAudioTrack = this.localStream.getAudioTracks().length > 0;
    if (!hasAudioTrack) {
      console.log('ℹ️ Transmissão iniciada apenas com vídeo.', { audioFailed, audioErrorDetail, rustAudioError });
      if (this.onNotice) {
        if (audioFailed) {
          const details = [
            audioErrorDetail ? `Chromium: ${audioErrorDetail}` : null,
            rustAudioError ? `WASAPI: ${rustAudioError}` : null
          ].filter(Boolean).join(' | ');
          this.onNotice(`Não foi possível capturar o áudio do sistema (${details || 'erro no dispositivo de áudio'}). Transmissão iniciada sem som.`, 'warning');
        } else {
          this.onNotice('Transmissão iniciada sem som. Para transmitir áudio, marque a opção "Compartilhar áudio do sistema" na janela de seleção.', 'warning');
        }
      }
    }

    // Notifica o servidor de sinalização — conexões P2P só serão abertas sob demanda via watcher-joined!
    this.socket.emit('start-stream');

    // Exibe a própria tela imediatamente na UI local
    this.onStreamAdded(this.socket.id, this.localStream, this.currentUser);

    return true;
  }

  // Cria uma conexão de ENVIO dedicada para um espectador que clicou em "Assistir"
  async createSendConnection(viewerPeerId) {
    try {
      const queueKey = `send_${viewerPeerId}`;
      this.closeSendConnection(viewerPeerId);
      await Promise.all([this.ensureFreshIceServers(), this.codecCapsReadyPromise]);

      if (!this.isSharingScreen || !this.localStream) return;

      const pc = new RTCPeerConnection(this.rtcConfig);
      this.sendConnections.set(viewerPeerId, pc);
      if (!this.iceCandidateQueues.has(queueKey)) {
        this.iceCandidateQueues.set(queueKey, []);
      }
      this.iceRestartAttempted.delete(queueKey);

      // Adiciona as faixas de vídeo e áudio da tela local
      this.localStream.getTracks().forEach((track) => {
        pc.addTrack(track, this.localStream);
      });

      // Prioriza AV1 em hardware (quando disponível) ou H.264 High Profile antes de criar a oferta
      this.applyVideoCodecPreferences(pc, 'send');

      // Envia candidatos ICE para o espectador
      pc.onicecandidate = (event) => {
        if (this.sendConnections.get(viewerPeerId) !== pc) return;
        if (event.candidate) {
          this.socket.emit('webrtc-ice-candidate', {
            toPeerId: viewerPeerId,
            streamerId: this.socket.id,
            candidate: event.candidate
          });
        }
      };

      const handleSendState = () => {
        if (this.sendConnections.get(viewerPeerId) !== pc) return;
        const iceState = pc.iceConnectionState;
        const connState = pc.connectionState;

        if (iceState === 'connected' || iceState === 'completed') {
          this.clearDisconnectTimer(queueKey);
          this.iceRestartAttempted.delete(queueKey);
          // Rebalanceia bitrate de todas as conexões ativas (14 Mbps para 1 viewer, 10 Mbps para 2, etc.)
          this.rebalanceSendBitrates();
          // Verifica se AV1 abriu de fato em hardware (fallback automático para H.264 se cair em CPU)
          this.scheduleEncoderHardwareCheck(pc, viewerPeerId);
        } else if (iceState === 'disconnected') {
          this.clearDisconnectTimer(queueKey);
          const timer = setTimeout(async () => {
            if (this.sendConnections.get(viewerPeerId) !== pc) return;
            if (pc.iceConnectionState === 'disconnected' && !this.iceRestartAttempted.has(queueKey)) {
              // Tenta ICE Restart automático antes de encerrar (útil para 4G/Wi-Fi)
              this.iceRestartAttempted.add(queueKey);
              try {
                console.log(`🔄 [WebRTC] Tentando ICE Restart para viewer ${viewerPeerId}...`);
                const { startKbps, minKbps } = this.getTargetVideoBitrateProfile(this.sendConnections.size);
                const restartOffer = await pc.createOffer({ iceRestart: true });
                if (restartOffer.sdp) {
                  restartOffer.sdp = this.applyVideoBandwidthSdp(restartOffer.sdp, 14000, startKbps, minKbps);
                  restartOffer.sdp = this.applyOpusStereoSdp(restartOffer.sdp);
                }
                await pc.setLocalDescription(restartOffer);
                this.socket.emit('webrtc-offer', {
                  toPeerId: viewerPeerId,
                  streamerId: this.socket.id,
                  offer: restartOffer
                });
                const hardTimer = setTimeout(() => {
                  if (this.sendConnections.get(viewerPeerId) === pc && ['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)) {
                    this.closeSendConnection(viewerPeerId);
                  }
                }, 7000);
                this.disconnectTimers.set(queueKey, hardTimer);
                return;
              } catch (restartErr) {
                console.warn('[WebRTC] Falha no ICE Restart:', restartErr.message);
              }
            }
            if (['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)) {
              this.closeSendConnection(viewerPeerId);
            }
          }, 3000);
          this.disconnectTimers.set(queueKey, timer);
        } else if (iceState === 'failed' || iceState === 'closed' || connState === 'failed') {
          this.clearDisconnectTimer(queueKey);
          if (iceState === 'failed') {
            this.loadIceServers(true).catch(() => {});
          }
          this.closeSendConnection(viewerPeerId);
        }
      };

      pc.oniceconnectionstatechange = handleSendState;
      pc.onconnectionstatechange = handleSendState;

      this.rebalanceSendBitrates();

      const { startKbps, minKbps } = this.getTargetVideoBitrateProfile(this.sendConnections.size);
      const offer = await pc.createOffer();
      if (offer.sdp) {
        offer.sdp = this.applyVideoBandwidthSdp(offer.sdp, 14000, startKbps, minKbps);
        offer.sdp = this.applyOpusStereoSdp(offer.sdp);
      }
      await pc.setLocalDescription(offer);

      this.socket.emit('webrtc-offer', {
        toPeerId: viewerPeerId,
        streamerId: this.socket.id,
        offer
      });
    } catch (err) {
      console.error(`Erro ao criar conexão de envio para ${viewerPeerId}:`, err);
    }
  }

  // ========================================================
  // RECEPÇÃO (CONSUMIDOR / VIEWER)
  // ========================================================

  async handleOffer(fromPeerId, streamerId, offer, fromUser) {
    try {
      // Ignora ofertas de streams que o usuário não está mais assistindo
      if (this.watchingStreamerId && this.watchingStreamerId !== streamerId) {
        console.log(`⏭️ [WebRTC] Ignorando oferta de ${streamerId} (assistindo ${this.watchingStreamerId}).`);
        return;
      }

      const queueKey = `receive_${streamerId}`;
      const existingPc = this.receiveConnections.get(streamerId);

      // Se já existe conexão ativa com o mesmo streamer (ex.: ICE Restart), renegocia in-place!
      if (existingPc && existingPc.signalingState !== 'closed' && existingPc.iceConnectionState !== 'failed') {
        try {
          console.log(`🔄 [WebRTC] Renegociando oferta (ICE Restart / Codec) de @${fromUser?.username || streamerId}...`);
          await existingPc.setRemoteDescription(new RTCSessionDescription(offer));
          this.applyVideoCodecPreferences(existingPc, 'receive');
          const restartAnswer = await existingPc.createAnswer();
          if (restartAnswer.sdp) {
            restartAnswer.sdp = this.applyVideoBandwidthSdp(restartAnswer.sdp, 14000);
            restartAnswer.sdp = this.applyOpusStereoSdp(restartAnswer.sdp);
          }
          await existingPc.setLocalDescription(restartAnswer);
          this.socket.emit('webrtc-answer', {
            toPeerId: streamerId,
            streamerId: streamerId,
            answer: restartAnswer
          });
          return;
        } catch (renegErr) {
          console.warn('[WebRTC] Renegociação in-place falhou, recriando PeerConnection:', renegErr.message);
        }
      }

      // Fecha conexão antiga ANTES do await, mas preserva fila para candidatos precoces
      this.closeReceiveConnection(streamerId, true);
      if (!this.iceCandidateQueues.has(queueKey)) {
        this.iceCandidateQueues.set(queueKey, []);
      }

      await Promise.all([this.ensureFreshIceServers(), this.codecCapsReadyPromise]);

      // Revalida após await se usuário ainda quer assistir esta stream
      if (this.watchingStreamerId && this.watchingStreamerId !== streamerId) {
        this.iceCandidateQueues.delete(queueKey);
        return;
      }

      console.log(`📥 Recebendo oferta de transmissão de @${fromUser?.username || streamerId}...`);
      const pc = new RTCPeerConnection(this.rtcConfig);
      this.receiveConnections.set(streamerId, pc);
      const fallbackStream = new MediaStream();

      if (this.onConnectionStateChanged) {
        this.onConnectionStateChanged(streamerId, 'connecting', { user: fromUser, hasTurn: this.hasTurn });
      }

      // Quando as trilhas de vídeo/áudio remotas chegam
      pc.ontrack = (event) => {
        if (this.receiveConnections.get(streamerId) !== pc) return;
        console.log(`🎬 Trilha de vídeo/áudio recebida de ${streamerId}:`, event.track.kind);

        let remoteStream = event.streams && event.streams[0];
        if (!remoteStream) {
          fallbackStream.addTrack(event.track);
          remoteStream = fallbackStream;
        }

        event.track.onunmute = () => {
          if (this.receiveConnections.get(streamerId) !== pc) return;
          if (this.onConnectionStateChanged) {
            this.onConnectionStateChanged(streamerId, 'receiving', {
              kind: event.track.kind,
              user: fromUser
            });
          }
        };

        this.onStreamAdded(streamerId, remoteStream, fromUser);
      };

      pc.onicecandidate = (event) => {
        if (this.receiveConnections.get(streamerId) !== pc) return;
        if (event.candidate) {
          this.socket.emit('webrtc-ice-candidate', {
            toPeerId: streamerId,
            streamerId: streamerId,
            candidate: event.candidate
          });
        }
      };

      const handleReceiveState = () => {
        if (this.receiveConnections.get(streamerId) !== pc) return;
        const iceState = pc.iceConnectionState;
        const connState = pc.connectionState;
        console.log(`🔗 [WebRTC] Estado ICE (${streamerId}): ice=${iceState}, conn=${connState}`);

        if (iceState === 'checking' || connState === 'connecting') {
          if (this.onConnectionStateChanged) {
            this.onConnectionStateChanged(streamerId, 'connecting', { user: fromUser, hasTurn: this.hasTurn });
          }
        } else if (iceState === 'connected' || iceState === 'completed') {
          this.clearDisconnectTimer(queueKey);
          if (this.onConnectionStateChanged) {
            this.onConnectionStateChanged(streamerId, 'connected', { user: fromUser, hasTurn: this.hasTurn });
          }
        } else if (iceState === 'disconnected') {
          if (this.onConnectionStateChanged) {
            this.onConnectionStateChanged(streamerId, 'reconnecting', { user: fromUser, hasTurn: this.hasTurn });
          }
          this.clearDisconnectTimer(queueKey);
          const timer = setTimeout(() => {
            if (this.receiveConnections.get(streamerId) === pc && ['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)) {
              if (this.watchingStreamerId === streamerId) {
                this.watchingStreamerId = null;
              }
              this.closeReceiveConnection(streamerId);
              this.onStreamRemoved(streamerId);
            }
          }, 10000);
          this.disconnectTimers.set(queueKey, timer);
        } else if (iceState === 'failed' || connState === 'failed') {
          this.clearDisconnectTimer(queueKey);
          this.loadIceServers(true).catch(() => {});
          if (this.onConnectionStateChanged) {
            this.onConnectionStateChanged(streamerId, 'failed', { user: fromUser, hasTurn: this.hasTurn });
          }
          if (this.onNotice) {
            const turnHint = this.hasTurn
              ? 'Verifique sua conexão de rede ou tente reconectar.'
              : 'Possível bloqueio de CGNAT/IPv4 sem servidor TURN configurado no host.';
            this.onNotice(`⚠️ Falha na conexão P2P com @${fromUser?.username || 'streamer'}. ${turnHint}`, 'warning');
          }
        } else if (iceState === 'closed') {
          this.clearDisconnectTimer(queueKey);
          this.closeReceiveConnection(streamerId);
          this.onStreamRemoved(streamerId);
        }
      };

      pc.oniceconnectionstatechange = handleReceiveState;
      pc.onconnectionstatechange = handleReceiveState;

      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      this.applyVideoCodecPreferences(pc, 'receive');

      // Aplica candidatos ICE que chegaram antes da descrição remota
      const queue = this.iceCandidateQueues.get(queueKey) || [];
      while (queue.length > 0) {
        const cand = queue.shift();
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch((err) => {
          console.warn('[WebRTC] addIceCandidate (fila):', err.message);
        });
      }

      const answer = await pc.createAnswer();
      if (answer.sdp) {
        answer.sdp = this.applyVideoBandwidthSdp(answer.sdp, 14000);
        answer.sdp = this.applyOpusStereoSdp(answer.sdp);
      }
      await pc.setLocalDescription(answer);

      this.socket.emit('webrtc-answer', {
        toPeerId: streamerId,
        streamerId: streamerId,
        answer
      });
    } catch (err) {
      console.error(`Erro ao processar oferta de ${streamerId}:`, err);
      if (this.onConnectionStateChanged) {
        this.onConnectionStateChanged(streamerId, 'failed', { user: fromUser, error: err.message });
      }
    }
  }

  async handleAnswer(fromPeerId, _streamerId, answer) {
    try {
      const pc = this.sendConnections.get(fromPeerId);
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));

        const queueKey = `send_${fromPeerId}`;
        const queue = this.iceCandidateQueues.get(queueKey) || [];
        while (queue.length > 0) {
          const cand = queue.shift();
          await pc.addIceCandidate(new RTCIceCandidate(cand)).catch((err) => {
            console.warn('[WebRTC] addIceCandidate (answer fila):', err.message);
          });
        }
      }
    } catch (err) {
      console.error(`Erro ao processar resposta de ${fromPeerId}:`, err);
    }
  }

  async handleIceCandidate(fromPeerId, streamerId, candidate) {
    try {
      let pc = null;
      let queueKey = '';

      if (streamerId === this.socket.id) {
        // Somos o streamer, o candidato veio do viewer (fromPeerId)
        pc = this.sendConnections.get(fromPeerId);
        queueKey = `send_${fromPeerId}`;
      } else {
        // Somos o viewer, o candidato veio do streamer (streamerId)
        pc = this.receiveConnections.get(streamerId);
        queueKey = `receive_${streamerId}`;
      }

      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch((err) => {
          console.warn('[WebRTC] addIceCandidate:', err.message);
        });
      } else {
        // Cria a fila automaticamente se candidato chegar antes do término de iceReadyPromise
        let queue = this.iceCandidateQueues.get(queueKey);
        if (!queue) {
          queue = [];
          this.iceCandidateQueues.set(queueKey, queue);
        }
        queue.push(candidate);
      }
    } catch (err) {
      console.error('Erro ao adicionar candidato ICE:', err);
    }
  }

  clearHideShareBarTimers() {
    while (this.hideBarTimers.length > 0) {
      clearTimeout(this.hideBarTimers.pop());
    }
  }

  /**
   * Oculta a barra flutuante nativa do Chromium/WebView2 ("está compartilhando sua tela")
   * tanto da tela quanto da Barra de Tarefas e Alt+Tab no Windows Desktop.
   */
  scheduleHideShareBar() {
    this.clearHideShareBarTimers();
    const invoke = window.__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') return;

    const delays = [150, 500, 1200, 2500, 4500];
    delays.forEach((delay) => {
      const id = setTimeout(() => {
        if (!this.isSharingScreen) return;
        invoke('hide_screen_share_bar').catch(() => {});
      }, delay);
      this.hideBarTimers.push(id);
    });
  }

  /**
   * Retorna métricas reais de envio (encoder GPU vs CPU, qualityLimitationReason, FPS e codec)
   * da primeira conexão de envio ativa do streamer.
   */
  async getSendStats() {
    let activePc = null;
    for (const pc of this.sendConnections.values()) {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        activePc = pc;
        break;
      }
      if (!activePc) activePc = pc;
    }
    if (!activePc) return null;

    try {
      const stats = await activePc.getStats();
      const result = {
        width: 0,
        height: 0,
        fps: 0,
        bitrateMbps: null,
        codec: '',
        profile: '',
        encoder: '',
        limitation: 'none',
        viewers: this.sendConnections.size
      };

      const codecs = new Map();
      let videoCodecId = null;
      let bytesSent = 0;
      let outboundTs = 0;

      stats.forEach((report) => {
        if (report.type === 'codec') codecs.set(report.id, report);
        else if (report.type === 'outbound-rtp' && report.kind === 'video') {
          result.width = report.frameWidth || 0;
          result.height = report.frameHeight || 0;
          result.fps = Math.round(report.framesPerSecond || 0);
          result.encoder = report.encoderImplementation || '';
          result.limitation = report.qualityLimitationReason || 'none';
          videoCodecId = report.codecId || null;
          bytesSent = report.bytesSent || 0;
          outboundTs = report.timestamp || Date.now();
        }
      });

      if (bytesSent > 0 && outboundTs > 0) {
        const prev = this.lastSendSample;
        if (prev && prev.pc === activePc && outboundTs > prev.ts && bytesSent >= prev.bytes) {
          const dtSec = (outboundTs - prev.ts) / 1000;
          if (dtSec > 0.2) {
            result.bitrateMbps = Number((((bytesSent - prev.bytes) * 8) / (dtSec * 1_000_000)).toFixed(1));
          }
        }
        this.lastSendSample = { pc: activePc, bytes: bytesSent, ts: outboundTs };
      }

      if (videoCodecId && codecs.has(videoCodecId)) {
        const c = codecs.get(videoCodecId);
        result.codec = (c.mimeType || '').replace(/^video\//i, '').toUpperCase();
        const profMatch = (c.sdpFmtpLine || '').match(/profile-level-id=([0-9a-fA-F]+)/);
        if (profMatch) result.profile = profMatch[1].toLowerCase();
      }

      return result;
    } catch {
      return null;
    }
  }

  /**
   * Retorna métricas reais da stream recebida lendo exclusivamente transport.selectedCandidatePairId
   * (elimina oscilação falsa entre P2P e TURN) + codec/profile, decoder e RTT.
   */
  async getReceiveStats(streamerId) {
    const pc = this.receiveConnections.get(streamerId);
    if (!pc) return null;

    try {
      const stats = await pc.getStats();
      const result = {
        iceState: pc.iceConnectionState,
        width: 0,
        height: 0,
        fps: 0,
        framesDecoded: 0,
        bytesReceived: 0,
        bitrateMbps: null,
        packetsLost: 0,
        route: 'P2P',
        codec: '',
        profile: '',
        decoder: '',
        rttMs: null
      };

      const localCands = new Map();
      const remoteCands = new Map();
      const candidatePairs = new Map();
      const codecs = new Map();
      let selectedPairId = null;
      let videoCodecId = null;
      let inboundTimestamp = 0;

      stats.forEach((report) => {
        if (report.type === 'local-candidate') localCands.set(report.id, report);
        else if (report.type === 'remote-candidate') remoteCands.set(report.id, report);
        else if (report.type === 'candidate-pair') candidatePairs.set(report.id, report);
        else if (report.type === 'codec') codecs.set(report.id, report);
        else if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPairId = report.selectedCandidatePairId;
        } else if (report.type === 'inbound-rtp' && report.kind === 'video') {
          result.width = report.frameWidth || 0;
          result.height = report.frameHeight || 0;
          result.fps = Math.round(report.framesPerSecond || 0);
          result.framesDecoded = report.framesDecoded || 0;
          result.bytesReceived = report.bytesReceived || 0;
          result.packetsLost = report.packetsLost || 0;
          result.decoder = report.decoderImplementation || '';
          videoCodecId = report.codecId || null;
          inboundTimestamp = report.timestamp || Date.now();
        }
      });

      if (result.bytesReceived > 0 && inboundTimestamp > 0) {
        const prev = this.lastReceiveSamples.get(streamerId);
        if (prev && inboundTimestamp > prev.ts && result.bytesReceived >= prev.bytes) {
          const dtSec = (inboundTimestamp - prev.ts) / 1000;
          if (dtSec > 0.2) {
            const mbps = ((result.bytesReceived - prev.bytes) * 8) / (dtSec * 1_000_000);
            result.bitrateMbps = Number(mbps.toFixed(1));
          }
        }
        this.lastReceiveSamples.set(streamerId, { bytes: result.bytesReceived, ts: inboundTimestamp });
      }

      if (videoCodecId && codecs.has(videoCodecId)) {
        const c = codecs.get(videoCodecId);
        result.codec = (c.mimeType || '').replace(/^video\//i, '').toUpperCase();
        const profMatch = (c.sdpFmtpLine || '').match(/profile-level-id=([0-9a-fA-F]+)/);
        if (profMatch) result.profile = profMatch[1].toLowerCase();
      }

      // Usa exclusivamente o par selecionado pelo transporte (com fallback seguro se ausente)
      let activePair = selectedPairId ? candidatePairs.get(selectedPairId) : null;
      if (!activePair) {
        for (const pair of candidatePairs.values()) {
          if (pair.state === 'succeeded' && pair.nominated) {
            activePair = pair;
            break;
          }
        }
      }

      if (activePair) {
        const lc = localCands.get(activePair.localCandidateId);
        const rc = remoteCands.get(activePair.remoteCandidateId);
        if (lc?.candidateType === 'relay' || rc?.candidateType === 'relay') {
          result.route = 'TURN';
        } else if ((lc?.address || lc?.ip || '').includes(':') || (rc?.address || rc?.ip || '').includes(':')) {
          result.route = 'IPv6';
        } else {
          result.route = 'P2P';
        }
        if (typeof activePair.currentRoundTripTime === 'number') {
          result.rttMs = Math.round(activePair.currentRoundTripTime * 1000);
        }
      }

      return result;
    } catch {
      return null;
    }
  }

  // ========================================================
  // FINALIZAÇÃO E LIMPEZA
  // ========================================================

  stopScreenShare() {
    this.clearHideShareBarTimers();
    if (window.AudioBridge?.isCapturing) {
      window.AudioBridge.stop();
    }

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }

    this.currentCaptureMode = null;
    if (typeof window.onCaptureModeChanged === 'function') {
      window.onCaptureModeChanged(null);
    }

    const wasSharing = this.isSharingScreen;
    this.isSharingScreen = false;
    this.onStreamingStateChanged(false);

    if (wasSharing && this.socket?.connected) {
      this.socket.emit('stop-stream');
    }

    // Fecha todas as conexões de envio
    this.sendConnections.forEach((pc, peerId) => {
      this.clearDisconnectTimer(`send_${peerId}`);
      this.iceRestartAttempted.delete(`send_${peerId}`);
      try { pc.close(); } catch {}
    });
    this.sendConnections.clear();

    // Remove nossa stream local da UI
    if (this.socket?.id) {
      this.onStreamRemoved(this.socket.id);
    }
  }

  closeSendConnection(viewerPeerId) {
    const key = `send_${viewerPeerId}`;
    this.clearDisconnectTimer(key);
    this.iceRestartAttempted.delete(key);
    const pc = this.sendConnections.get(viewerPeerId);
    if (pc) {
      this.sendConnections.delete(viewerPeerId);
      if (this.lastSendSample?.pc === pc) {
        this.lastSendSample = null;
      }
      try { pc.close(); } catch {}
      // Ao sair um espectador, libera mais bitrate para os demais que continuam assistindo
      this.rebalanceSendBitrates();
    }
    this.iceCandidateQueues.delete(key);
  }

  closeReceiveConnection(streamerId, preserveQueue = false) {
    const key = `receive_${streamerId}`;
    this.clearDisconnectTimer(key);
    this.lastReceiveSamples.delete(streamerId);
    const pc = this.receiveConnections.get(streamerId);
    if (pc) {
      this.receiveConnections.delete(streamerId);
      try { pc.close(); } catch {}
    }
    if (!preserveQueue) {
      this.iceCandidateQueues.delete(key);
    }
  }

  destroy() {
    if (this.watchingStreamerId) {
      this.unwatchStream(this.watchingStreamerId);
    }
    this.stopScreenShare();
    this.receiveConnections.forEach((pc, peerId) => {
      this.clearDisconnectTimer(`receive_${peerId}`);
      try { pc.close(); } catch {}
    });
    this.receiveConnections.clear();
    this.lastReceiveSamples.clear();
    this.iceCandidateQueues.clear();
    this.iceRestartAttempted.clear();
  }
}
